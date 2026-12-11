import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { disabled, injectIntoMap, isScript, session, stamp, type BundlerOptions } from './core.js';

export type { BundlerOptions } from './core.js';

interface BuildResult {
  metafile?: { outputs: Record<string, unknown> };
  errors?: unknown[];
}

interface Build {
  initialOptions: {
    absWorkingDir?: string;
    metafile?: boolean;
    outdir?: string;
    outfile?: string;
    entryNames?: string;
    chunkNames?: string;
    write?: boolean;
  };
  onEnd(callback: (result: BuildResult) => Promise<void> | void): void;
}

export interface EsbuildPlugin {
  name: string;
  setup(build: Build): void;
}

export function tasalioEsbuild(options: BundlerOptions = {}): EsbuildPlugin {
  if (disabled(options)) return { name: 'tasalio', setup: () => {} };

  const stamping = options.injectDebugIds !== false;

  return {
    name: 'tasalio',

    setup(build: Build): void {
      const run = session(options);
      // The output list; its paths are relative to absWorkingDir.
      build.initialOptions.metafile = true;
      const base = build.initialOptions.absWorkingDir ?? process.cwd();
      let warnedAboutHash = false;
      let builds = 0;

      build.onEnd(async (result) => {
        // A failed build has nothing worth stamping, and stamping a partial output is worse than
        // leaving it alone.
        if ((result.errors ?? []).length > 0) return;
        builds += 1;

        if (build.initialOptions.write === false) {
          console.warn('[tasalio] esbuild is configured with `write: false`, so there are no files to stamp; skipping');

          return;
        }

        if (result.metafile === undefined) return;

        if (!warnedAboutHash && hashed(build.initialOptions)) {
          warnedAboutHash = true;
          console.warn(
            '[tasalio] esbuild computes [hash] before a plugin can touch the output, so the debug id is not in the hash. ' +
              'The filenames are still stable and the upload is correct; anything that re-hashes the file (SRI, a service-worker precache manifest) will disagree with the name.',
          );
        }

        for (const output of stamping ? Object.keys(result.metafile.outputs) : []) {
          if (!isScript(output)) continue;
          const file = resolve(base, output);

          try {
            const code = await readFile(file, 'utf8');
            const stamped = stamp(code);
            if (!stamped.changed) continue;

            await writeFile(file, stamped.code, 'utf8');

            const map = mapOf(file, code);
            if (map === null) continue;

            const raw = await readFile(map, 'utf8').catch(() => null);
            if (raw === null) continue;

            // Same pass, same bytes: the inserted line shifts every mapping below it, and a map
            // left unshifted resolves every frame to the line above the one that threw.
            await writeFile(map, injectIntoMap(raw, stamped.debugId, stamped.line), 'utf8');
          } catch {
            // A file esbuild reported but did not write, or one on a read-only volume. One
            // unstamped chunk matches by release + url; a failed build helps nobody.
          }
        }

        const outfile = build.initialOptions.outfile;
        const out = build.initialOptions.outdir ?? (outfile === undefined || outfile === '' ? '' : dirname(outfile));
        if (out === '') return;
        const dir = resolve(base, out);

        // esbuild tells a plugin nothing about watch or serve; a second build is the first sign of one.
        if (builds === 2 && options.uploadSourcemaps !== false) {
          console.warn(
            '[tasalio] this esbuild context rebuilt, so its first build was handled as a release build. ' +
              'Pass `uploadSourcemaps: false` to tasalioEsbuild() for ctx.watch() and ctx.serve().',
          );
        }
        await run.upload(dir, builds > 1);
        await run.cleanup();
      });
    },
  };
}

const SOURCE_MAPPING_COMMENT = /^\/\/[#@] sourceMappingURL=(.*)$/gm;

function mapOf(file: string, code: string): string | null {
  let last: RegExpExecArray | null = null;
  for (const match of code.matchAll(SOURCE_MAPPING_COMMENT)) last = match;

  const referenced = last?.[1]?.trim();
  if (referenced !== undefined && referenced !== '' && !referenced.startsWith('data:') && !/^[a-z]+:\/\//i.test(referenced)) {
    return resolve(dirname(file), (referenced.split('?')[0] ?? '').split('#')[0] ?? '');
  }

  return `${file}.map`;
}

function hashed(options: { entryNames?: string; chunkNames?: string }): boolean {
  return (options.entryNames ?? '').includes('[hash]') || (options.chunkNames ?? '').includes('[hash]');
}
