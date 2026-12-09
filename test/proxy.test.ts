import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { reason, retriable, send } from '../src/http.js';

const cert = readFileSync(join(import.meta.dirname, 'tls/cert.pem'), 'utf8');
const key = readFileSync(join(import.meta.dirname, 'tls/key.pem'), 'utf8');

let ingest: Server;
let proxy: Server;
let tunnels: string[] = [];
const seen: Array<{ path: string; agent: string; key: string; body: string }> = [];
const sockets = new Set<Socket>();

const port = (server: Server): number => (server.address() as AddressInfo).port;

beforeAll(async () => {
  ingest = createHttpsServer({ cert, key }, (request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      seen.push({ path: request.url ?? '', agent: String(request.headers['user-agent']), key: String(request.headers.authorization), body });
      response.writeHead(202, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
  });
  proxy = createHttpServer();
  proxy.on('connect', (request, client: Socket) => {
    tunnels.push(String(request.url));
    const [host, target] = String(request.url).split(':');
    const upstream = connect(Number(target), host === 'localhost' ? '127.0.0.1' : host!, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(client).pipe(upstream);
    });
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', () => {});
    }
  });
  await new Promise<void>((done) => ingest.listen(0, '127.0.0.1', done));
  await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  for (const server of [ingest, proxy]) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

describe('HTTPS through HTTPS_PROXY', () => {
  it('opens a CONNECT tunnel, then speaks TLS to the host inside it', async () => {
    const defaults = getCACertificates('default');
    setDefaultCACertificates([...defaults, cert]);
    tunnels = [];
    try {
      const reply = await send({
        method: 'POST',
        url: `https://localhost:${port(ingest)}/v1/sourcemaps/check`,
        key: 'tsl_sk_x',
        body: '{"sha256":[]}',
        timeoutMs: 5_000,
        plugin: 'vite',
        env: { HTTPS_PROXY: `http://127.0.0.1:${port(proxy)}` },
      });

      expect(reply.status).toBe(202);
      expect(reply.text).toBe('{"ok":true}');
      expect(tunnels).toEqual([`localhost:${port(ingest)}`]);
      expect(seen.at(-1)).toMatchObject({ path: '/v1/sourcemaps/check', key: 'Bearer tsl_sk_x', body: '{"sha256":[]}' });
      expect(seen.at(-1)!.agent).toMatch(/^tasalio-cli\/\S+ \(node\/\S+\) vite$/);
    } finally {
      setDefaultCACertificates(defaults);
    }
  });

  it('names the certificate as the problem, and does not retry it', async () => {
    const error = await send({
      method: 'GET',
      url: `https://localhost:${port(ingest)}/v1/health`,
      timeoutMs: 5_000,
      env: { https_proxy: `127.0.0.1:${port(proxy)}` },
    }).catch((e: unknown) => e);

    expect(retriable(error, true)).toBe(false);
    expect(reason(error)).toMatch(/NODE_EXTRA_CA_CERTS/);
  });

  it('names the certificate on the direct path too', async () => {
    const error = await send({ method: 'GET', url: `https://localhost:${port(ingest)}/v1/health`, timeoutMs: 5_000, env: {} }).catch((e: unknown) => e);

    expect(retriable(error, true)).toBe(false);
    expect(reason(error)).toMatch(/NODE_EXTRA_CA_CERTS=.*NODE_USE_SYSTEM_CA=1/);
  });
});
