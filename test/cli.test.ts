import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { VERSION, escaped, parse, run, streamFailed } from '../src/cli.js';
import { readFileSync } from 'node:fs';
import {
  CONSERVATIVE_BATCH_BYTES,
  MAX_FILE_BYTES,
  MAX_NAME_BYTES,
  MAX_REQUEST_BYTES,
  MAX_SYMBOL_FILE_BYTES,
  MAX_SYMBOL_FILES,
  RECOMMENDED_BATCH_BYTES,
} from '../src/limits.js';

describe('argument parsing', () => {
  it('reads both --flag value and --flag=value', () => {
    const a = parse(['sourcemaps', 'upload', './dist', '--release', 'r1']);
    const b = parse(['sourcemaps', 'upload', './dist', '--release=r1']);

    expect(a.flags.get('release')).toBe('r1');
    expect(b.flags.get('release')).toBe('r1');
    expect(a.positional).toEqual(['sourcemaps', 'upload', './dist']);
  });

  it('treats a flag followed by another flag as a boolean', () => {
    // Otherwise `--dry-run --release x` would set dry-run to "--release".
    const args = parse(['--dry-run', '--release', 'r1']);

    expect(args.flags.get('dry-run')).toBe(true);
    expect(args.flags.get('release')).toBe('r1');
  });

  it('handles a trailing bare flag', () => {
    expect(parse(['x', '--dry-run']).flags.get('dry-run')).toBe(true);
  });

  it('never lets a switch eat the directory', () => {
    // The natural order. It used to set dry-run to "./dist" and then report a missing directory.
    const args = parse(['sourcemaps', 'upload', '--dry-run', './dist', '--release', 'r1']);

    expect(args.flags.get('dry-run')).toBe(true);
    expect(args.positional).toEqual(['sourcemaps', 'upload', './dist']);
  });
});

const CREDENTIALS = join(tmpdir(), `tasalio-cli-test-${process.pid}`, 'credentials.json');
process.env['TASALIO_CREDENTIALS'] = CREDENTIALS;

