import { createServer, type Server } from 'node:http';
import { describe, expect, it } from 'vitest';

import { doctor } from '../src/commands/doctor.js';
import { userAgent } from '../src/http.js';

const agents: (string | undefined)[] = [];
const keys: (string | undefined)[] = [];

/**
 * `doctor` asks the server one question — would you take an upload from this key — by sending an
 * empty one. Only one answer means yes: the refusal for a missing release, which the server reaches
 * after it has accepted the key and its scope. Everything else is some other state and has to be
 * reported as that state; it used to be reported as ready.
 */
async function against(
  upload: { status: number; body: unknown } | 'hang',
  run: (host: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((request, response) => {
    request.resume();
    agents.push(request.headers['user-agent']);
    if ((request.url ?? '').endsWith('/v1/sourcemaps')) keys.push(request.headers.authorization);
    if ((request.url ?? '').endsWith('/v1/health')) {
      response.writeHead(200).end('ok');

      return;
    }
    if (upload === 'hang') return;

    response.writeHead(upload.status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(upload.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    await run(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const check = async (upload: Parameters<typeof against>[0], timeoutMs?: number): Promise<{ ok: boolean | null; text: string }> => {
  let found = { ok: null as boolean | null, text: '' };
  await against(upload, async (host) => {
    const checks = await doctor(host, 'tsl_sk_0123456789abcdef', timeoutMs === undefined ? {} : { timeoutMs });
    const key = checks.find((entry) => entry.name === 'upload key')!;
    found = { ok: key.ok, text: key.detail };
  });

  return found;
};

describe('doctor', () => {
  it('says the key may upload on the one answer that proves it', async () => {
    const { ok, text } = await check({ status: 400, body: { error: 'missing_release' } });

    expect(ok).toBe(true);
    expect(text).toContain('may upload source maps');
  });

  it('does not call the key good when the server fails, throttles or answers oddly', async () => {
    for (const status of [500, 502, 404]) {
      const { ok, text } = await check({ status, body: {} });
      expect(ok).toBeNull();
      expect(text).toContain(`HTTP ${status}`);
    }
    const throttled = await check({ status: 429, body: { error: 'rate_limited' } });
    expect(throttled.ok).toBeNull();
    expect(throttled.text).toContain('throttled');
  });

  it('names itself on every request', async () => {
    agents.length = 0;
    await check({ status: 400, body: { error: 'missing_release' } });

    expect(agents).toEqual([userAgent(), userAgent()]);
  });

  it('sends the key as a bearer token', async () => {
    keys.length = 0;
    await check({ status: 400, body: { error: 'missing_release' } });

    expect(keys).toEqual(['Bearer tsl_sk_0123456789abcdef']);
  });

  it('tells a revoked key from a key without the scope', async () => {
    expect(await check({ status: 401, body: {} })).toMatchObject({ ok: false, text: expect.stringContaining('unknown or revoked') });
    expect(await check({ status: 403, body: { error: 'cli_scope_required' } })).toMatchObject({ ok: false, text: expect.stringContaining('lacks the "cli" scope') });
  });

  it('gives up on a key check the server never answers', async () => {
    const began = Date.now();
    const { ok, text } = await check('hang', 200);

    expect(ok).toBeNull();
    expect(text).toContain('did not answer within 0.2 s');
    expect(Date.now() - began).toBeLessThan(3_000);
  });

  it('reports a sign-in that is missing, and one that works', async () => {
    await against({ status: 400, body: { error: 'missing_release' } }, async (host) => {
      expect((await doctor(host, '', { mcp: null })).find((c) => c.name === 'signed in')?.ok).toBe(false);
      expect((await doctor(host, '', { mcp: async () => '3 tools' })).find((c) => c.name === 'mcp')).toEqual({ name: 'mcp', ok: true, detail: '3 tools' });
    });
  });
});
