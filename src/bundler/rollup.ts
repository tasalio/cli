import { writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { setDebugIdComment, shiftMappings } from '../debug-id.js';
import { discover } from '../discover.js';
import { disabled, session, stamp, type BundlerOptions } from './core.js';

export type { BundlerOptions } from './core.js';

export interface RollupPlugin {
  name: string;
  buildStart(): void;
  renderChunk: {
    order: 'post';
    handler(this: unknown, code: string, chunk: unknown): { code: string; map: null } | null;
  };
  generateBundle: {
    order: 'pre';
    handler(options: unknown, bundle: Record<string, unknown>): void;
  };
  writeBundle(options: { dir?: string; file?: string }, bundle: Record<string, unknown>): Promise<void>;
  closeBundle(): Promise<void>;
}

export interface ChunkStamp {
  readonly debugId: string;
  readonly line: number | null;
}

interface ChunkShape {
  type?: string;
  fileName?: string;
  preliminaryFileName?: string;
  code?: string;
  map?: { mappings?: unknown } | null;
}

function prependable(context: unknown): boolean {
  return (context as { meta?: { rolldownVersion?: unknown } } | undefined)?.meta?.rolldownVersion === undefined;
}

function keyOf(chunk: ChunkShape): string {
  return chunk.preliminaryFileName ?? chunk.fileName ?? '';
}

export function stampChunk(
  code: string,
  rawChunk: unknown,
  tracked: Map<string, ChunkStamp>,
  context?: unknown,
): { code: string; map: null } | null {
  const chunk = (rawChunk ?? {}) as ChunkShape;
  const stamped = stamp(code, { prepend: prependable(context) });

  tracked.set(keyOf(chunk), { debugId: stamped.debugId, line: stamped.line });

  return stamped.changed ? { code: stamped.code, map: null } : null;
}

export function repairChunks(bundle: Record<string, unknown>, tracked: Map<string, ChunkStamp>): void {
  for (const asset of Object.values(bundle)) {
    const chunk = asset as ChunkShape;
    if (chunk.type !== 'chunk' || typeof chunk.code !== 'string') continue;

    const found = tracked.get(keyOf(chunk));
    if (found === undefined) continue;

    // Placed the way `inject` places it — before a trailing `sourceMappingURL`, never after.
    // Devtools stop reading at the mapping comment, so a debugId line below it would make the map
    // unreachable, which is a strange way to fix a source-map tool.
    chunk.code = setDebugIdComment(chunk.code, found.debugId);

    const map = chunk.map;
    if (map === null || map === undefined || typeof map.mappings !== 'string') continue;

    if (found.line !== null) {
      map.mappings = String(shiftMappings({ mappings: map.mappings }, found.line)['mappings']);
    }
    // Vite carries `debugId` across its own re-combination by name, and nothing else, so this is
    // the one field worth setting here rather than only on disk.
    (map as Record<string, unknown>)['debugId'] = found.debugId;
  }
}

export async function writeMaps(
  dir: string,
  bundle: Record<string, unknown>,
  tracked: Map<string, ChunkStamp>,
  done: Set<string>,
): Promise<void> {
  const chunks = Object.values(bundle).filter((asset): asset is ChunkShape => {
    const chunk = asset as ChunkShape;

    return chunk.type === 'chunk' && tracked.has(keyOf(chunk));
  });

  if (chunks.length === 0) return;

  // One walk of the output, reusing the chunk-to-map resolution the uploader uses — which asks
  // the chunk what its map is called before assuming a `<file>.map` sibling, and so copes with
  // `output.sourcemapFileNames`.
  const { artifacts } = await discover(dir).catch(() => ({ artifacts: [] }));
  const maps = new Map(artifacts.map((artifact) => [artifact.file, artifact.map]));

  for (const chunk of chunks) {
    const found = tracked.get(keyOf(chunk))!;
    const map = chunk.map;
    if (map === null || map === undefined || typeof map.mappings !== 'string') continue;

    const path = maps.get(join(dir, chunk.fileName ?? ''));
    // Idempotent per file per build: `writeBundle` fires once per output, and two outputs writing
    // into one directory must not each rewrite the other's maps.
    if (path === undefined || path === null || done.has(path)) continue;
    done.add(path);

    try {
      await writeFile(
        path,
        JSON.stringify({ ...(map as object), debugId: found.debugId, debug_id: found.debugId }),
        'utf8',
      );
    } catch {
      // A read-only volume, or a map the bundler did not actually write. The chunk still carries
      // its id, and the uploader will stamp whatever map it does find.
    }
  }
}

export function tasalioRollup(options: BundlerOptions = {}): RollupPlugin {
  if (disabled(options)) return inert();

  const tracked = new Map<string, ChunkStamp>();
  const repaired = new Set<string>();
  const stamping = options.injectDebugIds !== false;
  const run = session(options);

  return {
    name: 'tasalio',

    buildStart() {
      // A watch rebuild rewrites every file, so last build's bookkeeping would suppress this
      // build's repairs.
      tracked.clear();
      repaired.clear();
    },

    renderChunk: {
      order: 'post',
      handler(this: unknown, code: string, chunk: unknown) {
        return stamping ? stampChunk(code, chunk, tracked, this) : null;
      },
    },

    generateBundle: {
      order: 'pre',
      handler(_options: unknown, bundle: Record<string, unknown>) {
        repairChunks(bundle, tracked);
      },
    },

    async writeBundle(output: { dir?: string; file?: string }, bundle: Record<string, unknown>): Promise<void> {
      const dir = outputDir(output);
      if (dir === '') return;

      await writeMaps(dir, bundle, tracked, repaired);
      await run.upload(dir);
      // Deleting here rather than only in `closeBundle`, because `closeBundle` fires only when the
      // caller closes the bundle — Vite and the Rollup CLI do, `rollup.rollup().write()` does not.
      // Leaving the maps in a public directory on that path is the exact leak this deletes.
      await run.cleanup();
    },

    async closeBundle(): Promise<void> {
      await run.cleanup();
    },
  };
}

function inert(): RollupPlugin {
  return {
    name: 'tasalio',
    buildStart() {},
    renderChunk: { order: 'post', handler: () => null },
    generateBundle: { order: 'pre', handler: () => {} },
    writeBundle: async () => {},
    closeBundle: async () => {},
  };
}

function outputDir(output: { dir?: string; file?: string }): string {
  const dir = output.dir ?? (output.file === undefined ? '' : join(output.file, '..'));
  if (dir === '') return '';

  return isAbsolute(dir) ? dir : join(process.cwd(), dir);
}
