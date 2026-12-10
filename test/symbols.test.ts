import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../src/cli.js';
import { MAX_SYMBOL_FILE_BYTES, MAX_SYMBOL_FILES } from '../src/limits.js';

interface Upload {
  key: string;
  fields: Record<string, string[]>;
  files: Buffer[];
  gzipped: boolean[];
}

/** A stand-in for POST /v1/sourcemaps with kind=symbols and its pre-flight, answering as api.md section 10.2 says. */
describe('symbols upload', () => {
  let server: Server;
  let host: string;
  let uploads: Upload[];
  let limits: Record<string, unknown> | undefined;
  let refuse: { status: number; body: unknown } | undefined;
  let held: Set<string>;
  let out: string[];
  let err: string[];

  const symbols = (...args: string[]): Promise<number> =>
    run(['symbols', 'upload', ...args, '--host', host], (line) => out.push(line), (line) => err.push(line), { TASALIO_CLI_KEY: 'tsl_sk_cli', TASALIO_CREDENTIALS: join(tmpdir(), 'no-such-credentials.json') });
  const buildId = (body: Buffer): string => createHash('sha1').update(body).digest('hex');

  async function build(names: string[]): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-symbols-'));
    for (const name of names) {
      await mkdir(join(dir, name, '..'), { recursive: true });
      await writeFile(join(dir, name), Buffer.concat([Buffer.from('\x7fELF'), Buffer.from(name.repeat(200))]));
    }

    return dir;
  }

  beforeEach(async () => {
    uploads = [];
    held = new Set();
    out = [];
    err = [];
    refuse = undefined;
    limits = { maxFileBytes: 20_971_520, maxPartBytes: 20_971_520, maxRequestBytes: 62_914_560, maxBatchBytes: 16_777_216, concurrency: 4, compression: ['gzip'], maxSymbolFileBytes: 67_108_864, maxSymbolFilesPerRequest: 4, maxSymbolFilesPerRelease: 16 };
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const answer = (status: number, body: unknown): void => void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        if (request.url === '/v1/sourcemaps/check') return answer(200, { stored: [], ...(limits === undefined ? {} : { limits }) });
        if (request.url !== '/v1/sourcemaps' || request.method !== 'POST') return answer(404, { error: 'not_found' });

        const upload: Upload = { key: String(request.headers.authorization), fields: {}, files: [], gzipped: [] };
        const boundary = /boundary=(.+)$/.exec(request.headers['content-type'] ?? '')?.[1] ?? '';
        for (const part of Buffer.concat(chunks).toString('binary').split(`--${boundary}`)) {
          const name = /name="([^"]+)"/.exec(part)?.[1];
          if (name === undefined) continue;
          const value = Buffer.from(part.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, ''), 'binary');
          if (name !== 'files[]') (upload.fields[name] ??= []).push(value.toString('utf8'));
          else {
            const zipped = value[0] === 0x1f && value[1] === 0x8b;
            upload.gzipped.push(zipped);
            upload.files.push(zipped ? gunzipSync(value) : value);
          }
        }
        uploads.push(upload);
        if (refuse !== undefined) return answer(refuse.status, refuse.body);

        const artifacts = upload.files.map((body, at) => {
          const id = `${upload.fields['release']![0]} ${buildId(body)}`;
          const stored = !held.has(id);
          held.add(id);

          return { file_url: upload.fields['urls[]']![at], debug_id: buildId(body), size: body.length, stored };
        });
        const stored = artifacts.filter((artifact) => artifact.stored).length;
        answer(201, { stored, duplicates: artifacts.length - stored, evicted: 0, artifacts });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));

  it('sends every .symbols file of a directory, four a request, gzipped, and says what became of each', async () => {
    const names = ['app.android-arm.symbols', 'app.android-arm64.symbols', 'app.android-x64.symbols', 'app.ios-arm64.symbols', 'nested/app.linux-x64.symbols'];
    const dir = await build([...names, 'notes.txt']);

    expect(await symbols(dir, '--release', 'app@1.4.0+12', '--dist', '12')).toBe(0);

    expect(uploads.map((upload) => upload.files.length)).toEqual([4, 1]);
    expect(uploads[0]).toMatchObject({ key: 'Bearer tsl_sk_cli', fields: { release: ['app@1.4.0+12'], dist: ['12'], kind: ['symbols'] }, gzipped: [true, true, true, true] });
    expect(uploads.flatMap((upload) => upload.fields['urls[]'])).toEqual(names.map((name) => name.replace('nested/', '')));
    expect(uploads[0]!.files[0]!.subarray(0, 4).toString('latin1')).toBe('\x7fELF');
    expect(uploads[0]!.fields['debug_ids[]']).toBeUndefined();
    for (const [at, body] of uploads.flatMap((upload) => upload.files).entries()) {
      expect(out.some((line) => line.startsWith('stored') && line.includes(buildId(body)) && line.includes(names[at]!.replace('nested/', '')))).toBe(true);
    }
    expect(out.at(-1)).toBe('Symbol files: 5 stored.');

    out = [];
    expect(await symbols(dir, '--release', 'app@1.4.0+12', '--dist', '12')).toBe(0);
    expect(out.filter((line) => line.startsWith('duplicate'))).toHaveLength(5);
    expect(out.at(-1)).toBe('Symbol files: 0 stored, 5 already there.');
  });

  it('takes files by name, and prints one JSON object a file with --json', async () => {
    const dir = await build(['a.symbols', 'b.symbols', 'c.symbols']);

    expect(await symbols(join(dir, 'a.symbols'), join(dir, 'c.symbols'), '--release', 'r1', '--json')).toBe(0);

    const records = out.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toEqual([
      { type: 'symbols', file: join(dir, 'a.symbols'), debugId: buildId(uploads[0]!.files[0]!), stored: true },
      { type: 'symbols', file: join(dir, 'c.symbols'), debugId: buildId(uploads[0]!.files[1]!), stored: true },
      { type: 'symbols.upload', release: 'r1', stored: 2, duplicates: 0, evicted: 0 },
    ]);
  });

  it('keeps to the limits the server reports', async () => {
    limits = { ...limits, maxSymbolFilesPerRequest: 2, maxSymbolFileBytes: 4000 };
    const dir = await build(['a.symbols', 'b.symbols', 'c.symbols']);

    expect(await symbols(dir, '--release', 'r1')).toBe(0);
    expect(uploads.map((upload) => upload.files.length)).toEqual([2, 1]);

    uploads = [];
    await writeFile(join(dir, 'huge.symbols'), Buffer.alloc(4001));
    expect(await symbols(dir, '--release', 'r1')).toBe(1);
    expect(uploads).toEqual([]);
    expect(err.join('\n')).toContain('huge.symbols');
  });

  it('falls back to the spec\'s limits, still gzipped, when the server reports none', async () => {
    limits = undefined;
    const dir = await build(['a.symbols', 'b.symbols', 'c.symbols', 'd.symbols', 'e.symbols']);

    expect(await symbols(dir, '--release', 'r1')).toBe(0);
    expect(uploads.map((upload) => upload.files.length)).toEqual([MAX_SYMBOL_FILES, 1]);
    expect(uploads[0]!.gzipped).toEqual([true, true, true, true]);
    expect(MAX_SYMBOL_FILE_BYTES).toBe(67_108_864);
  });

  it('says why the server refused a file, and exits 1', async () => {
    refuse = { status: 400, body: { error: 'invalid_symbol_file' } };
    const dir = await build(['a.symbols']);

    expect(await symbols(dir, '--release', 'r1')).toBe(1);
    expect(err.join('\n')).toMatch(/not a symbol file/);
  });

  it('needs files, a release and a key', async () => {
    const empty = await build(['notes.txt']);
    const dir = await build(['a.symbols']);
    const bare = { TASALIO_CREDENTIALS: join(tmpdir(), 'no-such-credentials.json') };

    expect(await symbols(empty, '--release', 'r1')).toBe(1);
    expect(await run(['symbols', 'upload', '--host', host, '--release', 'r1'], () => {}, () => {}, bare)).toBe(2);
    expect(await run(['symbols', 'upload', dir, '--host', host, '--release', 'r1'], () => {}, () => {}, bare)).toBe(4);
    expect(uploads).toEqual([]);
  });

  it('names the release as an upload of source maps would', async () => {
    const dir = await build(['a.symbols']);

    expect(await run(['symbols', 'upload', dir, '--host', host], () => {}, () => {}, { TASALIO_CLI_KEY: 'k', TASALIO_RELEASE: 'app@2.0.0' })).toBe(0);
    expect(uploads[0]!.fields['release']).toEqual(['app@2.0.0']);
  });
});
