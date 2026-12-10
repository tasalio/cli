import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../src/cli.js';
import { cronRun, tail } from '../src/heartbeat.js';
import { output } from '../src/out.js';
import { installAgents } from '../src/commands/install.js';
import { calls, fakeCommand } from './fake-command.js';

describe('cron run', () => {
  let server: Server;
  let host: string;
  let pings: { path: string; rid: string; body: string }[];

  beforeEach(async () => {
    pings = [];
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        const url = new URL(request.url ?? '/', 'http://x');
        pings.push({ path: url.pathname, rid: url.searchParams.get('rid') ?? '', body });
        response.writeHead(200).end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('sends start, then the exit code with the output tail, under one run id', async () => {
    const result = await cronRun('tok', ['node', '-e', 'console.log("synced 3 rows"); process.exit(3)'], { host, token: true });

    expect(result.exitCode).toBe(3);
    expect(pings.map((ping) => ping.path)).toEqual(['/v1/check-ins/tok/start', '/v1/check-ins/tok/3']);
    expect(pings[0]!.rid).toBe(result.runId);
    expect(pings[1]!.rid).toBe(result.runId);
    expect(pings[1]!.body).toContain('synced 3 rows');
  });

  it('keeps only the last 10 KB of output', async () => {
    await cronRun('tok', ['node', '-e', 'process.stdout.write("x".repeat(12000) + "END")'], { host, token: true });

    expect(pings[1]!.body.length).toBeLessThanOrEqual(10_000);
    expect(pings[1]!.body.endsWith('END')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('passes SIGTERM to the job, reports the run failed, and exits 128+15', async () => {
    const running = cronRun('tok', ['node', '-e', 'console.log("working"); setInterval(() => {}, 1000)'], { host, token: true });
    while (pings.length === 0) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300));
    process.emit('SIGTERM', 'SIGTERM');
    const result = await running;

    expect(result.exitCode).toBe(143);
    expect(pings[1]!.path).toBe('/v1/check-ins/tok/fail');
    expect(pings[1]!.body).toContain('killed by SIGTERM');
    expect(process.listenerCount('SIGTERM')).toBe(0);
  });

  it('reports a command that cannot start as a failed run, exit 127', async () => {
    const result = await cronRun('tok', ['definitely-not-a-command-xyz'], { host, token: true });

    expect(result.exitCode).toBe(127);
    expect(pings[1]!.path).toBe('/v1/check-ins/tok/fail');
  });

  it('starts a script by its path, with every argument whole', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'tasalio-bin-'));
    await fakeCommand(bin, 'job', join(bin, 'calls.log'));

    expect((await cronRun('tok', [join(bin, 'job'), 'nightly', 'a b', 'x&y="z"'], { host, token: true })).exitCode).toBe(0);
    expect(await calls(join(bin, 'calls.log'))).toEqual([['job', 'nightly', 'a b', 'x&y="z"']]);
  });

  it('keeps the job running when the heartbeat host is down, and keeps its exit code', async () => {
    const warnings: string[] = [];
    const result = await cronRun('tok', ['node', '-e', 'process.exit(0)'], { host: 'http://127.0.0.1:1', token: true, warn: (l) => warnings.push(l), sleep: async () => {} });

    expect(result.exitCode).toBe(0);
    expect(warnings.length).toBe(2);
  });

  it('is the exit code of the CLI, and cron ping sends one signal', async () => {
    expect(await run(['cron', 'run', 'tok', '--host', host, '--', 'node', '-e', 'process.exit(4)'], () => {}, () => {}, {})).toBe(4);
    expect(await run(['cron', 'ping', 'tok', 'ok', '--host', host, '--rid', 'r1'], () => {}, () => {}, {})).toBe(0);
    expect(pings.at(-1)).toMatchObject({ path: '/v1/check-ins/tok', rid: 'r1' });
    expect(await run(['cron', 'ping', 'tok', 'maybe', '--host', host], () => {}, () => {}, {})).toBe(2);
  });
});

