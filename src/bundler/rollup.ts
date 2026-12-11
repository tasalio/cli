import { writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { deriveDebugId, registrationSnippet, setDebugIdComment, shiftMappings } from '../debug-id.js';
import { discover } from '../discover.js';
import { disabled, session, stamp, type BundlerOptions } from './core.js';

export type { BundlerOptions } from './core.js';

export interface RollupPlugin {
  name: string;
  buildStart(): void;
  outputOptions(this: unknown, options: Record<string, unknown>): Record<string, unknown> | null;
  renderChunk: {
    order: 'post';
    handler(this: unknown, code: string, chunk: unknown, output: unknown): { code: string; map: null } | null;
  };
  generateBundle: {
    order: 'pre';
    handler(output: unknown, bundle: Record<string, unknown>): void;
  };
  writeBundle: {
    sequential: true;
    order: 'post';
    handler(this: unknown, options: { dir?: string; file?: string }, bundle: Record<string, unknown>): Promise<void>;
  };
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

const IMPORTS_ONLY = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n|import\s*["'][^"'\n]+["']\s*;?)*$/;

export function isRolldown(context: unknown): boolean {
  return (context as { meta?: { rolldownVersion?: unknown } } | undefined)?.meta?.rolldownVersion !== undefined;
}

export function isWatching(context: unknown): boolean {
  return (context as { meta?: { watchMode?: unknown } } | undefined)?.meta?.watchMode === true;
}

/**
 * Rolldown minifies after `renderChunk`, so a line inserted there breaks the map. Its `postBanner`
 * is added after minification and shifts the map itself, so the snippet goes there with a
 * placeholder of the id's width, and `generateBundle` swaps in the id derived from the final code.
 */
const PLACEHOLDER = 'tasalio0-dbid-4000-8000-placeholder0';

export function withBanner(options: Record<string, unknown>): Record<string, unknown> {
  const own = options['postBanner'];

  return {
    ...options,
    postBanner: async (chunk: unknown) => {
      const theirs = typeof own === 'function' ? await (own as (c: unknown) => unknown)(chunk) : own;

      return theirs === undefined || theirs === null || theirs === '' ? registrationSnippet(PLACEHOLDER) : `${registrationSnippet(PLACEHOLDER)}\n${String(theirs)}`;
    },
  };
}

export function fillPlaceholders(bundle: Record<string, unknown>, tracked: Map<string, ChunkStamp>): void {
  for (const asset of Object.values(bundle)) {
    const chunk = asset as ChunkShape;
    if (chunk.type !== 'chunk' || typeof chunk.code !== 'string' || !chunk.code.includes(PLACEHOLDER)) continue;

    const debugId = deriveDebugId(chunk.code);
    chunk.code = chunk.code.split(PLACEHOLDER).join(debugId);
    tracked.set(keyOf(chunk), { debugId, line: null });
  }
}

/** The stamps of one output: two outputs of one build render chunks of the same name. */
export function trackedFor(outputs: Map<string, Map<string, ChunkStamp>>, output: unknown): Map<string, ChunkStamp> {
  const { dir, file, format } = (output ?? {}) as { dir?: unknown; file?: unknown; format?: unknown };
  const key = JSON.stringify([dir, file, format]);
  let tracked = outputs.get(key);
  if (tracked === undefined) outputs.set(key, (tracked = new Map()));

  return tracked;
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
  // A Vite multi-page facade holds nothing but imports; a snippet there keeps an extra module alive per page.
  if (isRolldown(context) || IMPORTS_ONLY.test(code)) return null;
  const stamped = stamp(code);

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

  const outputs = new Map<string, Map<string, ChunkStamp>>();
  const repaired = new Set<string>();
  const stamping = options.injectDebugIds !== false;
  const run = session(options);

  return {
    name: 'tasalio',

    buildStart() {
      // A watch rebuild rewrites every file, so last build's bookkeeping would suppress this
      // build's repairs.
      outputs.clear();
      repaired.clear();
    },

    outputOptions(this: unknown, output: Record<string, unknown>) {
      return stamping && isRolldown(this) ? withBanner(output) : null;
    },

    renderChunk: {
      order: 'post',
      handler(this: unknown, code: string, chunk: unknown, output: unknown) {
        return stamping ? stampChunk(code, chunk, trackedFor(outputs, output), this) : null;
      },
    },

    generateBundle: {
      order: 'pre',
      handler(output: unknown, bundle: Record<string, unknown>) {
        const tracked = trackedFor(outputs, output);
        fillPlaceholders(bundle, tracked);
        repairChunks(bundle, tracked);
      },
    },

    // Sequential and last, so another plugin's `writeBundle` has read the maps before they go.
    writeBundle: {
      sequential: true,
      order: 'post',
      async handler(this: unknown, output: { dir?: string; file?: string }, bundle: Record<string, unknown>): Promise<void> {
        const dir = outputDir(output);
        if (dir === '') return;

        await writeMaps(dir, bundle, trackedFor(outputs, output), repaired);
        await run.upload(dir, isWatching(this));
        // Deleting here rather than only in `closeBundle`, because `closeBundle` fires only when the
        // caller closes the bundle — Vite and the Rollup CLI do, `rollup.rollup().write()` does not.
        // Leaving the maps in a public directory on that path is the exact leak this deletes.
        await run.cleanup();
      },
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
    outputOptions: () => null,
    renderChunk: { order: 'post', handler: () => null },
    generateBundle: { order: 'pre', handler: () => {} },
    writeBundle: { sequential: true, order: 'post', handler: async () => {} },
    closeBundle: async () => {},
  };
}

function outputDir(output: { dir?: string; file?: string }): string {
  const dir = output.dir ?? (output.file === undefined ? '' : join(output.file, '..'));
  if (dir === '') return '';

  return isAbsolute(dir) ? dir : join(process.cwd(), dir);
}
