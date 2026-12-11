import { disabled, injectIntoMap, isScript, session, stamp, type BundlerOptions } from './core.js';

interface Compiler {
  hooks: {
    thisCompilation: { tap(name: string, fn: (compilation: Compilation) => void): void };
    afterEmit: { tapPromise(name: string, fn: (compilation: Compilation) => Promise<void>): void };
  };
  options: { output?: { path?: string }; mode?: string };
  watchMode?: boolean;
  webpack?: { Compilation?: { PROCESS_ASSETS_STAGE_OPTIMIZE_HASH?: number }; sources?: SourceLibrary };
}

interface SourceLibrary {
  RawSource: new (value: string) => unknown;
}

interface Compilation {
  hooks: {
    // Absent before webpack 5.
    processAssets?: {
      tap(options: { name: string; stage: number }, fn: (assets: Record<string, Asset>) => void): void;
    };
  };
  updateAsset(name: string, source: unknown): void;
  getAsset(name: string): { source: Asset; info?: { related?: { sourceMap?: string | string[] } } } | undefined;
}

interface Asset {
  source(): string | Buffer;
}

const NAME = 'tasalio';

const STAGE_OPTIMIZE_HASH = 2500;

export class TasalioWebpackPlugin {
  constructor(private readonly options: BundlerOptions = {}) {}

  apply(compiler: Compiler): void {
    if (disabled(this.options)) return;

    const stamping = this.options.injectDebugIds !== false;
    const RawSource = compiler.webpack?.sources?.RawSource;
    const stage =
      (compiler.webpack?.Compilation?.PROCESS_ASSETS_STAGE_OPTIMIZE_HASH ?? STAGE_OPTIMIZE_HASH) - 1;
    const run = session(this.options);

    let told = false;
    compiler.hooks.thisCompilation.tap(NAME, (compilation) => {
      if (!stamping) return;
      if (compilation.hooks.processAssets === undefined) {
        if (!told) console.warn('[tasalio] Debug ids need webpack 5; the chunks were not stamped, so maps match by release and URL only.');
        told = true;

        return;
      }
      compilation.hooks.processAssets.tap({ name: NAME, stage }, (assets) => {

        const write = (name: string, value: string): void => {
          // `RawSource` is reached through the compiler rather than imported, so this file has no
          // build-time dependency on webpack at all — and so rspack's own sources are used under
          // rspack rather than webpack's.
          compilation.updateAsset(name, RawSource === undefined ? value : new RawSource(value));
        };

        for (const name of Object.keys(assets)) {
          if (!isScript(name)) continue;

          const asset = compilation.getAsset(name);
          if (asset === undefined) continue;

          const code = String(asset.source.source());
          const stamped = stamp(code);
          if (!stamped.changed) continue;

          write(name, stamped.code);

          // The map is corrected in the same stage, from the same bytes. Skipping it leaves every
          // line one out of step, which is worse than no map: the frame resolves, to the wrong
          // line, and nobody doubts a source map that answered.
          const related = asset.info?.related?.sourceMap;
          const mapName = (Array.isArray(related) ? related[0] : related) ?? mapAssetOf(name, code, assets);
          if (mapName === null) continue;

          const map = compilation.getAsset(mapName);
          if (map === undefined) continue;

          try {
            write(mapName, injectIntoMap(String(map.source.source()), stamped.debugId, stamped.line));
          } catch {
            // A map asset that is not JSON is not ours to rewrite.
          }
        }
      });
    });

    compiler.hooks.afterEmit.tapPromise(NAME, async () => {
      const dir = compiler.options.output?.path ?? '';
      if (dir === '') return;

      await run.upload(dir, compiler.watchMode === true || compiler.options.mode === 'development');
      await run.cleanup();
    });
  }
}

const SOURCE_MAPPING_COMMENT = /^\/\/[#@] sourceMappingURL=(.*)$/gm;

function mapAssetOf(name: string, code: string, assets: Record<string, unknown>): string | null {
  let last: RegExpExecArray | null = null;
  for (const match of code.matchAll(SOURCE_MAPPING_COMMENT)) last = match;

  const referenced = last?.[1]?.trim();
  if (referenced !== undefined && referenced !== '' && !referenced.startsWith('data:')) {
    const slash = name.lastIndexOf('/');
    const directory = slash === -1 ? '' : name.slice(0, slash + 1);
    const target = normalise(`${directory}${(referenced.split('?')[0] ?? '').split('#')[0] ?? ''}`);

    if (target in assets) return target;
  }

  return `${name}.map` in assets ? `${name}.map` : null;
}

function normalise(path: string): string {
  const parts: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '.' || segment === '') continue;
    if (segment === '..') {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }

  return parts.join('/');
}

export const tasalioWebpack = TasalioWebpackPlugin;

// Re-exported so a config can type its own options without reaching into the package root, which
// is the ESM-only entry point — a CommonJS `webpack.config.js` cannot import from there at all.
export type { BundlerOptions } from './core.js';
