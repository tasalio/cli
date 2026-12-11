import { isAbsolute, join } from 'node:path';

import { detectRelease, disabled, session, type BundlerOptions, type Session } from './bundler/core.js';
import { fillPlaceholders, isRolldown, isWatching, repairChunks, stampChunk, trackedFor, withBanner, writeMaps, type ChunkStamp } from './bundler/rollup.js';

export interface VitePlugin {
  name: string;
  config(userConfig: unknown, env: unknown): Promise<{
    define: Record<string, string>;
    build?: { sourcemap: 'hidden' };
  }>;
  configResolved(resolved: unknown): void;
  buildStart(): void;
  outputOptions(this: unknown, options: Record<string, unknown>): Record<string, unknown> | null;
  renderChunk: {
    order: 'post';
    handler(this: unknown, code: string, chunk: unknown, output: unknown): { code: string; map: null } | null;
  };
  generateBundle: { order: 'pre'; handler(output: unknown, bundle: Record<string, unknown>): void };
  writeBundle: { sequential: true; order: 'post'; handler(this: unknown, options: unknown, bundle: Record<string, unknown>): Promise<void> };
  closeBundle(): Promise<void>;
}

interface UserConfigShape {
  root?: string | undefined;
  build?: { sourcemap?: unknown; watch?: unknown } | undefined;
}

interface ResolvedConfigShape {
  command: string;
  base: string;
  root: string;
  build: { outDir: string };
  env?: Record<string, string | undefined>;
}

export interface TasalioPluginOptions extends BundlerOptions {}

