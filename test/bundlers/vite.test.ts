import { afterEach, describe, expect, it, vi } from 'vitest';

import { tasalio } from '../../src/vite.js';

type ConfigHook = (
  config: Record<string, unknown>,
  env: { command: 'build' | 'serve'; mode: string },
) => Promise<Record<string, unknown>>;

function configHook(plugin: ReturnType<typeof tasalio>): ConfigHook {
  const hook = plugin.config;

  return (typeof hook === 'function' ? hook : hook?.handler) as unknown as ConfigHook;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the vite plugin', () => {
  it('exposes the host, environment and release to the bundle, never a key', async () => {
    vi.stubEnv('TASALIO_KEY', 'tsl_sk_server_secret');
    vi.stubEnv('TASALIO_HOST', 'https://in.example.test');
    vi.stubEnv('TASALIO_ENVIRONMENT', 'staging');
    vi.stubEnv('TASALIO_RELEASE', 'r1');
    vi.stubEnv('TASALIO_CLI_KEY', 'tsl_pk_secret_ci');

    const result = await configHook(tasalio())({}, { command: 'build', mode: 'production' });
    const define = result['define'] as Record<string, string>;

    expect(define['import.meta.env.TASALIO_KEY']).toBeUndefined();
    expect(JSON.stringify(define)).not.toContain('tsl_sk_');
    expect(define['import.meta.env.TASALIO_HOST']).toBe('"https://in.example.test"');
    expect(define['import.meta.env.TASALIO_ENVIRONMENT']).toBe('"staging"');
    expect(define['import.meta.env.TASALIO_RELEASE']).toBe('"r1"');
    expect(JSON.stringify(define)).not.toContain('tsl_pk_secret_ci');
    expect(Object.keys(define).join()).not.toContain('CLI');
  });

  it('refuses a secret key in VITE_TASALIO_KEY, which Vite puts in the browser bundle', () => {
    const resolved = (env: Record<string, string>) => () => tasalio().configResolved({ command: 'build', base: '/', root: '/app', build: { outDir: 'dist' }, env });

    expect(resolved({ VITE_TASALIO_KEY: 'tsl_sk_abc' })).toThrow(/secret key/);
    expect(resolved({ VITE_TASALIO_KEY: 'tsl_pk_abc' })).not.toThrow();
  });

  it('defaults the release to the full commit sha when TASALIO_RELEASE is unset', async () => {
    vi.stubEnv('TASALIO_RELEASE', '');
    // A CI variable would win over git, and every one of these is set inside a GitHub Action.
    for (const name of ['GITHUB_SHA', 'GITHUB_EVENT_NAME', 'CI_COMMIT_SHA', 'VERCEL_GIT_COMMIT_SHA']) {
      vi.stubEnv(name, '');
    }

    const result = await configHook(tasalio())({}, { command: 'build', mode: 'production' });
    const define = result['define'] as Record<string, string>;

    // The FULL sha, not a short one: the SDK and the CLI read the same variables, and a 7-char
    // prefix on one side against 40 characters on the other is a release mismatch that looks
    // exactly like having set no release at all.
    expect(define['import.meta.env.TASALIO_RELEASE']).toMatch(/^"[0-9a-f]{40}"$/);
  });

  it('turns on hidden sourcemaps for builds', async () => {
    const build = await configHook(tasalio())({}, { command: 'build', mode: 'production' });
    expect((build['build'] as Record<string, unknown>)['sourcemap']).toBe('hidden');

    const serve = await configHook(tasalio())({}, { command: 'serve', mode: 'development' });
    expect(serve['build']).toBeUndefined();
  });

  it('forces `true` to `hidden` while the maps are being deleted, and leaves it alone otherwise', async () => {
    // A `sourceMappingURL` comment pointing at a file this plugin is about to delete is a 404 in
    // every devtools session, so with deletion on the two settings are the same request.
    const deleting = await configHook(tasalio())(
      { build: { sourcemap: true } },
      { command: 'build', mode: 'production' },
    );
    expect((deleting['build'] as Record<string, unknown>)['sourcemap']).toBe('hidden');

    const keeping = await configHook(tasalio({ deleteSourcemapsAfterUpload: false }))(
      { build: { sourcemap: true } },
      { command: 'build', mode: 'production' },
    );
    expect(keeping['build']).toBeUndefined();
  });

  it('says so when the config leaves it nothing to upload', async () => {
    const warnings: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((line: string) => void warnings.push(line));

    try {
      await configHook(tasalio())({ build: { sourcemap: false } }, { command: 'build', mode: 'production' });
      await configHook(tasalio())({ build: { sourcemap: 'inline' } }, { command: 'build', mode: 'production' });
    } finally {
      spy.mockRestore();
    }

    expect(warnings.join('\n')).toContain('build.sourcemap is false');
    expect(warnings.join('\n')).toContain('build.sourcemap is "inline"');
  });
});
