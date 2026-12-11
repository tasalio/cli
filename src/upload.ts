import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { deriveDebugId, existingDebugId, injectIntoMap, mapDebugId } from './debug-id.js';
import { isEmptyMap, type Artifact } from './discover.js';
import { backoffMs, reason, RETRIABLE_STATUS, retriable, send as request, timeoutFor } from './http.js';
import {
  CONSERVATIVE_BATCH_BYTES,
  DEFAULT_HOST,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_HASHES,
  MAX_READ_BYTES,
  MAX_REQUEST_BYTES,
  MAX_SYMBOL_FILE_BYTES,
  MAX_SYMBOL_FILES,
  RECOMMENDED_BATCH_BYTES,
  REQUIRED_SCOPE,
} from './limits.js';
import { multipart, overheadFor, type Part } from './multipart.js';
import { toUrl } from './url.js';

export interface UploadOptions {
  readonly host: string;
  readonly key: string;
  readonly release: string;
  readonly dist?: string;
  readonly urlPrefix: string;
  /** Symbol files of a compiled build instead of source maps (api.md section 10.2). */
  readonly kind?: 'symbols';
  timeoutMs?: number;
  concurrency?: number;
  maxRetries?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
  headers?: Readonly<Record<string, string>>;
  plugin?: string;
  rewriteSources?: boolean;
  root?: string;
  env?: Record<string, string | undefined>;
  debug?: (line: string) => void;
}

export interface Limits {
  readonly maxFileBytes: number;
  readonly maxPartBytes: number;
  readonly maxRequestBytes: number;
  readonly maxFilesPerRequest: number;
  readonly recommendedBatchBytes: number;
  readonly concurrency: number;
  readonly compression: readonly string[];
  readonly maxSymbolFileBytes: number;
  readonly maxSymbolFilesPerRequest: number;
}

export interface UploadEntry {
  readonly name: string;
  readonly url: string;
  readonly debugId: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly injected: boolean;
}

export interface UploadResult {
  readonly stored: number;
  readonly duplicates: number;
  readonly evicted: number;
  readonly artifacts: ReadonlyArray<{ file_url?: string; debug_id?: string; size?: number; stored?: boolean }>;
}

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

export async function index(
  artifact: Artifact,
  urlPrefix: string,
  options: Pick<UploadOptions, 'rewriteSources' | 'root'> = {},
): Promise<{ entry: UploadEntry; oversized: boolean; empty: boolean } | null> {
  if (artifact.map === null) return null;

  // Sized before it is read, so a map too large to hold in a string is skipped, not fatal.
  const size = (await stat(artifact.map)).size;
  if (size > MAX_READ_BYTES) {
    const entry = { name: basename(artifact.map), url: toUrl(urlPrefix, artifact.relative), debugId: '', bytes: size, sha256: '', injected: false };

    return { entry, oversized: true, empty: false };
  }

  const { body, injected, raw } = await build(artifact, options);
  const bytes = Buffer.byteLength(body);

  return {
    entry: {
      name: basename(artifact.map),
      url: toUrl(urlPrefix, artifact.relative),
      debugId: debugIdOf(body),
      bytes,
      sha256: createHash('sha256').update(body).digest('hex'),
      injected,
    },
    oversized: false,
    // A map with no mappings and no sources answers no question; Vite emits one per HTML entry.
    empty: isEmptyMap(raw),
  };
}

export async function materialise(
  artifact: Artifact,
  options: Pick<UploadOptions, 'rewriteSources' | 'root'> = {},
): Promise<string> {
  return (await build(artifact, options)).body;
}

