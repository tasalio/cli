import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

import { VERSION } from './version.js';

export interface RequestOptions {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly url: string;
  readonly key?: string;
  readonly body?: Buffer | string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly plugin?: string;
  readonly env?: Record<string, string | undefined>;
}

export interface Reply {
  readonly status: number;
  readonly text: string;
  header(name: string): string | null;
}

export function userAgent(plugin?: string): string {
  const base = `tasalio-cli/${VERSION} (node/${process.versions.node})`;

  return plugin === undefined || plugin === '' ? base : `${base} ${plugin}`;
}

export async function send(options: RequestOptions): Promise<Reply> {
  const headers: Record<string, string> = {
    'User-Agent': userAgent(options.plugin),
    ...(options.key === undefined || options.key === '' ? {} : { Authorization: `Bearer ${options.key}` }),
    ...options.headers,
  };

  const bound = within(options.timeoutMs, options.signal);

  try {
    const proxy = proxyFor(options.url, options.env ?? process.env);
    if (proxy !== null) return await throughProxy(proxy, options, headers, bound.signal);

    const response = await fetch(options.url, {
      method: options.method,
      headers,
      ...(options.body === undefined ? {} : { body: options.body }),
      redirect: 'manual',
      signal: bound.signal,
    });

    const text = await response.text();

    return { status: response.status, text, header: (name) => response.headers.get(name) };
  } finally {
    bound.clear();
  }
}

function within(timeoutMs: number, outer?: AbortSignal): { signal: AbortSignal; clear(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  const forward = (): void => controller.abort(outer?.reason);

  if (outer?.aborted === true) forward();
  else outer?.addEventListener('abort', forward, { once: true });

  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', forward);
    },
  };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted'));
}

export function proxyFor(url: string, env: Record<string, string | undefined> = process.env): URL | null {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }

  if (bypassed(target.hostname, env['no_proxy'] ?? env['NO_PROXY'] ?? '')) return null;

  const names = target.protocol === 'https:' ? (['https_proxy', 'HTTPS_PROXY'] as const) : (['http_proxy', 'HTTP_PROXY'] as const);
  const value = env[names[0]] ?? env[names[1]] ?? '';
  if (value.trim() === '') return null;

  try {
    return new URL(value.includes('://') ? value : `http://${value}`);
  } catch {
    return null;
  }
}

function bypassed(hostname: string, list: string): boolean {
  if (list.trim() === '*') return true;

  const host = hostname.toLowerCase();

  return list
    .split(',')
    .map((entry) => entry.trim().replace(/^\./, '').toLowerCase())
    .filter((entry) => entry !== '')
    .some((entry) => host === entry || host.endsWith(`.${entry}`));
}

async function throughProxy(
  proxy: URL,
  options: RequestOptions,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Reply> {
  const target = new URL(options.url);
  const secure = target.protocol === 'https:';
  const socket = secure ? await tunnel(proxy, target, options.timeoutMs, signal) : null;

  return new Promise<Reply>((resolve, reject) => {
    const perform = secure ? httpsRequest : httpRequest;
    const request = perform(
      secure
        ? {
            method: options.method,
            host: target.hostname,
            port: target.port === '' ? 443 : Number(target.port),
            path: `${target.pathname}${target.search}`,
            headers,
            // TLS inside the tunnel. A `createConnection` bypasses the agent, and the agent is
            // what speaks TLS, so without this the request goes down the tunnel as plain HTTP.
            createConnection: () => tlsConnect({ socket: socket!, servername: target.hostname }),
          }
        : {
            method: options.method,
            host: proxy.hostname,
            port: proxy.port === '' ? 80 : Number(proxy.port),
            // Absolute URI: the proxy needs to know where this is going, since there is no tunnel.
            path: options.url,
            headers: { ...headers, Host: target.host, ...proxyAuth(proxy) },
          },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            header: (name) => {
              const value = response.headers[name.toLowerCase()];

              return typeof value === 'string' ? value : null;
            },
          }),
        );
      },
    );

    // The deadline is for the whole exchange. The `timeout` option of `http.request` is not: it
    // measures the gap between two bytes, so a proxy that answers one byte at a time never trips
    // it, and an upload could sit here for as long as the proxy cared to keep the socket warm.
    const abandon = (): void => {
      // Rejected here rather than from the `error` event: once the response has started, the
      // error Node reports for a destroyed socket is its own "aborted", not the reason.
      reject(abortReason(signal));
      request.destroy();
    };
    if (signal.aborted) abandon();
    else signal.addEventListener('abort', abandon, { once: true });

    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

