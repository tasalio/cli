import { createServer, type Server } from 'node:http';
import { chmod, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { detectRelease, disabled, environmentWarnings, releaseSource, session } from '../src/bundler/core.js';
import { resolve } from '../src/config.js';
import { tasalio } from '../src/vite.js';
import { tasalioRollup } from '../src/bundler/rollup.js';

const MAP = '{"version":3,"sources":["a.ts"],"mappings":"AAAA"}';

async function build(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tasalio-session-'));
  const all: Record<string, string> = {
    'app.js': 'x();\n//# sourceMappingURL=app.js.map\n',
    'app.js.map': MAP,
    ...files,
  };

  for (const [name, content] of Object.entries(all)) await writeFile(join(dir, name), content, 'utf8');

  return dir;
}

async function ingest(
  status = 201,
  error = 'boom',
): Promise<{ host: string; requests: number; bodies: string[]; close(): Promise<void> }> {
  let requests = 0;
  const bodies: string[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('latin1'));
      if ((request.url ?? '').endsWith('/check')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ stored: [] }));

        return;
      }
      requests += 1;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(status === 201 ? { stored: 1, artifacts: [] } : { error }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  return {
    host: `http://127.0.0.1:${port}`,
    bodies,
    get requests() {
      return requests;
    },
    close: () =>
      new Promise<void>((resolve) => {
        // Without this, `close()` waits out the client's idle keep-alive socket — 5 s on Node 18,
        // which is longer than the test timeout. Node 20 closes idle connections for you.
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const warnings: string[] = [];
const logs: string[] = [];

function capture(): void {
  vi.spyOn(console, 'warn').mockImplementation((line: string) => void warnings.push(line));
  vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  warnings.length = 0;
  logs.length = 0;
});

describe('what a plugin does after the build', () => {
  it('uploads and then removes the maps, and unpoints the chunk that named one', async () => {
    const server = await ingest();
    const dir = await build();
    capture();

    try {
      const run = session({ key: 'tsl_sk_cli', host: server.host, release: 'r1', silent: true }, {});
      await run.upload(dir);
      await run.cleanup();
    } finally {
      await server.close();
    }

    expect(server.requests).toBe(1);
    expect(await readdir(dir)).toEqual(['app.js']);
    // A comment pointing at a file that is gone is a 404 in every devtools session, and reads as
    // a broken build.
    expect(await readFile(join(dir, 'app.js'), 'utf8')).not.toContain('sourceMappingURL');
  });

  /**
   * The case this exists for: a CI job whose key secret is unset or empty. Skipping deletion
   * there leaves the build output full of source maps, served to anyone who asks for them.
   */
  it('still removes the maps when there is no key, and says what that costs', async () => {
    const dir = await build();
    capture();

    const run = session({ silent: true }, {});
    await run.upload(dir);
    await run.cleanup();

    expect(await readdir(dir)).toEqual(['app.js']);
    expect(warnings.join('\n')).toContain('TASALIO_CLI_KEY is not set');
    expect(warnings.join('\n')).toContain('cannot be symbolicated');
  });

  it('removes a .css.map too, which is the stylesheet sources by another name', async () => {
    const dir = await build({ 'app.css': 'a{}', 'app.css.map': MAP });
    capture();

    const run = session({ silent: true }, {});
    await run.upload(dir);
    await run.cleanup();

    expect((await readdir(dir)).sort()).toEqual(['app.css', 'app.js']);
  });

  it('removes a duplicate, an empty and an unnamed map along with the uploaded one', async () => {
    const server = await ingest();
    const dir = await build({
      'a.js': 'const a=1;\n',
      'a.js.map': MAP,
      'copy.js': 'const a=1;\n',
      'copy.js.map': MAP,
      'e.js': 'e();\n',
      'e.js.map': '{"version":3,"sources":[],"mappings":""}',
      'polyfills.js.map': MAP,
    });
    capture();

    try {
      const run = session({ key: 'tsl_sk_cli', host: server.host, release: 'r1', silent: true }, {});
      await run.upload(dir);
      await run.cleanup();
    } finally {
      await server.close();
    }

    expect(warnings.join('\n')).toContain('same debug id');
    expect((await readdir(dir)).sort()).toEqual(['a.js', 'app.js', 'copy.js', 'e.js']);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('names every map it could not delete, and fails a strict build on it', async () => {
    const dir = await build();
    capture();
    await chmod(dir, 0o555);

    try {
      await session({ silent: true }, {}).upload(dir);
      const run = session({ silent: true }, {});
      await run.upload(dir);
      await run.cleanup();
      expect(warnings.join('\n')).toMatch(/could not delete .*app\.js\.map .*published/);

      const strict = session({ silent: true, strict: true }, {});
      await strict.upload(dir);
      await expect(strict.cleanup()).rejects.toThrow('1 source map(s) could not be deleted');
    } finally {
      await chmod(dir, 0o755);
    }
  });

  it('skips the upload and the delete in a watch build, and under NODE_ENV=development', async () => {
    const server = await ingest();
    const dir = await build();
    capture();

    try {
      const run = session({ key: 'tsl_sk_cli', host: server.host, release: 'r1', silent: true, debug: true }, {});
      await run.upload(dir, true);
      await run.cleanup();
      const dev = session({ key: 'tsl_sk_cli', host: server.host, release: 'r1', silent: true }, { NODE_ENV: 'development' });
      await dev.upload(dir);
      await dev.cleanup();
    } finally {
      await server.close();
    }

    expect(server.requests).toBe(0);
    expect((await readdir(dir)).sort()).toEqual(['app.js', 'app.js.map']);
    expect(logs.join('\n')).toContain('[debug] not uploading');
  });

  it('keeps the maps when deletion is turned off', async () => {
    const dir = await build();
    capture();

    const run = session({ silent: true, deleteSourcemapsAfterUpload: false }, {});
    await run.upload(dir);
    await run.cleanup();

    expect((await readdir(dir)).sort()).toEqual(['app.js', 'app.js.map']);
  });

  it('does nothing at all when the whole feature is switched off', async () => {
    const dir = await build();
    capture();

    const run = session({ silent: true, uploadSourcemaps: false }, {});
    await run.upload(dir);
    await run.cleanup();

    expect((await readdir(dir)).sort()).toEqual(['app.js', 'app.js.map']);
    expect(warnings).toEqual([]);
  });
});

/**
 * The vendor being down, a revoked key, a checkout with no git: none of those is a reason for
 * somebody's deploy to stop. Every one of them warns, keeps the maps where the bundler put them,
 * and lets the build finish; `strict` is for a team that would rather it stopped.
 */
describe('when the upload fails', () => {
  const failing = async (
    options: Parameters<typeof session>[0],
    env: Record<string, string | undefined> = {},
    files: Record<string, string> = {},
  ): Promise<{ dir: string; requests: number; outcome: unknown }> => {
    const server = await ingest(500);
    const dir = await build(files);
    capture();

    try {
      const run = session({ key: 'tsl_sk_cli', host: server.host, release: 'r1', silent: true, maxRetries: 1, ...options }, env);
      const outcome = await run.upload(dir).then(
        () => null,
        (error: unknown) => error,
      );
      await run.cleanup();

      return { dir, requests: server.requests, outcome };
    } finally {
      await server.close();
    }
  };

  it('warns and lets the build finish when the server answers 500', async () => {
    const { outcome } = await failing({});

    expect(outcome).toBeNull();
    expect(warnings.join('\n')).toContain('source-map upload failed: Ingest rejected the upload (HTTP 500).');
  });

  it('removes the maps all the same, duplicates included, and the comments that pointed at them', async () => {
    const { dir } = await failing({}, {}, { 'a.js': 'const a=1;\n', 'a.js.map': MAP, 'copy.js': 'const a=1;\n', 'copy.js.map': MAP });

    expect((await readdir(dir)).sort()).toEqual(['a.js', 'app.js', 'copy.js']);
    expect(await readFile(join(dir, 'app.js'), 'utf8')).not.toContain('sourceMappingURL');
    expect(warnings.join('\n')).toContain('strict');
  });

  it('keeps the maps when deletion is turned off', async () => {
    const { dir } = await failing({ deleteSourcemapsAfterUpload: false });

    expect(warnings.join('\n')).toContain('source-map upload failed');
    expect((await readdir(dir)).sort()).toEqual(['app.js', 'app.js.map']);
  });

  it('warns with the hint when the key is refused', async () => {
    const server = await ingest(401, 'invalid_api_key');
    const dir = await build();
    capture();

    try {
      const run = session({ key: 'tsl_sk_revoked', host: server.host, release: 'r1', silent: true }, {});
      await run.upload(dir);
      await run.cleanup();
    } finally {
      await server.close();
    }

    expect(warnings.join('\n')).toContain('The key was rejected.');
    expect(warnings.join('\n')).toContain('TASALIO_CLI_KEY');
    expect(await readdir(dir)).toEqual(['app.js']);
  });

  it('warns when the host cannot be reached at all', async () => {
    const dir = await build();
    capture();

    // A port that was listening a moment ago and is not now. One attempt, so the test does not
    // sit through the backoff.
    const gone = await ingest();
    await gone.close();
    const run = session({ key: 'tsl_sk_cli', host: gone.host, release: 'r1', silent: true, maxRetries: 1 }, {});
    await run.upload(dir);
    await run.cleanup();

    expect(warnings.join('\n')).toContain(`Could not reach ${gone.host}`);
    expect(warnings.join('\n')).toContain('ECONNREFUSED');
    expect(await readdir(dir)).toEqual(['app.js']);
  });

  it('warns about an empty release before any request, rather than relaying the server', async () => {
    const { dir, requests } = await failing({ release: ' ' });

    expect(requests).toBe(0);
    expect(warnings.join('\n')).toContain('source-map upload failed: There is no release');
    expect(warnings.join('\n')).toContain('TASALIO_RELEASE');
    expect(await readdir(dir)).toEqual(['app.js']);
  });

  it('warns about a map that is not JSON', async () => {
    const { dir, outcome, requests } = await failing({}, {}, { 'app.js.map': 'not a source map' });

    expect(outcome).toBeNull();
    expect(requests).toBe(0);
    expect(warnings.join('\n')).toContain('could not be read as a source map');
    expect(await readdir(dir)).toEqual(['app.js']);
  });

  it('warns about a directory it cannot read', async () => {
    const server = await ingest();
    capture();

    try {
      const run = session({ key: 'tsl_sk_cli', host: server.host, release: 'r1', silent: true }, {});
      await run.upload(join(tmpdir(), 'tasalio-session-never-built'));
      await run.cleanup();
    } finally {
      await server.close();
    }

    expect(warnings.join('\n')).toContain('source-map upload failed');
  });

  it('removes the maps of every output, whether its upload worked or not', async () => {
    const good = await ingest();
    const bad = await ingest(500);
    const client = await build();
    const ssr = await build();
    capture();

    try {
      const run = session({ key: 'tsl_sk_cli', host: good.host, release: 'r1', silent: true }, {});
      await run.upload(client);
      await session({ key: 'tsl_sk_cli', host: bad.host, release: 'r1', silent: true }, {}).upload(ssr);
      await run.cleanup();
    } finally {
      await good.close();
      await bad.close();
    }

    expect(await readdir(client)).toEqual(['app.js']);
    expect(await readdir(ssr)).toEqual(['app.js']);
  });

  it('fails the build under strict, with the reason and the hint', async () => {
    const { dir, outcome } = await failing({ strict: true });

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('source-map upload failed: Ingest rejected the upload (HTTP 500).');
    expect(await readdir(dir)).toEqual(['app.js']);
  });

  it('reads strict from TASALIO_STRICT, for a pipeline that cannot edit the config', async () => {
    expect((await failing({}, { TASALIO_STRICT: '1' })).outcome).toBeInstanceOf(Error);
    expect((await failing({ strict: false }, { TASALIO_STRICT: '1' })).outcome).toBeNull();
  });

  it('fails a strict build on an empty release and on a broken map too', async () => {
    expect((await failing({ strict: true, release: '' })).outcome).toBeInstanceOf(Error);
    expect((await failing({ strict: true }, {}, { 'app.js.map': 'not a source map' })).outcome).toBeInstanceOf(Error);
  });

  it('hands the error to errorHandler instead, when one is given, strict or not', async () => {
    const seen: Error[] = [];
    const { dir, outcome } = await failing({ strict: true, errorHandler: (e) => void seen.push(e) });

    expect(outcome).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.message).toContain('HTTP 500');
    expect(await readdir(dir)).toEqual(['app.js']);
  });

  it('lets errorHandler fail the build by throwing', async () => {
    const { outcome } = await failing({
      errorHandler: (error) => {
        throw error;
      },
    });

    expect(outcome).toBeInstanceOf(Error);
  });
});

describe('request shaping from a plugin', () => {
  it('passes the deadline through, so a server that never answers cannot hold the build', async () => {
    const server: Server = createServer((request) => void request.resume());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const dir = await build();
    capture();

    const started = Date.now();
    try {
      const run = session(
        {
          key: 'tsl_sk_cli',
          host: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          release: 'r1',
          silent: true,
          deadlineMs: 200,
        },
        {},
      );
      await run.upload(dir);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(Date.now() - started).toBeLessThan(3_000);
    expect(warnings.join('\n')).toContain('did not finish within');
  });
});

describe('being switched off', () => {
  it('is a no-op plugin, not a flag threaded through every hook', () => {
    // A Vite config is reused by vitest and Storybook, and both would otherwise pay for loadEnv,
    // a `git rev-parse` and a walk of a directory they never built.
    expect(disabled({ disable: true }, {})).toBe(true);
    expect(disabled({}, { TASALIO_DISABLE: '1' })).toBe(true);
    expect(disabled({}, { TASALIO_DISABLE: 'false' })).toBe(false);
    expect(disabled({}, {})).toBe(false);
  });

  it('stamps nothing when disabled', () => {
    const plugin = tasalioRollup({ disable: true });

    expect(plugin.renderChunk.handler('const a = 1;\n', { fileName: 'a.js' })).toBeNull();
  });

  it('leaves the build config alone when disabled', async () => {
    const plugin = tasalio({ disable: true });

    expect(await plugin.config({}, { command: 'build', mode: 'production' })).toEqual({ define: {} });
  });

  it('uploads without stamping when only injection is off', async () => {
    // For a build under a strict CSP, or with subresource integrity computed elsewhere, where
    // nothing may modify a chunk after another tool has hashed it.
    const plugin = tasalioRollup({ injectDebugIds: false });

    expect(plugin.renderChunk.handler('const a = 1;\n', { fileName: 'a.js' })).toBeNull();
  });
});

describe('an environment that will quietly break this', () => {
  it('names Turborepo, which passes only the environment a task declares', () => {
    const warnings = environmentWarnings('/app/dist', { TURBO_HASH: 'abc' });

    expect(warnings.join('\n')).toContain('passThroughEnv');
  });

  it('says nothing about Turborepo once the key is actually reaching the build', () => {
    expect(environmentWarnings('/app/dist', { TURBO_HASH: 'abc', TASALIO_CLI_KEY: 'tsl_sk_a' })).toEqual([]);
  });

  it('names an output directory inside node_modules, whose files are never served', () => {
    const warnings = environmentWarnings('/app/node_modules/.cache/build', {});

    expect(warnings.join('\n')).toContain('node_modules');
  });
});

describe('the release', () => {
  it('prefers an explicit value over everything, trimmed', () => {
    expect(detectRelease({ TASALIO_RELEASE: '  v1.2.3\n', GITHUB_SHA: 'a'.repeat(40) })).toBe('v1.2.3');
  });

  /**
   * On `pull_request`, `GITHUB_SHA` is a synthetic merge commit that exists only inside the
   * runner: it is in nobody's history, so a release named after it matches nothing the deployed
   * application will ever report.
   */
  it('reads the head sha out of the event payload on a GitHub pull request', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-event-'));
    const path = join(dir, 'event.json');
    await writeFile(path, JSON.stringify({ pull_request: { head: { sha: 'b'.repeat(40) } } }), 'utf8');

    expect(
      detectRelease({
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: path,
        GITHUB_SHA: 'a'.repeat(40),
      }),
    ).toBe('b'.repeat(40));
  });

  const releaseCases = (JSON.parse(readFileSync(new URL('../spec/fixtures/release.json', import.meta.url), 'utf8')) as {
    cases: { name: string; capability: string; env: Record<string, string>; options?: { release?: string }; release: string | null }[];
  }).cases.filter((entry) => entry.capability === 'server');
  for (const entry of releaseCases) {
    it(entry.name, () => {
      const here = process.cwd();
      // The spec runs these outside a repository, so git has nothing to say.
      process.chdir(tmpdir());
      try {
        const flags = new Map(entry.options?.release === undefined ? [] : [['release', entry.options.release]]);
        expect(resolve({ flags, repeated: new Map(), env: entry.env }).release || releaseSource(entry.env).release).toBe(entry.release ?? '');
      } finally {
        process.chdir(here);
      }
    });
  }

  it('reads SPEC 23\'s list in its order, skipping empty values and unexpanded names', () => {
    expect(releaseSource({ GITHUB_SHA: 'gh', HEROKU_BUILD_COMMIT: 'heroku' })).toEqual({ release: 'heroku', source: 'HEROKU_BUILD_COMMIT' });
    expect(releaseSource({ CI_COMMIT_SHA: 'main', CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: 'mr' }).release).toBe('mr');
    expect(releaseSource({ GIT_COMMIT: 'generic', BUILDKITE_COMMIT: 'bk' }).release).toBe('bk');
    expect(releaseSource({ SOURCE_VERSION: ' ', GIT_COMMIT: 'GIT_COMMIT', BUILD_VCS_NUMBER: 'tc' })).toEqual({ release: 'tc', source: 'BUILD_VCS_NUMBER' });
    expect(releaseSource({ FLY_IMAGE_REF: 'registry.fly.io/app:x', TRAVIS_PULL_REQUEST_SHA: 'travis' }).release).toBe('travis');
  });

  it('puts the hosting platform before the GitHub pull request head', async () => {
    const event = join(await mkdtemp(join(tmpdir(), 'tasalio-event-')), 'event.json');
    await writeFile(event, JSON.stringify({ pull_request: { head: { sha: 'head' } } }));
    const pr = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, GITHUB_SHA: 'merge' };

    expect(releaseSource(pr).release).toBe('head');
    expect(releaseSource({ ...pr, VERCEL_GIT_COMMIT_SHA: 'vercel' }).release).toBe('vercel');
  });

  it('falls back to the CI variable, then to git, and never to a shortened sha', () => {
    expect(detectRelease({ CI_COMMIT_SHA: 'c'.repeat(40) })).toBe('c'.repeat(40));
    expect(detectRelease({})).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('the Next.js post-compile hook', () => {
  it('stamps and uploads the client chunks, and uploads server maps without deleting them', async () => {
    const { tasalioNext } = await import('../src/bundler/next.js');
    const distDir = await mkdtemp(join(tmpdir(), 'tasalio-next-'));
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(distDir, 'static', 'chunks'), { recursive: true });
    await mkdir(join(distDir, 'server'), { recursive: true });
    await writeFile(join(distDir, 'static', 'chunks', 'page.js'), 'x();\n//# sourceMappingURL=page.js.map\n');
    await writeFile(join(distDir, 'static', 'chunks', 'page.js.map'), MAP);
    await writeFile(join(distDir, 'server', 'route.js'), 'y();\n//# sourceMappingURL=route.js.map\n');
    await writeFile(join(distDir, 'server', 'route.js.map'), MAP);
    const server = await ingest();

    try {
      await tasalioNext({ host: server.host, key: 'tsl_sk_cli', release: 'r1', silent: true })({ distDir });

      expect(server.requests).toBe(2);
      expect(await readFile(join(distDir, 'static', 'chunks', 'page.js'), 'utf8')).toContain('_tasalioDebugIdIdentifier');
      expect(await readdir(join(distDir, 'static', 'chunks'))).toEqual(['page.js']);
      expect((await readdir(join(distDir, 'server'))).sort()).toEqual(['route.js', 'route.js.map']);
    } finally {
      await server.close();
    }
  });

  it('puts basePath on the browser chunks\' URLs only', async () => {
    const { tasalioNext } = await import('../src/bundler/next.js');
    const distDir = await mkdtemp(join(tmpdir(), 'tasalio-next-'));
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(distDir, 'static'), { recursive: true });
    await mkdir(join(distDir, 'server'), { recursive: true });
    await writeFile(join(distDir, 'static', 'page.js'), 'x();\n//# sourceMappingURL=page.js.map\n');
    await writeFile(join(distDir, 'static', 'page.js.map'), MAP);
    await writeFile(join(distDir, 'server', 'route.js'), 'y();\n//# sourceMappingURL=route.js.map\n');
    await writeFile(join(distDir, 'server', 'route.js.map'), MAP);
    const server = await ingest();

    try {
      await tasalioNext({ host: server.host, key: 'tsl_sk_cli', release: 'r1', silent: true, basePath: '/app' })({ distDir });
      const sent = server.bodies.join('\n');

      expect(sent).toContain('~/app/_next/static/page.js');
      expect(sent).toContain('~/.next/server/route.js');
    } finally {
      await server.close();
    }
  });

  const nextBuild = async (page: string): Promise<string> => {
    const { mkdir } = await import('node:fs/promises');
    const distDir = await mkdtemp(join(tmpdir(), 'tasalio-next-'));
    await mkdir(join(distDir, 'static', 'chunks'), { recursive: true });
    await mkdir(join(distDir, 'server'), { recursive: true });
    await writeFile(join(distDir, 'static', 'chunks', 'page.js'), page);
    await writeFile(join(distDir, 'static', 'chunks', 'page.js.map'), MAP);

    return distDir;
  };

  it('uploads Turbopack\'s own ids and never rewrites those chunks', async () => {
    const { tasalioNext } = await import('../src/bundler/next.js');
    const id = '3f1c2a8e-9b7d-4c1e-8f2a-6d5b4c3a2e1f';
    const page = `globalThis._debugIds={};x();\n//# debugId=${id}\n//# sourceMappingURL=page.js.map\n`;
    const distDir = await nextBuild(page);
    const server = await ingest();

    try {
      await tasalioNext({ host: server.host, key: 'tsl_sk_cli', release: 'r1', silent: true })({ distDir });
    } finally {
      await server.close();
    }

    expect(server.requests).toBe(1);
    expect(await readFile(join(distDir, 'static', 'chunks', 'page.js'), 'utf8')).toBe(page.replace('\n//# sourceMappingURL=page.js.map', ''));
  });

  it('touches no chunk under experimental.sri, and still uploads and removes the maps', async () => {
    const { tasalioNext } = await import('../src/bundler/next.js');
    const page = 'x();\n//# sourceMappingURL=page.js.map\n';
    const distDir = await nextBuild(page);
    await writeFile(join(distDir, 'server', 'subresource-integrity-manifest.json'), '{}');
    const server = await ingest();

    try {
      await tasalioNext({ host: server.host, key: 'tsl_sk_cli', release: 'r1', silent: true })({ distDir });
    } finally {
      await server.close();
    }

    expect(server.requests).toBe(1);
    expect(await readFile(join(distDir, 'static', 'chunks', 'page.js'), 'utf8')).toBe(page);
    expect(await readdir(join(distDir, 'static', 'chunks'))).toEqual(['page.js']);
  });

  /** What `next build` leaves with browser maps on: a chunk and its map, a stylesheet's map, and the nomodule polyfills' map, which no chunk names. */
  const ownBuild = async (): Promise<string> => {
    const distDir = await nextBuild('x();\n//# sourceMappingURL=page.js.map\n');
    await writeFile(join(distDir, 'static', 'chunks', 'polyfills-42372ed130431b0a.js'), 'p();\n');
    await writeFile(join(distDir, 'static', 'chunks', '0b1c2d3e4f5a6b7c.js.map'), MAP);
    await writeFile(join(distDir, 'static', 'chunks', 'app.css.map'), MAP);

    return distDir;
  };
  const left = async (distDir: string): Promise<string[]> => (await readdir(join(distDir, 'static', 'chunks'))).sort();

  it('deletes every map the wrapper turned on once they are stored, the one no chunk names too', async () => {
    const { tasalioNext } = await import('../src/bundler/next.js');
    const distDir = await ownBuild();
    const server = await ingest();
    capture();

    try {
      await tasalioNext({ host: server.host, key: 'tsl_sk_cli', release: 'r1', ownMaps: true })({ distDir });
    } finally {
      await server.close();
    }

    expect(server.requests).toBe(1);
    expect(await left(distDir)).toEqual(['page.js', 'polyfills-42372ed130431b0a.js']);
    expect(await readFile(join(distDir, 'static', 'chunks', 'page.js'), 'utf8')).not.toContain('sourceMappingURL');
    expect(logs.join('\n')).toContain('removed 3 source map(s) from the build output');
  });

  it('deletes them when the key is refused, when the host is down, with no key, and when switched off', async () => {
    const { tasalioNext } = await import('../src/bundler/next.js');
    const refused = await ingest(401, 'invalid_api_key');
    capture();

    try {
      for (const options of [
        { host: refused.host, key: 'tsl_sk_revoked' },
        { host: 'http://127.0.0.1:1', key: 'tsl_sk_cli', maxRetries: 0 },
        { key: '' },
        { key: 'tsl_sk_cli', disable: true },
      ]) {
        const distDir = await ownBuild();
        await tasalioNext({ release: 'r1', silent: true, ownMaps: true, ...options })({ distDir });

        expect(await left(distDir)).toEqual(['page.js', 'polyfills-42372ed130431b0a.js']);
      }
    } finally {
      await refused.close();
    }

    expect(warnings.join('\n')).toContain('The key was rejected.');
    expect(warnings.join('\n')).not.toContain('left in place');
  });

  it('deletes them before a strict build fails on the upload', async () => {
    const { tasalioNext } = await import('../src/bundler/next.js');
    const distDir = await ownBuild();
    capture();

    await expect(tasalioNext({ host: 'http://127.0.0.1:1', key: 'tsl_sk_cli', release: 'r1', maxRetries: 0, strict: true, silent: true, ownMaps: true })({ distDir })).rejects.toThrow('source-map upload failed');
    expect(await left(distDir)).toEqual(['page.js', 'polyfills-42372ed130431b0a.js']);
  });

  it('removes every map whether the upload worked or not, and keeps them all for an app that serves them itself', async () => {
    const { tasalioNext } = await import('../src/bundler/next.js');
    const refused = await ingest(401, 'invalid_api_key');
    const stored = await ingest();
    const all = ['0b1c2d3e4f5a6b7c.js.map', 'app.css.map', 'page.js', 'page.js.map', 'polyfills-42372ed130431b0a.js'];
    capture();

    try {
      const failed = await ownBuild();
      await tasalioNext({ host: refused.host, key: 'tsl_sk_revoked', release: 'r1', silent: true })({ distDir: failed });
      expect(await left(failed)).toEqual(['page.js', 'polyfills-42372ed130431b0a.js']);

      const kept = await ownBuild();
      await tasalioNext({ host: stored.host, key: 'tsl_sk_cli', release: 'r1', silent: true, deleteSourcemapsAfterUpload: false })({ distDir: kept });
      expect(await left(kept)).toEqual(all);

      const uploaded = await ownBuild();
      await tasalioNext({ host: stored.host, key: 'tsl_sk_cli', release: 'r1', silent: true })({ distDir: uploaded });
      expect(await left(uploaded)).toEqual(['page.js', 'polyfills-42372ed130431b0a.js']);
    } finally {
      await refused.close();
      await stored.close();
    }
  });

  it('never fails the build from the hook unless strict', async () => {
    const { tasalioNext } = await import('../src/bundler/next.js');
    capture();

    await expect(tasalioNext({ key: 'k', silent: true })({ distDir: join(tmpdir(), 'tasalio-missing-next') })).resolves.toBeUndefined();
  });
});

describe('withTasalio', () => {
  /** Stands in the directory `next build` runs from, with that Next installed. */
  const app = async (next?: string): Promise<void> => {
    const { mkdir } = await import('node:fs/promises');
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-app-'));
    if (next !== undefined) {
      await mkdir(join(dir, 'node_modules', 'next'), { recursive: true });
      await writeFile(join(dir, 'node_modules', 'next', 'package.json'), JSON.stringify({ name: 'next', version: next }));
    }
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  };

  it('leaves the config of a Next without the post-compile hook as it is, and says so once', async () => {
    const { withTasalio } = await import('../src/bundler/next.js');
    capture();

    for (const version of ['15.3.9', '14.2.35', undefined]) {
      await app(version);
      for (const config of [{ reactStrictMode: true }, { productionBrowserSourceMaps: true, compiler: { removeConsole: true } }]) {
        expect(withTasalio(config)).toBe(config);
      }
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('which Next.js has from 15.4, and this is Next.js 15.3.9. Upgrade Next.js');
  });

  it('turns browser maps on from Next 15.4, as its own to delete, and Turbopack\'s ids from 16', async () => {
    const { withTasalio } = await import('../src/bundler/next.js');
    capture();

    for (const [version, turbopack] of [['15.4.0', undefined], ['15.5.0-canary.3', undefined], ['16.5.0', { debugIds: true }]] as const) {
      await app(version);
      const config = withTasalio({}, { key: '', silent: true }) as Record<string, any>;

      expect(config['productionBrowserSourceMaps']).toBe(true);
      expect(config['turbopack']).toEqual(turbopack);

      const distDir = await mkdtemp(join(tmpdir(), 'tasalio-next-'));
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(distDir, 'static'), { recursive: true });
      await writeFile(join(distDir, 'static', 'orphan.js.map'), MAP);
      await config['compiler'].runAfterProductionCompile({ distDir });
      expect(await readdir(join(distDir, 'static'))).toEqual([]);
    }
    expect(warnings.join('\n')).not.toContain('left next.config as it is');
  });

  it('leaves alone the maps of an app that turned them on, or that asked to keep them', async () => {
    const { withTasalio } = await import('../src/bundler/next.js');
    await app('16.5.0');
    capture();

    for (const [config, options] of [
      [{ productionBrowserSourceMaps: true }, {}],
      [{}, { deleteSourcemapsAfterUpload: false }],
    ] as const) {
      const wrapped = withTasalio(config, { key: '', silent: true, ...options }) as Record<string, any>;
      const distDir = await mkdtemp(join(tmpdir(), 'tasalio-next-'));
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(distDir, 'static'), { recursive: true });
      await writeFile(join(distDir, 'static', 'page.js'), 'x();\n//# sourceMappingURL=page.js.map\n');
      await writeFile(join(distDir, 'static', 'page.js.map'), MAP);

      expect(wrapped['productionBrowserSourceMaps']).toBe(true);
      await wrapped['compiler'].runAfterProductionCompile({ distDir });
      expect(await readdir(join(distDir, 'static'))).toEqual(['page.js', 'page.js.map']);
    }
  });

  it('adds the webpack stamper, and runs the user\'s hook before its own', async () => {
    const { withTasalio } = await import('../src/bundler/next.js');
    await app('16.5.0');
    const order: string[] = [];
    const config = withTasalio(
      { basePath: '/app', compiler: { runAfterProductionCompile: () => void order.push('user') }, webpack: (c: { plugins?: unknown[] }) => ({ ...c, user: true }) },
      { disable: false, uploadSourcemaps: false, deleteSourcemapsAfterUpload: false, silent: true },
    ) as Record<string, any>;

    expect(config['productionBrowserSourceMaps']).toBe(true);
    expect(config['basePath']).toBe('/app');
    const built = config['webpack']({ plugins: [] }, { dev: false });
    expect(built.user).toBe(true);
    expect(built.plugins.map((p: object) => p.constructor.name)).toEqual(['TasalioWebpackPlugin']);
    expect(config['webpack']({ plugins: [] }, { dev: true }).plugins).toEqual([]);

    await config['compiler'].runAfterProductionCompile({ distDir: join(tmpdir(), 'tasalio-missing-next') });
    expect(order).toEqual(['user']);
  });

  it('keeps maps the app turned off, wraps a config function, and changes nothing when switched off', async () => {
    const { withTasalio } = await import('../src/bundler/next.js');
    await app('16.5.0');
    const config = (await (withTasalio(async () => ({ productionBrowserSourceMaps: false })) as () => Promise<Record<string, unknown>>)());

    expect(config['productionBrowserSourceMaps']).toBe(false);
    expect(withTasalio({ a: 1 }, { disable: true })).toEqual({ a: 1 });
    vi.stubEnv('TASALIO_DISABLE', '1');
    expect(withTasalio({ a: 1 })).toEqual({ a: 1 });
  });
});