async function build(
  artifact: Artifact,
  options: Pick<UploadOptions, 'rewriteSources' | 'root'>,
): Promise<{ body: string; injected: boolean; raw: string }> {
  if (artifact.map === null) throw new Error(`${artifact.relative} has no source map`);

  const [code, rawMap] = await Promise.all([
    readFile(artifact.file, 'utf8'),
    readFile(artifact.map, 'utf8'),
  ]);

  // Prefer the id already injected into the chunk: that is the one the SDK will report, and
  // deriving a fresh one here would produce a map nothing ever asks for. The map's own id is the
  // next best thing — a bundler that stamps ids natively writes it there and nowhere else.
  const injected = existingDebugId(code);
  const debugId = injected ?? mapDebugId(rawMap) ?? deriveDebugId(code);
  const prepared = options.rewriteSources === false ? rawMap : rewrite(rawMap, options.root);

  return { body: injectIntoMap(prepared, debugId), injected: injected !== null, raw: rawMap };
}

const SCHEME = /^(?:webpack|rollup|vite|ng|rspack|turbopack|file):\/{0,3}/i;

export function rewrite(mapJson: string, root?: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(mapJson);
  } catch {
    return mapJson;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return mapJson;

  const map = parsed as Record<string, unknown>;
  const sources = map['sources'];
  if (!Array.isArray(sources)) return mapJson;

  return JSON.stringify({
    ...map,
    sources: sources.map((source: unknown) => {
      if (typeof source !== 'string') return source;

      // `webpack://<namespace>/./x`, Next's `_N_E/x` and Turbopack's `[project]/x` all mean `x`.
      let value = source;
      if (/^file:\/\//i.test(value)) {
        try {
          value = fileURLToPath(value);
        } catch {
          // A POSIX path read on Windows has no drive; `file://host/x` is no local path and is left to the scheme strip.
          try {
            value = fileURLToPath(value, { windows: false });
          } catch {}
        }
      }
      value = value.replace(SCHEME, '').replace(/^(?:_N_E\/|\[project\]\/)/, '').replace(/^[^/]+\/\.\//, '');
      if (root !== undefined && root !== '' && isAbsolute(value)) {
        const inside = relative(root, value);
        // Only when it is genuinely inside the root: `../../../home/other` is not a tidier path,
        // it is the same path spelled less clearly.
        if (!inside.startsWith('..') && !isAbsolute(inside)) value = inside;
      }

      return value.split(sep).join('/').replace(/^\.\//, '');
    }),
  });
}

function debugIdOf(body: string): string {
  const parsed: unknown = JSON.parse(body);

  return typeof parsed === 'object' && parsed !== null
    ? String((parsed as Record<string, unknown>)['debugId'] ?? '')
    : '';
}

export interface Preflight {
  readonly stored: Set<string>;
  readonly limits: Limits | null;
  /** 0 when the server could not be reached; `code` then holds why. */
  readonly status: number;
  readonly code: string;
}

export async function preflight(options: UploadOptions, hashes: readonly string[]): Promise<Preflight> {
  const stored = new Set<string>();
  let limits: Limits | null = null;
  for (let at = 0; at === 0 || at < hashes.length; at += MAX_HASHES) {
    const answer = await check(options, hashes.slice(at, at + MAX_HASHES));
    if (answer.status < 200 || answer.status >= 300) return answer;
    for (const hash of answer.stored) stored.add(hash);
    limits ??= answer.limits;
  }

  return { stored, limits, status: 200, code: '' };
}

async function check(options: UploadOptions, hashes: readonly string[]): Promise<Preflight> {
  try {
    const reply = await request({
      method: 'POST',
      url: `${options.host}/v1/sourcemaps/check`,
      key: options.key,
      headers: { 'Content-Type': 'application/json', ...options.headers },
      body: JSON.stringify({ sha256: hashes }),
      timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.plugin === undefined ? {} : { plugin: options.plugin }),
      ...(options.env === undefined ? {} : { env: options.env }),
    });

    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(reply.text) as Record<string, unknown>;
    } catch {
      // Not JSON: a proxy answered.
    }
    if (reply.status < 200 || reply.status >= 300) {
      return { stored: new Set(), limits: null, status: reply.status, code: String(payload['error'] ?? '') };
    }
    const stored = payload['stored'];

    return {
      stored: Array.isArray(stored) ? new Set(stored.filter((v): v is string => typeof v === 'string')) : new Set(),
      limits: readLimits(payload['limits']),
      status: reply.status,
      code: '',
    };
  } catch (error) {
    return { stored: new Set(), limits: null, status: 0, code: reason(error) };
  }
}

