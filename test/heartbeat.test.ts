import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../src/cli.js';
import { cronRun } from '../src/heartbeat.js';
import { output } from '../src/out.js';
import { installAgents, invocation } from '../src/commands/install.js';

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
    const result = await cronRun('tok', ['node', '-e', 'console.log("synced 3 rows"); process.exit(3)'], { host });

    expect(result.exitCode).toBe(3);
    expect(pings.map((ping) => ping.path)).toEqual(['/v1/check-ins/tok/start', '/v1/check-ins/tok/3']);
    expect(pings[0]!.rid).toBe(result.runId);
    expect(pings[1]!.rid).toBe(result.runId);
    expect(pings[1]!.body).toContain('synced 3 rows');
  });

  it('keeps only the last 10 KB of output', async () => {
    await cronRun('tok', ['node', '-e', 'process.stdout.write("x".repeat(12000) + "END")'], { host });

    expect(pings[1]!.body.length).toBeLessThanOrEqual(10_000);
    expect(pings[1]!.body.endsWith('END')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('passes SIGTERM to the job, reports the run failed, and exits 128+15', async () => {
    const running = cronRun('tok', ['node', '-e', 'console.log("working"); setInterval(() => {}, 1000)'], { host });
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
    const result = await cronRun('tok', ['definitely-not-a-command-xyz'], { host });

    expect(result.exitCode).toBe(127);
    expect(pings[1]!.path).toBe('/v1/check-ins/tok/fail');
  });

  it('keeps the job running when the heartbeat host is down, and keeps its exit code', async () => {
    const warnings: string[] = [];
    const result = await cronRun('tok', ['node', '-e', 'process.exit(0)'], { host: 'http://127.0.0.1:1', warn: (l) => warnings.push(l) });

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

describe('agent install', () => {
  /** A stand-in agent on PATH that logs its arguments as JSON: a shell script, or on Windows the `.cmd` shim npm writes. */
  async function fakeAgent(bin: string, name: string, log: string): Promise<void> {
    const script = join(bin, `${name}.mjs`);
    await writeFile(script, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify(['${name}', ...process.argv.slice(2)]) + '\\n');\n`);
    if (process.platform === 'win32') {
      await writeFile(join(bin, `${name}.cmd`), `@ECHO off\r\n"${process.execPath}" "%~dp0${name}.mjs" %*\r\n`);
    } else {
      await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
      await chmod(join(bin, name), 0o755);
    }
  }

  it('runs each detected agent\'s own command and edits the config files of the rest', async () => {
    const home = await mkdtemp(join(tmpdir(), 'tasalio-home-'));
    const bin = await mkdtemp(join(tmpdir(), 'tasalio-bin-'));
    const log = join(bin, 'calls.log');
    for (const name of ['claude', 'code']) await fakeAgent(bin, name, log);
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
    expect((await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      ['claude', 'plugin', 'marketplace', 'add', 'tasalio/agent'],
      ['claude', 'plugin', 'install', 'tasalio@tasalio'],
      ['code', '--add-mcp', JSON.stringify({ name: 'tasalio', type: 'http', url })],
    ]);
    expect(JSON.parse(await readFile(join(home, '.cursor', 'mcp.json'), 'utf8'))).toEqual({
      mcpServers: { other: { url: 'https://x' }, tasalio: { url } },
    });
  });

  it('on Windows runs a .cmd shim through cmd.exe, quoted for it and for the shim, and an .exe as it is', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'tasalio-bin-'));
    await writeFile(join(bin, 'code.cmd'), '');
    await writeFile(join(bin, 'claude.exe'), '');

    expect(invocation(['code', '--add-mcp', '{"url":"https://x/mcp?a=1&b=2"}'], bin, 'win32')).toEqual([
      process.env['ComSpec'] ?? 'cmd.exe',
      ['/d', '/s', '/c', `"${join(bin, 'code.cmd')} ^^^"--add-mcp^^^" ^^^"{\\^^^"url\\^^^":\\^^^"https://x/mcp^^^?a=1^^^&b=2\\^^^"}^^^""`],
      { windowsVerbatimArguments: true },
    ]);
    expect(invocation(['claude', 'plugin', 'install', 'tasalio@tasalio'], bin, 'win32')).toEqual([join(bin, 'claude.exe'), ['plugin', 'install', 'tasalio@tasalio'], {}]);
    expect(invocation(['codex', 'plugin'], bin, 'win32')).toEqual(['codex', ['plugin'], {}]);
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
  it('asks for the DSN swap where Sentry is already installed', async () => {
    const { setupPrompt } = await import('../src/commands/install.js');
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-app-'));
    expect(await setupPrompt(dir)).toContain('Set up Tasalio');
    await writeFile(join(dir, 'composer.json'), '{"require":{"sentry/sentry-laravel":"^4"}}');
    expect(await setupPrompt(dir)).toContain('point its DSN at Tasalio');
  });
});
