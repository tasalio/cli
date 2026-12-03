import { join } from 'node:path';

import { inject } from '../commands/inject.js';
import { allFiles } from '../discover.js';
import { disabled, session, type BundlerOptions } from './core.js';

export type { BundlerOptions } from './core.js';

/**
 * For `compiler.runAfterProductionCompile` in next.config, which runs after both Turbopack and
 * webpack builds. Turbopack has no plugin API, so the chunks are stamped here, after the fact.
 *
 * ```js
 * const { tasalioNext } = require('@tasalio/cli/next');
 * module.exports = { productionBrowserSourceMaps: true, compiler: { runAfterProductionCompile: tasalioNext() } };
 * ```
 */
export function tasalioNext(options: BundlerOptions = {}): (context: { distDir: string }) => Promise<void> {
  return async ({ distDir }) => {
    if (disabled(options)) return;

    const client = join(distDir, 'static');
    const server = join(distDir, 'server');
    const serverMaps = (await allFiles(server).catch(() => [])).some((file) => file.endsWith('.js.map'));

    for (const [dir, urlPrefix, keep] of [
      [client, '~/_next/static', false],
      ...(serverMaps ? [[server, '~/.next/server', true] as const] : []),
    ] as const) {
      if (options.injectDebugIds !== false) {
        try {
          await inject(dir, () => {});
        } catch (error) {
          console.warn(`[tasalio] could not stamp debug ids in ${dir}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const run = session({ urlPrefix, ...options, ...(keep ? { deleteSourcemapsAfterUpload: false } : {}) });
      await run.upload(dir);
      await run.cleanup();
    }
  };
}