function readLimits(value: unknown): Limits | null {
  if (typeof value !== 'object' || value === null) return null;

  const raw = value as Record<string, unknown>;
  const number = (name: string, fallback: number): number => {
    const found = raw[name];

    return typeof found === 'number' && Number.isFinite(found) && found > 0 ? found : fallback;
  };

  const maxFileBytes = number('maxFileBytes', MAX_FILE_BYTES);

  return {
    maxFileBytes,
    // `maxPartBytes` is the ini-aware one: the same deployment can advertise a 20 MiB protocol
    // ceiling and a 2 MiB `upload_max_filesize`, and only one of those is true of the socket.
    maxPartBytes: number('maxPartBytes', maxFileBytes),
    maxRequestBytes: number('maxRequestBytes', MAX_REQUEST_BYTES),
    maxFilesPerRequest: number('maxFilesPerRequest', MAX_FILES),
    // The server calls it `maxBatchBytes`; the older draft of the protocol called it
    // `recommendedBatchBytes`, and both spellings are read so the deploy order of the two halves
    // is not load-bearing.
    recommendedBatchBytes: number('maxBatchBytes', number('recommendedBatchBytes', RECOMMENDED_BATCH_BYTES)),
    concurrency: number('concurrency', DEFAULT_CONCURRENCY),
    compression: Array.isArray(raw['compression'])
      ? raw['compression'].filter((entry): entry is string => typeof entry === 'string')
      : [],
    maxSymbolFileBytes: number('maxSymbolFileBytes', MAX_SYMBOL_FILE_BYTES),
    maxSymbolFilesPerRequest: number('maxSymbolFilesPerRequest', MAX_SYMBOL_FILES),
  };
}

export const DEFAULT_CONCURRENCY = 4;