export function tasalio(options: TasalioPluginOptions = {}): VitePlugin {
  if (disabled(options)) return inert();

  let env: Record<string, string> = {};
  let release = '';
  let outDir = '';
  let base = '/';
  let building = false;
  const outputs = new Map<string, Map<string, ChunkStamp>>();
  const repaired = new Set<string>();
  let run: Session | null = null;

  const deleting = options.deleteSourcemapsAfterUpload ?? options.uploadSourcemaps !== false;
  const stamping = options.injectDebugIds !== false;

  return {
    name: 'tasalio',

    async config(rawConfig: unknown, rawEnv: unknown) {
      const userConfig = rawConfig as UserConfigShape;
      const { command, mode } = rawEnv as { command: string; mode: string };

      // loadEnv is imported lazily so this module stays importable outside a Vite process.
      const { loadEnv } = await import('vite');
      env = loadEnv(mode, userConfig.root ?? process.cwd(), 'TASALIO_');
      // Only a build needs a release, and resolving one can shell out to git — not something to do
      // on every dev-server start.
      release = options.release ?? (command === 'build' ? detectRelease({ ...process.env, ...env }) : '');

      // Never TASALIO_KEY: on a server it is the secret key. The browser's public key is VITE_TASALIO_KEY,
      // which Vite passes itself.
      const define = {
        'import.meta.env.TASALIO_HOST': JSON.stringify(env['TASALIO_HOST'] ?? ''),
        'import.meta.env.TASALIO_ENVIRONMENT': JSON.stringify(env['TASALIO_ENVIRONMENT'] ?? ''),
        'import.meta.env.TASALIO_RELEASE': JSON.stringify(release),
      };

      if (command !== 'build') return { define };

      const chosen = userConfig.build?.sourcemap;

      if (chosen === 'inline') {
        console.warn(
          '[tasalio] build.sourcemap is "inline", so the maps are inside the chunks and cannot be uploaded. Use true or "hidden".',
        );

        return { define };
      }

      if (chosen === false) {
        console.warn('[tasalio] build.sourcemap is false, so there is nothing to upload and no frame will resolve.');

        return { define };
      }

      // 'hidden': maps exist for the upload, chunks carry no sourceMappingURL comment. Forced over
      // an explicit `true` only while the maps are being deleted afterwards — a comment pointing at
      // a file that is about to be removed is a 404 in every devtools session. Keep the maps
      // (`deleteSourcemapsAfterUpload: false`) and `true` is left exactly as configured. Never
      // forced for a build the session skips, which would leave maps it made in the output.
      const skipped = Boolean(userConfig.build?.watch) || { ...process.env, ...env }['NODE_ENV'] === 'development';
      if (!skipped && (chosen === undefined ? options.uploadSourcemaps !== false : chosen === true && deleting)) {
        return { define, build: { sourcemap: 'hidden' as const } };
      }

      return { define };
    },

    configResolved(raw: unknown) {
      const resolved = raw as ResolvedConfigShape;
      if (/^tsl_sk_/.test(resolved.env?.['VITE_TASALIO_KEY'] ?? '')) {
        throw new Error('[tasalio] VITE_TASALIO_KEY is a secret key (tsl_sk_), and Vite would put it in the browser bundle. Use the public key, tsl_pk_.');
      }

      building = resolved.command === 'build';
      base = resolved.base;
      outDir = isAbsolute(resolved.build.outDir) ? resolved.build.outDir : join(resolved.root, resolved.build.outDir);
    },

    buildStart() {
      if (!building) return;

      outputs.clear();
      repaired.clear();
      if (options.release === undefined && (env['TASALIO_RELEASE'] ?? '') === '') {
        release = detectRelease({ ...process.env, ...env });
      }
      run = session({ urlPrefix: base, ...options, release }, { ...process.env, ...env });
    },

    outputOptions(this: unknown, output: Record<string, unknown>) {
      return building && stamping && isRolldown(this) ? withBanner(output) : null;
    },

    renderChunk: {
      order: 'post',
      handler(this: unknown, code: string, chunk: unknown, output: unknown) {
        if (!building || !stamping) return null;

        return stampChunk(code, chunk, trackedFor(outputs, output), this);
      },
    },

    generateBundle: {
      order: 'pre',
      handler(output: unknown, bundle: Record<string, unknown>) {
        if (!building) return;

        const tracked = trackedFor(outputs, output);
        fillPlaceholders(bundle, tracked);
        repairChunks(bundle, tracked);
      },
    },

    // Sequential and last, so another plugin's `writeBundle` has read the maps before they go.
    writeBundle: {
      sequential: true,
      order: 'post',
      async handler(this: unknown, rawOptions: unknown, bundle: Record<string, unknown>) {
        if (!building) return;

        const dir = directoryOf(rawOptions) || outDir;
        if (dir === '') return;

        // The maps are written again from the bundle, because Rollup emits a chunk's map from the
        // reference it captured while rendering — an edit made in `generateBundle` reaches every
        // other plugin and never reaches the file.
        await writeMaps(dir, bundle, trackedFor(outputs, rawOptions), repaired);

        // `buildStart` normally creates it; a plugin added to an already-running build might not
        // have seen that hook, and an upload that silently does not happen is the whole problem.
        run ??= session({ urlPrefix: base, ...options, release }, { ...process.env, ...env });

        await run.upload(dir, isWatching(this));
        await run.cleanup();
      },
    },

    async closeBundle() {
      await run?.cleanup();
    },
  };
}

function inert(): VitePlugin {
  return {
    name: 'tasalio',
    config: async () => ({ define: {} }),
    configResolved: () => {},
    buildStart: () => {},
    outputOptions: () => null,
    renderChunk: { order: 'post', handler: () => null },
    generateBundle: { order: 'pre', handler: () => {} },
    writeBundle: { sequential: true, order: 'post', handler: async () => {} },
    closeBundle: async () => {},
  };
}

function directoryOf(rawOptions: unknown): string {
  const dir = (rawOptions as { dir?: unknown } | null)?.dir;
  if (typeof dir !== 'string' || dir === '') return '';

  return isAbsolute(dir) ? dir : join(process.cwd(), dir);
}
