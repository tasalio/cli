import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { audit, inject } from '../commands/inject.js';
import { allFiles } from '../discover.js';
import { disabled, session, type BundlerOptions } from './core.js';
import { TasalioWebpackPlugin } from './webpack.js';

export type { BundlerOptions } from './core.js';

type Hook = (context: { distDir: string; projectDir?: string }) => Promise<void> | void;

interface NextConfig {
  basePath?: string;
  productionBrowserSourceMaps?: boolean;
  turbopack?: Record<string, unknown>;
  compiler?: { runAfterProductionCompile?: Hook } & Record<string, unknown>;
  webpack?: (config: { plugins?: unknown[] }, context: { dev?: boolean }) => unknown;
  [key: string]: unknown;
}

/**
 * Wraps next.config: browser source maps on, Turbopack's own debug ids on (Next 16 and later),
 * webpack builds stamped by the webpack plugin, and the upload in `runAfterProductionCompile`,
 * after the user's own hook.
 *
 * ```js
 * const { withTasalio } = require('@tasalio/cli/next');
 * module.exports = withTasalio({ reactStrictMode: true });
 * ```
 */
export function withTasalio<C>(config: C, options: BundlerOptions = {}): C {
  if (typeof config === 'function') {
    return (async (...args: unknown[]) => wrap(await (config as (...a: unknown[]) => unknown)(...args), options)) as C;
  }

  return wrap(config, options) as C;
}

function wrap<C>(raw: C, options: BundlerOptions): C {
  if (disabled(options) || raw === null || typeof raw !== 'object') return raw;

  const config = raw as NextConfig;
  const userHook = config.compiler?.runAfterProductionCompile;
  const userWebpack = config.webpack;
  const stamping = options.injectDebugIds !== false;
  // Maps the app turned on itself are its business; the ones turned on here are removed after upload.
  const ours = {
    deleteSourcemapsAfterUpload: config.productionBrowserSourceMaps !== true,
    ...(config.basePath ? { urlPrefix: `~${config.basePath}/_next/static` } : {}),
    ...options,
  };
  const hook = tasalioNext(ours);

  return {
    ...config,
    productionBrowserSourceMaps: config.productionBrowserSourceMaps ?? true,
    ...(stamping && nextMajor() >= 16 ? { turbopack: { ...config.turbopack, debugIds: true } } : {}),
    webpack: (webpackConfig: { plugins?: unknown[] }, context: { dev?: boolean }) => {
      const out = (userWebpack === undefined ? webpackConfig : userWebpack(webpackConfig, context)) as { plugins?: unknown[] };
      if (stamping && context.dev !== true && out !== null && typeof out === 'object') {
        out.plugins = [...(out.plugins ?? []), new TasalioWebpackPlugin({ ...options, uploadSourcemaps: false, deleteSourcemapsAfterUpload: false })];
      }

      return out;
    },
    compiler: {
      ...config.compiler,
      runAfterProductionCompile: async (context: { distDir: string; projectDir?: string }) => {
        await userHook?.(context);
        await hook(context);
      },
    },
  } as C;
}

function nextMajor(): number {
  try {
    const version = String((createRequire(join(process.cwd(), 'package.json'))('next/package.json') as { version?: unknown }).version);

    return Number(version.split('.')[0]) || 0;
  } catch {
    return 0;
  }
}

/**
 * The upload half on its own, for `compiler.runAfterProductionCompile`. `withTasalio` sets it up.
 *
 * Chunks that already carry a debug id (Turbopack's own, or the webpack plugin's) are never
 * rewritten. Only an older Turbopack build without ids is stamped here, and never under
 * `experimental.sri`, whose hashes are already taken.
 */
export function tasalioNext(options: BundlerOptions = {}): Hook {
  return async ({ distDir }) => {
    if (disabled(options)) return;

    try {
      const client = join(distDir, 'static');
      const server = join(distDir, 'server');
      const sri = existsSync(join(server, 'subresource-integrity-manifest.json'));
      const serverMaps = (await allFiles(server).catch(() => [])).some((file) => file.endsWith('.js.map'));

      for (const [dir, urlPrefix, keep] of [
        [client, '~/_next/static', false],
        ...(serverMaps ? [[server, '~/.next/server', true] as const] : []),
      ] as const) {
        if (options.injectDebugIds !== false && !sri && (await audit(dir)).injected === 0) {
          const stamped = await inject(dir, () => {});
          for (const line of stamped.warnings) console.warn(`[tasalio] ${line}`);
        }
        const run = session({
          urlPrefix,
          ...options,
          ...(keep ? { deleteSourcemapsAfterUpload: false } : {}),
        }, process.env, sri); // Under SRI the chunks are hashed: the maps go, the comments naming them stay.
        await run.upload(dir);
        await run.cleanup();
      }
    } catch (error) {
      // Next rethrows a hook's error and fails the build; that is for `strict` to ask for.
      if (options.strict === true) throw error;
      console.warn(`[tasalio] ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}
