import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { session } from '../src/bundler/core.js';
import { run } from '../src/cli.js';

/**
 * Every way ingest can misbehave, through the path a build takes: the plugin's session. The build
 * must finish, quickly, with its maps kept, whatever the server does.
 */
type Fault = (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void;

const FAULTS: Record<string, Fault> = {
  '500': (_q, r) => r.writeHead(500).end('{"error":"boom"}'),
  '429': (_q, r) => r.writeHead(429, { 'retry-after': '1' }).end('{}'),
  '413': (_q, r) => r.writeHead(413).end('{"error":"payload_too_large"}'),
  'slow (10 s)': (_q, r) => void setTimeout(() => r.writeHead(201).end('{}'), 10_000),
  'reset': (q) => q.socket.destroy(),
  'garbage': (_q, r) => r.writeHead(502, { 'content-type': 'text/html' }).end('<html>\u0000ÿ bad gateway'),
};

async function serve(fault: Fault | null): Promise<{ host: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      if ((request.url ?? '').endsWith('/check') || fault === null) return response.writeHead(200).end('{"stored":[]}');
      fault(request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    host: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

async function build(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tasalio-faults-'));
  await writeFile(join(dir, 'app.js'), 'x();\n//# sourceMappingURL=app.js.map\n');
  await writeFile(join(dir, 'app.js.map'), '{"version":3,"sources":["a.ts"],"mappings":"AAAA"}');

  return dir;
}

afterEach(() => vi.restoreAllMocks());

describe('a plugin build against a misbehaving ingest', () => {
  for (const [name, fault] of [...Object.entries(FAULTS), ['down', null] as const]) {
    it(`finishes, keeps the maps and warns once when ingest is ${name}`, async () => {
      const warnings: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation((line: string) => void warnings.push(line));
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const dir = await build();
      const server = name === 'down' ? { host: 'http://127.0.0.1:9', close: async () => {} } : await serve(fault);
      const began = Date.now();

      try {
        const plugin = session({ key: 'tsl_sk_cli', host: server.host, release: 'r1', timeoutMs: 1_000, maxRetries: 2 }, {});
        await plugin.upload(dir);
        await plugin.cleanup();
      } finally {
        await server.close();
      }

      expect(Date.now() - began).toBeLessThan(6_000);
      expect((await readdir(dir)).sort()).toEqual(['app.js', 'app.js.map']);
      // A 413 for a single map is that map skipped by name; everything else is one failure warning.
      expect(warnings.filter((w) => w.includes(name === '413' ? 'too large for this server' : 'source-map upload failed'))).toHaveLength(1);
      expect(warnings.join('\n')).not.toContain('tsl_sk_cli');
    }, 15_000);
  }

  it('takes any 2xx as stored, as a proxy may answer 200', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = await build();
    const server = await serve((_q, r) => r.writeHead(200).end('ok'));
    try {
      const plugin = session({ key: 'k', host: server.host, release: 'r1' }, {});
      await plugin.upload(dir);
      await plugin.cleanup();
    } finally {
      await server.close();
    }

    expect(await readdir(dir)).toEqual(['app.js']);
  });
});

describe('the upload command against a misbehaving ingest', () => {
  it('exits by cause, or 0 under --soft, and never prints the key', async () => {
    const dir = await build();
    const server = await serve(FAULTS['reset']!);
    const lines: string[] = [];
    const argv = ['sourcemaps', 'upload', dir, '--key', 'tsl_sk_secret', '--release', 'r1', '--host', server.host, '--retries', '1', '--timeout', '1'];

    try {
      expect(await run(argv, (l) => lines.push(l), (l) => lines.push(l), {})).toBe(7);
      expect(await run([...argv, '--soft'], (l) => lines.push(l), (l) => lines.push(l), {})).toBe(0);
    } finally {
      await server.close();
    }

    expect(lines.join('\n')).not.toContain('tsl_sk_secret');
  });
});
