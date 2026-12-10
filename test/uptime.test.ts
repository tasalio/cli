import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../src/cli.js';

type Json = Record<string, unknown>;

const DEFAULTS: Json = {
  kind: 'http', name: '', target: '', method: 'GET', headers: [], body: '', expectStatus: '200-399', keyword: '', keywordAbsent: false,
  intervalSeconds: 300, timeoutSeconds: 10, schedule: '', timezone: 'UTC', graceMinutes: 5, maxRuntimeMinutes: 0, paused: false,
  public: false, publicName: null, publicGroup: null, publicPosition: 0,
};

/** A stand-in for api.md section 22: monitors and maintenance by a CLI key, kept in memory. */
describe('monitors and maintenance', () => {
  let server: Server;
  let host: string;
  let monitors: Map<string, Json>;
  let secrets: Map<string, Record<string, string>>;
  let windows: Json[];
  let requests: { method: string; path: string; key: string | undefined; body: Json | undefined }[];
  let scripted: { status: number; body: Json; headers?: Record<string, string> }[];
  let out: string[];
  let err: string[];
  let slept: number[];
  let dir: string;

  const cli = (args: string[], env: NodeJS.ProcessEnv = {}): Promise<number> =>
    run([...args, '--host', host], (line) => out.push(line), (line) => err.push(line), { TASALIO_CLI_KEY: 'tsl_sk_cli', TASALIO_CREDENTIALS: join(dir, 'none.json'), ...env }, {
      sleep: async (ms) => void slept.push(ms),
    });
  const writes = (): typeof requests => requests.filter((request) => request.method !== 'GET');
  const json = (): Json[] => out.map((line) => JSON.parse(line) as Json);
  const file = async (content: unknown): Promise<string> => {
    const path = join(dir, 'tasalio.monitors.json');
    await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));

    return path;
  };
  const seed = (handle: string, fields: Json, headers: Record<string, string> = {}): void => {
    monitors.set(handle, { handle, ...DEFAULTS, name: handle, ...fields, headers: Object.keys(headers).map((name) => ({ name })) });
    secrets.set(handle, headers);
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tasalio-uptime-'));
    monitors = new Map();
    secrets = new Map();
    windows = [];
    requests = [];
    scripted = [];
    out = [];
    err = [];
    slept = [];
    server = createServer((request, response) => {
      let raw = '';
      request.on('data', (chunk) => (raw += chunk));
      request.on('end', () => {
        const answer = (status: number, body: Json, headers: Record<string, string> = {}): void => void response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
        const method = request.method ?? '';
        const path = request.url ?? '';
        const body = raw === '' ? undefined : (JSON.parse(raw) as Json);
        requests.push({ method, path, key: request.headers.authorization, body });
        if (request.headers.authorization !== 'Bearer tsl_sk_cli') return answer(401, { error: 'missing_api_key' });
        const next = scripted.shift();
        if (next !== undefined) return answer(next.status, next.body, next.headers);

        const handle = /^\/v1\/monitors\/([^/]+)$/.exec(path)?.[1];
        const ending = /^\/v1\/maintenance\/([^/]+)\/end$/.exec(path)?.[1];
        if (method === 'GET' && path === '/v1/monitors') return answer(200, { monitors: [...monitors.values()].sort((a, b) => String(a['handle']).localeCompare(String(b['handle']))) });
        if (method === 'PUT' && handle !== undefined) {
          const unknown = Object.keys(body ?? {}).find((field) => !(field in DEFAULTS) && field !== 'handle');
          if (unknown !== undefined) return answer(400, { error: 'invalid_body', message: `unknown field \`${unknown}\`` });
          if (typeof body?.['intervalSeconds'] === 'number' && body['intervalSeconds'] < 30) {
            return answer(400, { error: 'invalid_input', field: 'intervalSeconds', message: 'A check runs every 30 seconds to 24 hours.' });
          }
          const had = monitors.get(handle);
          const sent = body?.['headers'] as { name: string; value?: string }[] | undefined;
          if (sent !== undefined) secrets.set(handle, Object.fromEntries(sent.map((header) => [header.name, header.value ?? secrets.get(handle)?.[header.name] ?? ''])));
          const monitor = { handle, ...DEFAULTS, name: handle, ...had, ...body, headers: Object.keys(secrets.get(handle) ?? {}).map((name) => ({ name })) };
          monitors.set(handle, monitor);

          return answer(had === undefined ? 201 : 200, { monitor });
        }
        if (method === 'DELETE' && handle !== undefined) return monitors.delete(handle) ? answer(200, { deleted: true }) : answer(404, { error: 'monitor_not_found' });
        if (method === 'POST' && path === '/v1/maintenance') {
          if (typeof body?.['title'] !== 'string') return answer(400, { error: 'invalid_input', field: 'title', message: 'Give the maintenance a title.' });
          if (Date.parse(String(body['endsAt'])) <= Date.parse(String(body['startsAt'] ?? new Date().toISOString()))) {
            return answer(400, { error: 'invalid_input', field: 'endsAt', message: 'The end is after the start.' });
          }
          const later = body['startsAt'] !== undefined && Date.parse(String(body['startsAt'])) > Date.now();
          const window = { id: 41 + windows.length, phase: later ? 'scheduled' : 'in_progress', startsAt: body['startsAt'] ?? new Date().toISOString(), endsAt: body['endsAt'] };
          windows.push(window);

          return answer(201, window);
        }
        if (method === 'POST' && ending !== undefined) {
          const window = windows.find((entry) => String(entry['id']) === ending);
          if (window === undefined) return answer(404, { error: 'maintenance_not_found' });
          window['phase'] = 'completed';

          return answer(200, window);
        }
        answer(404, { error: 'not_found' });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));

  describe('maintenance', () => {
    it('opens a window for a duration and prints its id', async () => {
      const before = Date.now();
      expect(await cli(['maintenance', 'start', '--title', 'Database upgrade', '--for', '30m', '--body', 'Checkout pauses.', '--monitor', 'api', '--monitor', 'web', '--no-notify'])).toBe(0);

      expect(out).toEqual(['41']);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ method: 'POST', path: '/v1/maintenance', key: 'Bearer tsl_sk_cli' });
      const { endsAt, ...rest } = requests[0]!.body!;
      expect(rest).toEqual({ title: 'Database upgrade', body: 'Checkout pauses.', monitors: ['api', 'web'], notify: false });
      expect(Date.parse(String(endsAt)) - before).toBeGreaterThanOrEqual(30 * 60_000);
      expect(Date.parse(String(endsAt)) - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    });

    it('takes a start and an end, or a start and a duration, and prints the window with --json', async () => {
      expect(await cli(['maintenance', 'start', '--title', 'Move', '--starts', '2099-12-01T10:00:00Z', '--ends', '2099-12-01T10:30:00Z', '--json'])).toBe(0);
      expect(await cli(['maintenance', 'start', '--title', 'Move', '--starts', '2099-12-01T10:00:00Z', '--for', '2h'])).toBe(0);

      expect(requests.map((request) => request.body)).toEqual([
        { title: 'Move', startsAt: '2099-12-01T10:00:00Z', endsAt: '2099-12-01T10:30:00Z' },
        { title: 'Move', startsAt: '2099-12-01T10:00:00Z', endsAt: '2099-12-01T12:00:00.000Z' },
      ]);
      expect(JSON.parse(out[0]!)).toEqual({ type: 'maintenance', id: 41, phase: 'scheduled', startsAt: '2099-12-01T10:00:00Z', endsAt: '2099-12-01T10:30:00Z' });
      expect(out[1]).toBe('42');
    });

    it('ends a window by its id', async () => {
      await cli(['maintenance', 'start', '--title', 'Deploy', '--for', '15m']);
      out = [];

      expect(await cli(['maintenance', 'end', '41', '--json'])).toBe(0);
      expect(requests.at(-1)).toMatchObject({ method: 'POST', path: '/v1/maintenance/41/end' });
      expect(json()).toMatchObject([{ type: 'maintenance', id: 41, phase: 'completed' }]);

      expect(await cli(['maintenance', 'end', '99'])).toBe(1);
      expect(err.join('\n')).toContain('maintenance_not_found');
    });

    it('exits non-zero with the server\'s field and message when the window is refused', async () => {
      expect(await cli(['maintenance', 'start', '--title', 'Deploy', '--starts', '2099-12-01T10:00:00Z', '--ends', '2099-12-01T09:00:00Z', '--json'])).toBe(1);

      expect(json()).toMatchObject([{ type: 'error', exit: 1, message: 'endsAt: The end is after the start.' }]);
    });

    it('refuses a command line it cannot send, and a missing key', async () => {
      expect(await cli(['maintenance', 'start', '--for', '30m'])).toBe(2);
      expect(await cli(['maintenance', 'start', '--title', 'Deploy'])).toBe(2);
      expect(await cli(['maintenance', 'start', '--title', 'Deploy', '--for', '30m', '--ends', '2099-12-01T10:30:00Z'])).toBe(2);
      expect(await cli(['maintenance', 'start', '--title', 'Deploy', '--for', 'a while'])).toBe(2);
      expect(await cli(['maintenance', 'start', '--title', 'Deploy', '--for', '30m', '--starts', 'tomorrow'])).toBe(2);
      expect(await cli(['maintenance', 'end'])).toBe(2);
      expect(await cli(['maintenance', 'pause'])).toBe(2);
      expect(requests).toEqual([]);

      expect(await cli(['maintenance', 'start', '--title', 'Deploy', '--for', '30m'], { TASALIO_CLI_KEY: '' })).toBe(4);
      expect(requests).toEqual([]);
    });

    it('waits as long as a 429 says, then sends again', async () => {
      scripted.push({ status: 429, body: { error: 'cli_rate_limited' }, headers: { 'retry-after': '7' } });

      expect(await cli(['maintenance', 'start', '--title', 'Deploy', '--for', '30m'])).toBe(0);
      expect(slept).toEqual([7000]);
      expect(requests).toHaveLength(2);

      scripted.push(...Array.from({ length: 3 }, () => ({ status: 429, body: { error: 'cli_rate_limited' }, headers: { 'retry-after': '1' } })));
      expect(await cli(['maintenance', 'start', '--title', 'Deploy', '--for', '30m'])).toBe(6);
    });
  });

  describe('monitors', () => {
    const declared = {
      monitors: {
        api: { kind: 'http', name: 'API', target: 'https://api.example.com/health', intervalSeconds: 60 },
        'nightly-sync': { kind: 'heartbeat', schedule: '0 3 * * *', timezone: 'Europe/Paris', graceMinutes: 10 },
        web: { target: 'https://example.com' },
      },
    };

    beforeEach(() => {
      seed('api', { name: 'API', target: 'https://api.example.com/health', intervalSeconds: 300 });
      seed('old-job', { kind: 'heartbeat', schedule: '0 1 * * *' });
      seed('web', { target: 'https://example.com', keyword: 'Welcome' });
    });

    it('lists what the server holds', async () => {
      expect(await cli(['monitors', 'list'])).toBe(0);
      expect(out.map((line) => line.split(/\s+/)[0])).toEqual(['api', 'old-job', 'web']);
      expect(out[0]).toContain('https://api.example.com/health');
      expect(out[1]).toContain('0 1 * * *');

      out = [];
      expect(await cli(['monitors', 'list', '--json'])).toBe(0);
      expect(json()).toEqual([...monitors.values()].map((monitor) => ({ type: 'monitor', ...monitor })));
    });

    it('prints what apply would do and changes nothing without --yes', async () => {
      expect(await cli(['monitors', 'apply', await file(declared)])).toBe(0);

      expect(writes()).toEqual([]);
      expect(out).toEqual([
        'update       api  intervalSeconds: 300 -> 60',
        'create       nightly-sync',
        'unchanged    web',
        'not in file  old-job',
        '1 to create, 1 to update, 1 unchanged, 1 not in the file. Nothing was changed: --yes applies it.',
      ]);
    });

    it('creates and updates with --yes, sends the fields the file names, and leaves the rest alone', async () => {
      expect(await cli(['monitors', 'apply', await file(declared), '--yes'])).toBe(0);

      expect(writes().map(({ method, path, body }) => ({ method, path, body }))).toEqual([
        { method: 'PUT', path: '/v1/monitors/api', body: declared.monitors.api },
        { method: 'PUT', path: '/v1/monitors/nightly-sync', body: declared.monitors['nightly-sync'] },
      ]);
      expect(monitors.get('old-job')).toBeDefined();
      expect(out.at(-1)).toBe('1 created, 1 updated, 1 unchanged, 1 not in the file.');

      out = [];
      await cli(['monitors', 'apply', await file(declared), '--json']);
      expect(json().map((record) => record['action'])).toEqual(['unchanged', 'unchanged', 'unchanged', 'not_in_file', undefined]);
      expect(json().at(-1)).toEqual({ type: 'monitors.apply', created: 0, updated: 0, unchanged: 3, notInFile: 1, deleted: 0, applied: false });
    });

    it('keeps a field the file stops naming, and resets one the file sets to its default', async () => {
      expect(await cli(['monitors', 'apply', await file({ monitors: { web: { target: 'https://example.com' } } }), '--yes'])).toBe(0);
      expect(monitors.get('web')!['keyword']).toBe('Welcome');

      out = [];
      expect(await cli(['monitors', 'apply', await file({ monitors: { web: { target: 'https://example.com', keyword: '' } } }), '--yes'])).toBe(0);
      expect(out[0]).toBe('updated      web  keyword: "Welcome" -> ""');
      expect(monitors.get('web')!['keyword']).toBe('');
    });

    it('deletes what the file does not name only with --prune and --yes', async () => {
      expect(await cli(['monitors', 'apply', await file(declared), '--prune'])).toBe(0);
      expect(out).toContain('delete       old-job');
      expect(writes()).toEqual([]);

      expect(await cli(['monitors', 'apply', await file(declared), '--prune', '--yes'])).toBe(0);
      expect(writes().at(-1)).toMatchObject({ method: 'DELETE', path: '/v1/monitors/old-job' });
      expect([...monitors.keys()].sort()).toEqual(['api', 'nightly-sync', 'web']);
    });

    it('fills header values from the environment and never prints them', async () => {
      const withHeaders = { monitors: { api: { target: 'https://api.example.com/health', headers: [{ name: 'Authorization', value: 'Bearer ${PROBE_TOKEN}' }, { name: 'X-Probe', value: 'tasalio' }] } } };
      const path = await file(withHeaders);

      expect(await cli(['monitors', 'apply', path])).toBe(0);
      expect(out[0]).toBe('update       api  headers: (none) -> Authorization, X-Probe');

      expect(await cli(['monitors', 'apply', path, '--yes'])).toBe(2);
      expect(err.join('\n')).toContain('PROBE_TOKEN');
      expect(writes()).toEqual([]);

      expect(await cli(['monitors', 'apply', path, '--yes', '--json'], { PROBE_TOKEN: 's3cr3t-value' })).toBe(0);
      expect(secrets.get('api')).toEqual({ Authorization: 'Bearer s3cr3t-value', 'X-Probe': 'tasalio' });
      expect([...out, ...err].join('\n')).not.toMatch(/s3cr3t-value|Bearer/);

      out = [];
      expect(await cli(['monitors', 'apply', path])).toBe(0);
      expect(out[0]).toBe('unchanged    api  (header values are sent again with --yes)');
      const before = writes().length;
      expect(await cli(['monitors', 'apply', path, '--yes'], { PROBE_TOKEN: 'rotated' })).toBe(0);
      expect(writes()).toHaveLength(before + 1);
      expect(secrets.get('api')!['Authorization']).toBe('Bearer rotated');
    });

    it('shows the monitor, the field and the server\'s message when one is refused', async () => {
      const path = await file({ monitors: { api: { intervalSeconds: 5 }, web: { keyword: 'Hello' } } });

      expect(await cli(['monitors', 'apply', path, '--yes'])).toBe(1);
      expect(err.join('\n')).toContain('api: intervalSeconds: A check runs every 30 seconds to 24 hours.');
      expect(monitors.get('web')!['keyword']).toBe('Welcome');

      err = [];
      expect(await cli(['monitors', 'apply', await file({ monitors: { api: { interval: 60 } } }), '--yes'])).toBe(1);
      expect(err.join('\n')).toContain('api: unknown field `interval`');
    });

    it('waits out a 429 in the middle of an apply', async () => {
      const path = await file(declared);
      scripted.push({ status: 200, body: { monitors: [...monitors.values()] } }, { status: 429, body: { error: 'cli_rate_limited' }, headers: { 'retry-after': '12' } });

      expect(await cli(['monitors', 'apply', path, '--yes'])).toBe(0);
      expect(slept).toEqual([12_000]);
      expect(monitors.get('api')!['intervalSeconds']).toBe(60);
    });

    it('refuses a file it cannot read as monitors by handle', async () => {
      expect(await cli(['monitors', 'apply'])).toBe(2);
      expect(await cli(['monitors', 'apply', join(dir, 'missing.json')])).toBe(2);
      expect(await cli(['monitors', 'apply', await file('monitors:\n  api: {}')])).toBe(2);
      expect(await cli(['monitors', 'apply', await file({ monitors: ['api'] })])).toBe(2);
      expect(await cli(['monitors', 'apply', await file({ monitors: { api: 'https://example.com' } })])).toBe(2);
      expect(await cli(['monitors', 'remove', 'api'])).toBe(2);
      expect(requests).toEqual([]);
    });
  });
});