export async function send(
  options: UploadOptions,
  batch: ReadonlyArray<{ entry: UploadEntry; body: string | Buffer }>,
  limits: Limits | null = null,
): Promise<UploadResult> {
  const symbols = options.kind === 'symbols';
  // Every deployment that takes symbol files inflates gzip, and a part over 20 MiB as sent is refused.
  const compress = symbols || limits?.compression.includes('gzip') === true;

  const parts: Part[] = [
    { name: 'release', value: options.release },
    ...(options.dist === undefined || options.dist === '' ? [] : [{ name: 'dist', value: options.dist }]),
    ...(symbols ? [{ name: 'kind', value: 'symbols' }] : []),
  ];

  for (const { entry, body } of batch) {
    parts.push({
      name: 'files[]',
      value: compress ? gzipSync(body, { level: 6 }) : body,
      filename: entry.name,
      contentType: symbols ? 'application/octet-stream' : 'application/json',
    });
    parts.push({ name: 'urls[]', value: entry.url });
    // A symbol file's id is the build id the server reads from it.
    if (!symbols) parts.push({ name: 'debug_ids[]', value: entry.debugId });
  }

  const { body, contentType } = multipart(parts);
  const attempts = Math.max(1, options.maxRetries ?? MAX_ATTEMPTS);
  const isDefaultHost = options.host === DEFAULT_HOST;

  // Bounded and retried. A deploy step that hangs on a half-open socket, or fails its whole run
  // on one 502 from a proxy in front of ingest, is worse than a build without symbolication;
  // the response table says these are transient, so they get the protocol's retry, with backoff.
  for (let attempt = 0; ; attempt += 1) {
    let reply: Awaited<ReturnType<typeof request>>;
    try {
      reply = await request({
        method: 'POST',
        url: `${options.host}/v1/sourcemaps`,
        key: options.key,
        headers: { 'Content-Type': contentType, ...options.headers },
        body,
        timeoutMs: timeoutFor(body.length, options.timeoutMs ?? REQUEST_TIMEOUT_MS),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.plugin === undefined ? {} : { plugin: options.plugin }),
        ...(options.env === undefined ? {} : { env: options.env }),
      });
    } catch (error) {
      // Given up on, not failed: the deadline passed or another batch settled the outcome, and
      // the reason on the signal is the thing to report. Retrying would be arguing with it.
      if (options.signal?.aborted === true) throw options.signal.reason;

      if (attempt < attempts - 1 && retriable(error, isDefaultHost)) {
        const wait = backoffMs(attempt);
        options.debug?.(`retry ${attempt + 2} of ${attempts} in ${seconds(wait)}: ${reason(error)}`);
        await sleep(wait, options.signal);
        continue;
      }
      throw new UploadError(
        `Could not reach ${options.host}${attempt > 0 ? ` after ${attempt + 1} attempts` : ''}: ${reason(error)}`,
        0,
        'network',
        'Check the host and that the machine running this can reach it.',
      );
    }

    let payload: Record<string, unknown> = {};
    let json = false;
    try {
      payload = JSON.parse(reply.text) as Record<string, unknown>;
      json = typeof payload === 'object' && payload !== null;
    } catch {
      // A non-JSON body means something in front of the app answered — a proxy, a WAF, a 502 page.
    }

    if (reply.status >= 200 && reply.status < 300) {
      const stored = payload['stored'];
      const duplicates = payload['duplicates'] ?? 0;
      if (!json || typeof stored !== 'number' || typeof duplicates !== 'number') {
        throw new UploadError(
          `${options.host} answered ${reply.status} with something that is not ingest's reply, so the upload cannot be confirmed.`,
          reply.status,
          'unexpected_reply',
          reply.text.slice(0, 200) || 'Check the host, and any proxy in front of it.',
        );
      }
      if (stored + duplicates < batch.length) {
        throw new UploadError(
          `The server took ${stored + duplicates} of the ${batch.length} files sent in one request.`,
          reply.status,
          'files_dropped',
          'This server keeps fewer files per request than it advertised. Lower --concurrency, or report it.',
        );
      }

      return {
        stored,
        duplicates,
        evicted: Number(payload['evicted'] ?? 0),
        artifacts: Array.isArray(payload['artifacts']) ? payload['artifacts'] : [],
      };
    }

    if (RETRIABLE_STATUS.has(reply.status) && attempt < attempts - 1) {
      const wait = backoffMs(attempt, reply.header('retry-after'), reply.status);
      options.debug?.(`retry ${attempt + 2} of ${attempts} in ${seconds(wait)}: HTTP ${reply.status}`);
      await sleep(wait, options.signal);
      continue;
    }

    throw describe(reply.status, payload, reply.text, symbols ? 'symbol file' : 'map');
  }
}

const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 30_000;

export const DEFAULT_DEADLINE_MS = 300_000;

export function deadlineError(deadlineMs: number): UploadError {
  return new UploadError(
    `The upload did not finish within ${seconds(deadlineMs)} and was abandoned.`,
    0,
    'deadline',
    'Maps that had already gone up are stored. Raise --deadline (or $TASALIO_UPLOAD_DEADLINE, or the deadlineMs option) if the build is simply large.',
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(signal.reason);

    const abandon = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abandon);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abandon, { once: true });
  });
}