describe('the command surface', () => {
  const capture = () => {
    const lines: string[] = [];

    return { lines, write: (line: string) => lines.push(line) };
  };

  it('prints the version', async () => {
    const out = capture();

    expect(await run(['--version'], out.write, out.write)).toBe(0);
    expect(out.lines).toEqual([VERSION]);
  });

  it('prints usage and exits 2 when called with nothing', async () => {
    const out = capture();

    expect(await run([], out.write, out.write)).toBe(2);
    expect(out.lines.join('\n')).toContain('Usage');
  });

  it('detects the release rather than demanding one, and says which it used', async () => {
    const out = capture();
    await run(['sourcemaps', 'upload', './definitely-missing', '--key', 'k'], out.write, out.write, { TASALIO_CREDENTIALS: CREDENTIALS, GITHUB_SHA: 'a'.repeat(40) });

    expect(out.lines.join('\n')).toContain(`Release not given; using ${'a'.repeat(40)}.`);
  });

  it('prints the release, and where it came from under --json', async () => {
    const out = capture();
    expect(await run(['release'], out.write, out.write, { VERCEL_GIT_COMMIT_SHA: 'b'.repeat(40) })).toBe(0);
    expect(out.lines).toEqual(['b'.repeat(40)]);

    const json = capture();
    expect(await run(['release', '--json'], json.write, json.write, { TASALIO_RELEASE: 'web@1' })).toBe(0);
    expect(JSON.parse(json.lines[0]!)).toEqual({ type: 'release', release: 'web@1', source: 'TASALIO_RELEASE' });
  });

  it('rejects an unknown command with exit 2', async () => {
    const out = capture();

    expect(await run(['deploy'], out.write, out.write)).toBe(2);
    expect(out.lines.join('\n')).toContain('Unknown command');
  });

  it('puts only NDJSON on stdout under --json, errors included', async () => {
    const out = capture();
    const err = capture();

    expect(await run(['deploys', 'new', '--json', '--release', 'r1'], out.write, err.write, { TASALIO_CREDENTIALS: CREDENTIALS })).toBe(4);
    expect(out.lines).toHaveLength(1);
    expect(JSON.parse(out.lines[0]!)).toMatchObject({ type: 'error', error: 'auth', exit: 4, message: 'Missing a key.' });
  });

  it('sends test-error with sent_at, the time the request was built', async () => {
    const bodies: Record<string, unknown>[] = [];
    const server: Server = createServer((request, response) => {
      let raw = '';
      request.on('data', (chunk) => (raw += chunk));
      request.on('end', () => {
        bodies.push(JSON.parse(raw) as Record<string, unknown>);
        response.writeHead(202, { 'content-type': 'application/json' }).end('{"received":1}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const before = Date.now();
    try {
      const host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      expect(await run(['test-error', '--host', host, '--key', 'tsl_pk_x'], () => {}, () => {}, { TASALIO_CREDENTIALS: CREDENTIALS })).toBe(0);
    } finally {
      server.close();
    }

    const sentAt = Date.parse(String(bodies[0]!['sent_at']));
    expect(sentAt).toBeGreaterThanOrEqual(before);
    expect(sentAt).toBeLessThanOrEqual(Date.now());
  });
});

describe('what a failed upload costs', () => {
  const build = async (map = '{"version":3,"sources":["a.ts"],"mappings":"AAAA"}'): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-exit-'));
    await writeFile(join(dir, 'app.js'), 'x();\n//# sourceMappingURL=app.js.map\n', 'utf8');
    await writeFile(join(dir, 'app.js.map'), map, 'utf8');

    return dir;
  };

  const against = async (
    status: number,
    body: unknown,
    argv: (host: string) => string[],
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number; out: string[]; err: string[] }> => {
    const server: Server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        const check = (request.url ?? '').endsWith('/check');
        response.writeHead(check ? 200 : status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(check ? { stored: [] } : body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const out: string[] = [];
    const err: string[] = [];

    try {
      const host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const code = await run(argv(host), (line) => out.push(line), (line) => err.push(line), { TASALIO_CREDENTIALS: CREDENTIALS, ...env });

      return { code, out, err };
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };

  const upload = (dir: string, host: string, ...more: string[]): string[] => [
    'sourcemaps', 'upload', dir, '--key', 'tsl_sk_cli', '--release', 'r1', '--host', host, '--quiet', '--retries', '1', ...more,
  ];
  const CI = { CI: 'true' };

  it('exits 0 under --soft when the server refuses, and says on stderr that nothing went up', async () => {
    const dir = await build();
    const { code, out, err } = await against(500, { error: 'boom' }, (host) => upload(dir, host, '--soft'), CI);

    expect(code).toBe(0);
    expect(err.join('\n')).toContain('WARNING: source maps were not uploaded.');
    expect(err.join('\n')).toContain('Ingest rejected the upload (HTTP 500).');
    expect(out).toEqual([]);
  });

  it('fails in CI and out of it, with the exit code of the cause', async () => {
    const dir = await build();

    expect((await against(500, {}, (host) => upload(dir, host))).code).toBe(1);
    expect((await against(500, {}, (host) => upload(dir, host), CI)).code).toBe(1);
    expect((await against(401, { error: 'invalid_api_key' }, (host) => upload(dir, host))).code).toBe(4);
    expect((await against(403, { error: 'cli_scope_required' }, (host) => upload(dir, host))).code).toBe(5);

    const json = await against(403, { error: 'cli_scope_required' }, (host) => upload(dir, host, '--json'), CI);
    expect(json.code).toBe(5);
    expect(JSON.parse(json.out.at(-1)!)).toMatchObject({ type: 'error', error: 'permission' });
  });

  it('exits 4 without a key, and 0 under --soft', async () => {
    const dir = await build();
    const env = { TASALIO_CREDENTIALS: CREDENTIALS, ...CI };

    expect(await run(['sourcemaps', 'upload', dir, '--release', 'r1'], () => {}, () => {}, env)).toBe(4);
    expect(await run(['sourcemaps', 'upload', dir, '--release', 'r1', '--soft'], () => {}, () => {}, env)).toBe(0);
  });

  it('refuses a release that came out of the shell empty', async () => {
    const err: string[] = [];
    const code = await run(['sourcemaps', 'upload', await build(), '--key', 'k', '--release', ''], () => {}, (l) => err.push(l), {});

    expect(code).toBe(2);
    expect(err.join('\n')).toContain('--release is empty');
  });

  it('soft-fails under --soft for a map that is not JSON, a missing directory, and a build without maps', async () => {
    const bad = await build('not a source map');
    expect((await against(201, { stored: 1 }, (host) => upload(bad, host, '--soft'))).code).toBe(0);
    expect((await against(201, { stored: 1 }, (host) => upload(bad, host), CI)).code).toBe(1);
    expect((await against(201, {}, (host) => upload('./definitely-missing', host, '--soft'))).code).toBe(0);

    const bare = await mkdtemp(join(tmpdir(), 'tasalio-exit-'));
    await writeFile(join(bare, 'app.js'), 'x();\n', 'utf8');
    const soft = await against(201, {}, (host) => upload(bare, host, '--soft'));
    expect(soft.code).toBe(0);
    expect(soft.err.join('\n')).toContain('No source maps found');
  });

  it('exits 0 and says nothing alarming when the upload worked', async () => {
    const dir = await build();
    const { code, err } = await against(201, { stored: 1, artifacts: [] }, (host) => upload(dir, host));

    expect(code).toBe(0);
    expect(err).toEqual([]);
  });

  it('deletes every map with --delete-after, duplicate and empty ones too, and still exits non-zero when the upload failed', async () => {
    const withCopies = async (): Promise<string> => {
      const dir = await build();
      const files = { 'a.js': 'const a=1;\n', 'copy.js': 'const a=1;\n', 'e.js': 'e();\n', 'e.js.map': '{"version":3,"sources":[],"mappings":""}' };
      for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content, 'utf8');
      for (const name of ['a.js.map', 'copy.js.map']) await writeFile(join(dir, name), '{"version":3,"sources":["a.ts"],"mappings":"AAAA"}', 'utf8');

      return dir;
    };

    const failed = await withCopies();
    expect((await against(500, {}, (host) => upload(failed, host, '--delete-after'))).code).not.toBe(0);
    expect((await readdir(failed)).filter((f) => f.endsWith('.map'))).toEqual([]);
    expect(await readFile(join(failed, 'app.js'), 'utf8')).not.toContain('sourceMappingURL');

    const worked = await withCopies();
    const { code, out } = await against(201, { stored: 1, duplicates: 1, artifacts: [] }, (host) => upload(worked, host, '--delete-after', '--json'));
    expect(code).toBe(0);
    expect((await readdir(worked)).filter((f) => f.endsWith('.map'))).toEqual([]);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ type: 'sourcemaps.upload', uploaded: 2, duplicates: 1, empty: 1, deleted: 4 });
  });

  it('exits 1 for --strict finding warnings in an upload that worked', async () => {
    const dir = await build();
    await writeFile(join(dir, 'bare.js'), 'y();\n', 'utf8');

    expect((await against(201, { stored: 1, artifacts: [] }, (host) => upload(dir, host, '--strict'))).code).toBe(1);
    expect((await against(201, { stored: 1, artifacts: [] }, (host) => upload(dir, host))).code).toBe(0);
  });

  it('exits 2 for a command that was written wrong, in CI or not', async () => {
    const dir = await build();
    const err: string[] = [];
    const fail = (line: string): void => void err.push(line);
    const base = ['sourcemaps', 'upload', dir, '--key', 'k', '--release', 'r1'];

    expect(await run(['sourcemaps', 'inject', dir, '--strcit'], () => {}, fail, CI)).toBe(2);
    expect(err.join('\n')).toContain('Unknown flag --strcit');
    expect(await run([...base, '--timeout', 'soon'], () => {}, fail, CI)).toBe(2);
    expect(await run([...base, '--header', 'no-colon'], () => {}, fail, CI)).toBe(2);
    expect(await run([...base, '--host', 'not a url'], () => {}, fail, CI)).toBe(2);
    expect(await run([...base, '--dotenv-file', './no-such.env'], () => {}, fail, CI)).toBe(2);
    expect(await run(['sourcemaps', 'upload', '--key', 'k'], () => {}, fail, CI)).toBe(2);
    expect(await run(['sourcemaps', 'uplaod', dir], () => {}, fail, CI)).toBe(2);
    expect(await run(['status', '--projcet', 'web'], () => {}, fail, CI)).toBe(2);
    expect(err.join('\n')).not.toContain('WARNING: source maps were not uploaded.');
  });

  it('documents the exit codes in --help', async () => {
    const out: string[] = [];
    await run(['--help'], (line) => out.push(line), () => {});

    expect(out.join('\n')).toContain('3 a person must act');
    expect(out.join('\n')).toContain('--strict');
  });
});

describe('sourcemaps check', () => {
  it('says which maps the server holds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-check-'));
    await writeFile(join(dir, 'app.js'), 'x();\n//# sourceMappingURL=app.js.map\n', 'utf8');
    await writeFile(join(dir, 'app.js.map'), '{"version":3,"sources":["a.ts"],"mappings":"AAAA"}', 'utf8');
    let stored: string[] = [];
    const server: Server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ stored: stored.length ? stored : [] }));
        if (stored.length === 0) stored = ['never'];
        void body;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const out: string[] = [];

    try {
      const code = await run(['sourcemaps', 'check', dir, '--key', 'k', '--host', host, '--json'], (l) => out.push(l), () => {}, { TASALIO_CREDENTIALS: CREDENTIALS });
      expect(code).toBe(1);
      expect(JSON.parse(out[0]!)).toMatchObject({ type: 'sourcemap', file: 'app.js', stored: false, injected: false });
      expect(JSON.parse(out.at(-1)!)).toMatchObject({ type: 'sourcemaps.check', maps: 1, missing: 1, serverChecked: true });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('the executable, when something escapes', () => {
  it('prints one line for an error nothing caught, and exits 1', () => {
    const lines: string[] = [];
    const target = { exitCode: undefined as number | undefined };

    escaped(new Error('disk full'), (line) => lines.push(line), target);

    expect(lines).toEqual(['tasalio: disk full']);
    expect(target.exitCode).toBe(1);
  });

  it('ignores a closed pipe, which is a reader that stopped reading', () => {
    const lines: string[] = [];
    const target = { exitCode: undefined as number | undefined };

    streamFailed(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }), (line) => lines.push(line), target);

    expect(lines).toEqual([]);
    expect(target.exitCode).toBeUndefined();
  });

  it('reports any other stream error in one line instead of a stack, and exits 1', () => {
    const lines: string[] = [];
    const target = { exitCode: undefined as number | undefined };

    streamFailed(Object.assign(new Error('write EIO'), { code: 'EIO' }), (line) => lines.push(line), target);

    expect(lines).toEqual(['tasalio: could not write output: write EIO']);
    expect(target.exitCode).toBe(1);
  });
});

describe('the published contract', () => {
  it('keeps the version constant in step with the manifest', async () => {
    // The previous SDK set kept these in sync with a comment and was already out of sync.
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

    expect(VERSION).toBe(manifest.version);
  });

  it('declares MIT where registries actually look', async () => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

    expect(manifest.license).toBe('MIT');
  });

  it('ships no runtime dependencies', async () => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

    expect(manifest.dependencies ?? {}).toEqual({});
  });

  /**
   * The compiled-in limits are fallbacks used before the server has published its own, so they have
   * to be ordered sensibly among themselves. A batch bigger than a request, or a conservative
   * default above the recommended one, would send something the server is certain to refuse.
   */
  it('keeps the fallback limits equal to the spec contract', () => {
    const contract = JSON.parse(readFileSync(new URL('../spec/contracts/limits.json', import.meta.url), 'utf8')).sourcemaps;

    expect(contract).toMatchObject({
      maxFileBytes: MAX_FILE_BYTES,
      maxRequestBytes: MAX_REQUEST_BYTES,
      recommendedBatchBytes: RECOMMENDED_BATCH_BYTES,
      maxNameBytes: MAX_NAME_BYTES,
      maxSymbolFileBytes: MAX_SYMBOL_FILE_BYTES,
      maxSymbolFilesPerRequest: MAX_SYMBOL_FILES,
    });
  });

  it('keeps the fallback limits internally consistent', () => {
    expect(CONSERVATIVE_BATCH_BYTES).toBeLessThan(RECOMMENDED_BATCH_BYTES);
    expect(RECOMMENDED_BATCH_BYTES).toBeLessThan(MAX_REQUEST_BYTES);
    expect(MAX_FILE_BYTES).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    expect(MAX_NAME_BYTES).toBeGreaterThan(0);
  });
});