describe('heartbeat', () => {
  const KEY = 'tsl_sk_test';
  const TOKEN = '0123456789abcdef0123456789abcdef';
  let server: Server;
  let host: string;
  let requests: { path: string; authorization: string | undefined; body: string }[];
  let answer: (path: string, body: string, response: ServerResponse) => void;
  let warnings: string[];
  let lines: string[];

  const sent = (): Record<string, unknown>[] => requests.map((request) => JSON.parse(request.body) as Record<string, unknown>);
  const heartbeat = (args: string[], env: NodeJS.ProcessEnv = { TASALIO_KEY: KEY }): Promise<number> =>
    run(['heartbeat', ...args.slice(0, args.indexOf('--')), '--host', host, ...args.slice(args.indexOf('--'))], (line) => lines.push(line), (line) => warnings.push(line), env);

  beforeEach(async () => {
    requests = [];
    warnings = [];
    lines = [];
    answer = (_path, _body, response) => void response.writeHead(200).end('{"ok":true}');
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        requests.push({ path: request.url ?? '', authorization: request.headers.authorization, body });
        answer(request.url ?? '', body, response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));

  it('checks in by handle with the secret key: start, then ok with the duration and the output', async () => {
    expect(await heartbeat(['nightly-sync', '--env', 'staging', '--release', '1.4.2', '--', 'node', '-e', 'console.log("synced 3 rows")'])).toBe(0);

    expect(requests.map((request) => [request.path, request.authorization])).toEqual([['/v1/check-ins', `Bearer ${KEY}`], ['/v1/check-ins', `Bearer ${KEY}`]]);
    const [start, finish] = sent();
    expect(start).toEqual({ handle: 'nightly-sync', status: 'start', runId: expect.stringMatching(/^[\da-f-]{36}$/), environment: 'staging', release: '1.4.2' });
    expect(finish).toEqual({ ...start, status: 'ok', durationMs: expect.any(Number), output: 'synced 3 rows\n' });
    expect(Number.isInteger(finish!['durationMs']) && (finish!['durationMs'] as number) >= 0).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('sends the monitor config on start only', async () => {
    await heartbeat(['nightly-sync', '--name', 'Nightly sync', '--schedule', '0 3 * * *', '--timezone', 'Europe/Paris', '--grace', '10', '--', 'node', '-e', '']);
    await heartbeat(['hourly-export', '--interval', '3600', '--', 'node', '-e', '']);

    expect(sent().map((body) => body['monitor'])).toEqual([
      { name: 'Nightly sync', schedule: '0 3 * * *', timezone: 'Europe/Paris', grace: 10 },
      undefined,
      { interval_seconds: 3600 },
      undefined,
    ]);
  });

  it('reports a failing job with its exit code, which is the exit code of the CLI', async () => {
    expect(await heartbeat(['nightly-sync', '--', 'node', '-e', 'console.error("disk full"); process.exit(3)'])).toBe(3);

    expect(sent()[1]).toMatchObject({ status: 'fail', exitCode: 3, output: 'disk full\n' });
  });

  it.skipIf(process.platform === 'win32')('reports a job a signal killed as failed with no exit code, and exits as the shell would', async () => {
    expect(await heartbeat(['nightly-sync', '--', 'node', '-e', 'process.kill(process.pid, "SIGKILL")'])).toBe(137);

    expect(sent()[1]).toMatchObject({ status: 'fail', output: expect.stringContaining('killed by SIGKILL') });
    expect(sent()[1]).not.toHaveProperty('exitCode');
  });

  it('cuts the output to its last 10,000 UTF-8 bytes, on a character', async () => {
    await heartbeat(['nightly-sync', '--', 'node', '-e', 'process.stdout.write("é".repeat(6000) + "x")']);

    expect(sent()[1]!['output']).toBe('é'.repeat(4999) + 'x');
    expect(tail('a'.repeat(5000) + 'b'.repeat(6000))).toBe('a'.repeat(4000) + 'b'.repeat(6000));
    expect(tail('😀'.repeat(2501))).toBe('😀'.repeat(2500));
    expect(tail('short')).toBe('short');
  });

  it('never makes the job wait for the start check-in', async () => {
    const marker = join(await mkdtemp(join(tmpdir(), 'tasalio-job-')), 'ran');
    answer = (_path, body, response) => {
      if (!body.includes('"start"')) return void response.writeHead(200).end('{"ok":true}');
      const waiting = setInterval(() => {
        if (!existsSync(marker)) return;
        clearInterval(waiting);
        response.writeHead(200).end('{"ok":true}');
      }, 10);
    };

    expect(await heartbeat(['nightly-sync', '--', 'node', '-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`])).toBe(0);
    expect(sent().map((body) => body['status'])).toEqual(['start', 'ok']);
    expect(warnings).toEqual([]);
  });

  it('sends nothing more for the run after a 404, and keeps the exit code', async () => {
    answer = (_path, _body, response) => void response.writeHead(404).end('{"error":"monitor_not_found"}');

    expect(await heartbeat(['nightly-sync', '--', 'node', '-e', 'process.exit(5)'])).toBe(5);
    expect(requests).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('nightly-sync');
  });

  it('warns once when the monitor config was refused, and the check-ins count', async () => {
    answer = (_path, _body, response) => void response.writeHead(200).end('{"ok":true,"config_refused":"schedule is not a cron expression"}');

    expect(await heartbeat(['nightly-sync', '--schedule', 'every night', '--', 'node', '-e', ''])).toBe(0);
    expect(requests).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('schedule is not a cron expression');
  });

  it('says what the server refused, and keeps the exit code', async () => {
    answer = (_path, _body, response) => void response.writeHead(400).end('{"error":"invalid_monitor","message":"grace must be 1 to 40320"}');

    expect(await heartbeat(['nightly-sync', '--interval', '3600', '--grace', '0', '--', 'node', '-e', 'process.exit(2)'])).toBe(2);
    expect(warnings[0]).toContain('grace must be 1 to 40320');
  });

  it('holds the exit 2 s at most when ingest never answers, the start check-in included', async () => {
    answer = () => {};
    const began = performance.now();

    expect(await heartbeat(['nightly-sync', '--', 'node', '-e', 'process.exit(6)'])).toBe(6);
    expect(performance.now() - began).toBeGreaterThan(1900);
    expect(performance.now() - began).toBeLessThan(3500);
    expect(warnings).toHaveLength(2);
  });

  it('gives up on a retry the exit budget has no room for', async () => {
    answer = (_path, _body, response) => void response.writeHead(503).end('{}');
    const began = performance.now();
    const result = await cronRun('nightly-sync', ['node', '-e', ''], { host, key: KEY, env: {}, shutdownTimeoutMs: 300, warn: (line) => warnings.push(line) });

    expect(result.exitCode).toBe(0);
    expect(performance.now() - began).toBeLessThan(1500);
    expect(warnings).toHaveLength(2);
  });

  it('filters secrets out of the output before it is cut, on either route', async () => {
    const secret = 'xyz_sk_4eC39HqLyjWDarjtT1zdp7dc';
    const job = ['--', 'node', '-e', `process.stdout.write(${JSON.stringify(`${secret} `)} + "x".repeat(9987))`];

    await heartbeat(['nightly-sync', ...job]);
    const output = sent()[1]!['output'];
    await heartbeat([TOKEN, ...job]);

    expect(output).toBe(`[Filtered] ${'x'.repeat(9987)}`);
    expect(requests[3]!.body).toBe(output);
  });

  it('runs the job and keeps its exit code without the secret key, and sends nothing', async () => {
    expect(await heartbeat(['nightly-sync', '--', 'node', '-e', 'process.exit(4)'], {})).toBe(4);
    expect(await heartbeat(['nightly-sync', '--', 'node', '-e', 'process.exit(4)'], { TASALIO_KEY: 'tsl_pk_public' })).toBe(4);

    expect(requests).toEqual([]);
    expect(warnings.every((line) => line.includes('secret key'))).toBe(true);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('sends nothing from a development environment unless TASALIO_HEARTBEATS says so', async () => {
    expect(await heartbeat(['nightly-sync', '--', 'node', '-e', 'process.exit(1)'], { TASALIO_KEY: KEY, TASALIO_ENVIRONMENT: 'development' })).toBe(1);
    expect(requests).toEqual([]);

    await heartbeat(['nightly-sync', '--', 'node', '-e', ''], { TASALIO_KEY: KEY, TASALIO_ENVIRONMENT: 'development', TASALIO_HEARTBEATS: 'true' });
    expect(sent().map((body) => body['environment'])).toEqual(['development', 'development']);
  });

  it('reads TASALIO_HEARTBEATS=all as on for the handle it names, and still off in development', async () => {
    expect(await heartbeat(['nightly-sync', '--', 'node', '-e', ''], { TASALIO_KEY: KEY, TASALIO_HEARTBEATS: 'all' })).toBe(0);
    expect(sent().map((body) => body['status'])).toEqual(['start', 'ok']);

    await heartbeat(['nightly-sync', '--', 'node', '-e', ''], { TASALIO_KEY: KEY, TASALIO_ENVIRONMENT: 'development', TASALIO_HEARTBEATS: 'ALL' });
    expect(sent()).toHaveLength(2);
  });

  it('pings a 32-hex token on its own route, with no key', async () => {
    expect(await heartbeat([TOKEN, '--', 'node', '-e', 'console.log("done"); process.exit(3)'])).toBe(3);

    expect(requests.map((request) => request.path.replace(/\?rid=.*/, ''))).toEqual([`/v1/check-ins/${TOKEN}/start`, `/v1/check-ins/${TOKEN}/3`]);
    expect(requests.map((request) => request.authorization)).toEqual([undefined, undefined]);
    expect(requests[1]!.body).toBe('done\n');
  });

  it('prints the run as JSON with --json, the job\'s output on stderr', async () => {
    expect(await heartbeat(['nightly-sync', '--json', '--', 'node', '-e', 'process.exit(0)'])).toBe(0);

    expect(lines.map((line) => JSON.parse(line))).toEqual([{ type: 'heartbeat', runId: sent()[0]!['runId'], exitCode: 0 }]);
  });

  it('refuses a command line it cannot send, before the job runs', async () => {
    const marker = join(await mkdtemp(join(tmpdir(), 'tasalio-job-')), 'ran');
    const job = ['--', 'node', '-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`];

    expect(await heartbeat(['nightly-sync', '--schedule', '0 3 * * *', '--interval', '3600', ...job])).toBe(2);
    expect(await heartbeat(['nightly-sync', '--interval', 'hourly', ...job])).toBe(2);
    expect(await heartbeat(['nightly-sync', '--grace', '1.5', ...job])).toBe(2);
    expect(await run(['heartbeat', 'nightly-sync', '--host', host], () => {}, () => {}, {})).toBe(2);
    expect(await run(['heartbeat', '--host', host, '--', 'node', '-e', ''], () => {}, () => {}, {})).toBe(2);
    expect(existsSync(marker)).toBe(false);
    expect(requests).toEqual([]);
  });
});

describe('agent install', () => {
  it('runs each detected agent\'s own command and edits the config files of the rest', async () => {
    const home = await mkdtemp(join(tmpdir(), 'tasalio-home-'));
    const bin = await mkdtemp(join(tmpdir(), 'tasalio-bin-'));
    const log = join(bin, 'calls.log');
    for (const name of ['claude', 'code']) await fakeCommand(bin, name, log);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(home, '.cursor'));
    await writeFile(join(home, '.cursor', 'mcp.json'), '{"mcpServers":{"other":{"url":"https://x"}}}');

    const lines: string[] = [];
    const url = 'https://mcp.tasalio.com/mcp?team=a&plan=b';
    const code = await installAgents([], {
      url,
      dryRun: false,
      out: output(true, (line) => lines.push(line), () => {}),
      env: { ...process.env, HOME: home, PATH: bin },
    });

    expect(lines.map((line) => JSON.parse(line))).toMatchObject([{ id: 'claude-code', error: null }, { id: 'cursor', error: null }, { id: 'vscode', error: null }]);
    expect(code).toBe(0);
    expect(await calls(log)).toEqual([
      ['claude', 'plugin', 'marketplace', 'add', 'tasalio/agent'],
      ['claude', 'plugin', 'install', 'tasalio@tasalio'],
      ['code', '--add-mcp', JSON.stringify({ name: 'tasalio', type: 'http', url })],
    ]);
    expect(JSON.parse(await readFile(join(home, '.cursor', 'mcp.json'), 'utf8'))).toEqual({
      mcpServers: { other: { url: 'https://x' }, tasalio: { url } },
    });
  });

  it('changes nothing with --dry-run', async () => {
    const home = await mkdtemp(join(tmpdir(), 'tasalio-home-'));
    const lines: string[] = [];

    await installAgents(['windsurf'], { url: 'u', dryRun: true, out: output(false, (l) => lines.push(l), () => {}), env: { HOME: home, PATH: '' } });

    expect(lines[0]).toContain('would add tasalio to');
    await expect(readFile(join(home, '.codeium', 'windsurf', 'mcp_config.json'))).rejects.toThrow();
  });
});

describe('setup prompt', () => {
  it('asks for the DSN swap where a compatible SDK is already installed', async () => {
    const { setupPrompt } = await import('../src/commands/install.js');
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-app-'));
    expect(await setupPrompt(dir)).toContain('Set up Tasalio');
    await writeFile(join(dir, 'composer.json'), '{"require":{"sentry/sentry-laravel":"^4"}}');
    expect(await setupPrompt(dir)).toContain('point its DSN at Tasalio');
  });
});
