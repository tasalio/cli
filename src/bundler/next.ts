import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { audit, inject } from '../commands/inject.js';
import { allFiles } from '../discover.js';
import { disabled, removeMaps, session, type BundlerOptions } from './core.js';
import { TasalioWebpackPlugin } from './webpack.js';

export type { BundlerOptions } from './core.js';

export interface NextOptions extends BundlerOptions {
  /** The browser maps were made for this upload and nothing else: every one is deleted once it was tried, whatever came of it. `withTasalio` sets it for the maps it turned on. */
  ownMaps?: boolean;
  /** next.config's `basePath`, which prefixes the browser chunks' URLs and not the server's. */
  basePath?: string;
}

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
 * after the user's own hook. Next has that hook from 15.4; on an older one the config is left as
 * it is, because maps turned on with nothing to delete them afterwards would be served.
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

let told = false;

function wrap<C>(raw: C, options: BundlerOptions): C {
  if (disabled(options) || raw === null || typeof raw !== 'object') return raw;

  const version = nextVersion();
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (!(major > 15 || (major === 15 && minor >= 4))) {
    if (!told) {
      console.warn(
        `[tasalio] withTasalio() left next.config as it is: source maps are uploaded from compiler.runAfterProductionCompile, which Next.js has from 15.4, and ${version === '' ? 'no Next.js was found in this app' : `this is Next.js ${version}`}. Upgrade Next.js to have them uploaded.`,
      );
    }
    told = true;

    return raw;
  }

  const config = raw as NextConfig;
  const userHook = config.compiler?.runAfterProductionCompile;
  const userWebpack = config.webpack;
  const stamping = options.injectDebugIds !== false;
  // Maps the app turned on itself, or asked to keep, are its business; the ones turned on here never outlive the build.
  const ours = {
    ownMaps: config.productionBrowserSourceMaps === undefined && options.deleteSourcemapsAfterUpload !== false,
    deleteSourcemapsAfterUpload: config.productionBrowserSourceMaps !== true,
    ...(config.basePath ? { basePath: config.basePath } : {}),
    ...options,
  };
  const hook = tasalioNext(ours);

  return {
    ...config,
    productionBrowserSourceMaps: config.productionBrowserSourceMaps ?? true,
    ...(stamping && major >= 16 ? { turbopack: { ...config.turbopack, debugIds: true } } : {}),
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

function nextVersion(): string {
  try {
    return String((createRequire(join(process.cwd(), 'package.json'))('next/package.json') as { version: unknown }).version);
  } catch {
    return '';
  }
}

/**
 * The upload half on its own, for `compiler.runAfterProductionCompile`. `withTasalio` sets it up.
 *
 * Chunks that already carry a debug id (Turbopack's own, or the webpack plugin's) are never
 * rewritten. Only an older Turbopack build without ids is stamped here, and never under
 * `experimental.sri`, whose hashes are already taken.
 */
export function tasalioNext(options: NextOptions = {}): Hook {
  return async ({ distDir }) => {
    const client = join(distDir, 'static');
    const server = join(distDir, 'server');
    const sri = existsSync(join(server, 'subresource-integrity-manifest.json'));

    try {
      if (disabled(options)) return;
      const serverMaps = (await allFiles(server).catch(() => [])).some((file) => file.endsWith('.js.map'));

      for (const [dir, urlPrefix, keep] of [
        [client, options.urlPrefix ?? `~${options.basePath ?? ''}/_next/static`, false],
        ...(serverMaps ? [[server, '~/.next/server', true] as const] : []),
      ] as const) {
        if (options.injectDebugIds !== false && !sri && (await audit(dir)).injected === 0) {
          const stamped = await inject(dir, () => {});
          for (const line of stamped.warnings) console.warn(`[tasalio] ${line}`);
        }
        const run = session({
          ...options,
          urlPrefix,
          ...(keep || options.ownMaps === true ? { deleteSourcemapsAfterUpload: false } : {}),
        }, process.env, sri); // Under SRI the chunks are hashed: the maps go, the comments naming them stay.
        await run.upload(dir);
        await run.cleanup();
      }
    } catch (error) {
      // Next rethrows a hook's error and fails the build; that is for `strict` to ask for.
      if (options.strict === true) throw error;
      console.warn(`[tasalio] ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (options.ownMaps === true) {
        const { removed, kept } = await removeMaps(client, (line) => console.warn(`[tasalio] ${line}`), sri);
        if (removed > 0 && options.silent !== true) console.log(`[tasalio] removed ${removed} source map(s) from the build output`);
        if (kept > 0 && options.strict === true) throw new Error(`${kept} source map(s) could not be deleted and would be published with the build.`);
      }
    }
  };
}