function describe(status: number, payload: Record<string, unknown>, raw: string, what: string): UploadError {
  const code = String(payload['error'] ?? payload['message'] ?? '') || `http_${status}`;

  switch (code) {
    case 'cli_scope_required':
      return new UploadError(
        'That key cannot upload source maps.',
        status,
        code,
        `Source-map upload needs a CLI key (scope "${REQUIRED_SCOPE}"); public and secret keys cannot. Create one in project settings, or run tasalio login.`,
      );

    case 'missing_api_key':
    case 'invalid_api_key':
      return new UploadError(
        'The key was rejected.',
        status,
        code,
        'Check --key, or the TASALIO_CLI_KEY environment variable.',
      );

    case 'missing_release':
      return new UploadError(
        'A release is required.',
        status,
        code,
        'Pass --release with the same value your SDK reports.',
      );

    case 'invalid_release':
    case 'invalid_dist':
      return new UploadError(
        `The ${code === 'invalid_release' ? 'release' : 'dist'} name was rejected.`,
        status,
        code,
        'It must be at most 64 bytes and contain no slashes, control characters, or leading or trailing whitespace.',
      );

    case 'missing_url_or_debug_id':
      return new UploadError(
        'A file had neither a URL nor a debug id, so the whole upload was rejected.',
        status,
        code,
        'This is a bug in the CLI — please report it with the command you ran.',
      );

    case 'file_too_large':
      return new UploadError(
        `A ${what} is over the ${mb(Number(payload['max_bytes'] ?? MAX_FILE_BYTES))} per-file limit.`,
        status,
        code,
        what === 'map' ? 'Split the bundle, or exclude that chunk with --ignore.' : undefined,
      );

    case 'invalid_symbol_file':
      return new UploadError(
        'A file is not a symbol file, so none of that request was stored.',
        status,
        code,
        'A symbol file is an ELF with a build id and DWARF debug info, as flutter build --split-debug-info and dart compile exe --save-debugging-info write.',
      );

    case 'payload_too_large':
      return new UploadError(
        `The request was too large${payload['max_bytes'] === undefined ? '' : ` (the server accepts ${mb(Number(payload['max_bytes']))})`}.`,
        status,
        code,
        'Lower --concurrency, or raise the body limit of the proxy in front of ingest.',
      );

    default:
      return new UploadError(
        `Ingest rejected the upload (HTTP ${status}).`,
        status,
        code,
        raw.slice(0, 200) || undefined,
      );
  }
}

export function batch<T extends { readonly entry: UploadEntry }>(
  items: readonly T[],
  limits: Limits | null = null,
  maxFiles = limits?.maxFilesPerRequest ?? MAX_FILES,
): T[][] {
  // Without a word from the server this stays deliberately small — see CONSERVATIVE_BATCH_BYTES.
  const budget =
    limits === null
      ? CONSERVATIVE_BATCH_BYTES
      : Math.max(1, Math.min(limits.recommendedBatchBytes, Math.floor(limits.maxRequestBytes * 0.9)));
  const framing = overheadFor({ name: 'files[]', value: '', filename: 'x'.repeat(64), contentType: 'application/json' });

  const batches: T[][] = [];
  let current: T[] = [];
  let size = 0;

  for (const item of items) {
    const cost = item.entry.bytes + framing;
    if (current.length > 0 && (size + cost > budget || current.length >= maxFiles)) {
      batches.push(current);
      current = [];
      size = 0;
    }

    current.push(item);
    size += cost;
  }

  if (current.length > 0) batches.push(current);

  return batches;
}

export async function pooled<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
  controller: AbortController = new AbortController(),
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  const { signal } = controller;
  let next = 0;
  let failure: { error: unknown } | null = null;

  const runner = async (): Promise<void> => {
    while (!signal.aborted) {
      const i = next;
      next += 1;
      if (i >= items.length) return;

      try {
        results[i] = await work(items[i]!, i);
      } catch (error) {
        failure ??= { error };
        controller.abort(error);

        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, runner));

  const failed = failure as { error: unknown } | null;
  if (failed !== null) throw failed.error;
  if (signal.aborted) throw signal.reason;

  return results;
}

export function mb(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

export function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))} s`;
}