function proxyAuth(proxy: URL): Record<string, string> {
  if (proxy.username === '') return {};

  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;

  return { 'Proxy-Authorization': `Basic ${Buffer.from(credentials).toString('base64')}` };
}

async function tunnel(proxy: URL, target: URL, timeoutMs: number, signal: AbortSignal): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const port = proxy.port === '' ? (proxy.protocol === 'https:' ? 443 : 80) : Number(proxy.port);
    const host = `${target.hostname}:${target.port === '' ? 443 : target.port}`;
    const auth = proxyAuth(proxy)['Proxy-Authorization'];

    const client = connect({ host: proxy.hostname, port }, () => {
      client.write(
        `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n` +
          (auth === undefined ? '' : `Proxy-Authorization: ${auth}\r\n`) +
          '\r\n',
      );
    });

    client.setTimeout(timeoutMs, () => {
      client.destroy();
      reject(new Error(`the proxy at ${proxy.host} did not answer within ${timeoutMs} ms`));
    });
    client.once('error', reject);
    signal.addEventListener(
      'abort',
      () => {
        client.destroy();
        reject(abortReason(signal));
      },
      { once: true },
    );
    client.once('data', (chunk: Buffer) => {
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(chunk.toString('latin1'))?.[1] ?? 0);
      if (status === 200) {
        client.setTimeout(0);
        resolve(client);

        return;
      }
      client.destroy();
      reject(
        new Error(`the proxy at ${proxy.host} refused a tunnel to ${target.host} (HTTP ${status === 0 ? 'unknown' : status})`),
      );
    });
  });
}

export const RETRIABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 507, 524]);

const RETRIABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function codeOf(error: unknown): string {
  return (error as { cause?: { code?: string } })?.cause?.code ?? (error as { code?: string })?.code ?? '';
}

const CERTIFICATE = /CERT|SELF_SIGNED|UNABLE_TO_(?:GET|VERIFY)|ERR_TLS_CERT/;

export function retriable(error: unknown, isDefaultHost: boolean): boolean {
  const code = codeOf(error);

  if (CERTIFICATE.test(code)) return false;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return isDefaultHost;
  if (RETRIABLE_CODES.has(code)) return true;

  return error instanceof Error && /terminated|fetch failed|timed out|socket hang up/i.test(error.message);
}

export function reason(error: unknown): string {
  const text = describe(error);

  return CERTIFICATE.test(codeOf(error))
    ? `${text}. The certificate is not trusted: add your CA with NODE_EXTRA_CA_CERTS=/path/to/ca.pem, or use the system store with NODE_USE_SYSTEM_CA=1`
    : text;
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);

  const cause: unknown = error.cause;
  if (!(cause instanceof Error)) return error.message;

  const inner = cause instanceof AggregateError && cause.errors[0] instanceof Error ? cause.errors[0] : cause;
  const code = (cause as { code?: unknown }).code;
  const detail = inner.message !== '' ? inner.message : typeof code === 'string' ? code : error.message;

  return typeof code === 'string' && !detail.includes(code) ? `${detail} (${code})` : detail;
}

/** SPEC §15: `Retry-After` (seconds or an HTTP date) is the floor, and a 408 or 503 without one waits 10 s. */
export function backoffMs(attempt: number, retryAfter?: string | null, status = 0): number {
  const local = Math.min(10_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 250);
  const floor = retryAfterMs(retryAfter ?? '') ?? (status === 408 || status === 503 ? 10_000 : 0);

  return Math.min(60_000, Math.max(floor, local));
}

function retryAfterMs(value: string): number | null {
  const seconds = Number(value);
  const ms = value.trim() === '' ? NaN : Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();

  return ms > 0 ? ms : null;
}

export function timeoutFor(bytes: number, base: number): number {
  return base + Math.ceil(bytes / 131_072) * 1000;
}
