import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { truthy } from './config.js';
import { reason, send } from './http.js';
import { DEFAULT_HOST } from './limits.js';
import { redact } from './redact.js';
import { invocation } from './spawn.js';

export type Signal = 'start' | 'ok' | 'fail' | number;

/** What creates the heartbeat when the handle is new, or updates it (api.md section 18.2). */
export interface MonitorConfig {
  readonly name?: string;
  readonly schedule?: string;
  readonly interval_seconds?: number;
  readonly timezone?: string;
  readonly grace?: number;
}

export interface CheckInOptions {
  readonly host?: string;
  /** The secret key a check-in by handle needs. Defaults to TASALIO_KEY. */
  readonly key?: string;
  readonly runId?: string;
  readonly output?: string;
  readonly durationMs?: number;
  /** Defaults to TASALIO_ENVIRONMENT, then production. */
  readonly environment?: string;
  readonly release?: string;
  readonly monitor?: MonitorConfig;
  /** Defaults to TASALIO_HEARTBEATS (`all` reads as unset), then off in development, dev, local, test and testing. */
  readonly heartbeats?: boolean;
  /** Ping `/v1/check-ins/<token>` whatever the value looks like, as `cron run` and `cron ping` do. */
  readonly token?: boolean;
  /** One deadline for the check-in, its retries included. */
  readonly timeoutMs?: number;
  /** The whole wait once the job is over: a start still on its way, the finish and its retries. 2000. */
  readonly shutdownTimeoutMs?: number;
  /** Ends the check-in and its retries when it aborts. */
  readonly signal?: AbortSignal;
  readonly warn?: (line: string) => void;
  readonly error?: (line: string) => void;
  readonly env?: Record<string, string | undefined>;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  /** Echo the job's stdout to our stderr, so stdout stays machine-readable. */
  readonly toStderr?: boolean;
}

const OUTPUT_BYTES = 10_000;
/** Output is cut to its limit plus this, redacted, then cut to its limit, so no secret is half cut (SPEC section 19.3). */
const SLACK_BYTES = 1024;
const TIMEOUT_MS = 10_000;
const SHUTDOWN_MS = 2000;
const KEPT_BYTES = OUTPUT_BYTES + SLACK_BYTES + 4;
const TOKEN = /^[\da-f]{32}$/;
const DEVELOPMENT = ['development', 'dev', 'local', 'test', 'testing'];

/** What was said once, and the heartbeats ingest answered 404 for, each by host and handle. */
const once = new Set<string>();

/** The last 10,000 UTF-8 bytes of a job's output, starting on a character. */
export function tail(output: string, limit = OUTPUT_BYTES): string {
  const bytes = Buffer.from(output);
  let at = Math.max(0, bytes.length - limit);
  while (at < bytes.length && (bytes[at]! & 0xc0) === 0x80) at += 1;

  return at === 0 ? output : bytes.subarray(at).toString();
}

/**
 * One check-in by the heartbeat's handle, or a ping when `handle` is a 32-hex token (api.md section 18.2). An exit
 * code is a status too: 0 is `ok`, 1 to 255 is `fail` with the code, anything else is `fail`. Never throws.
 */
export async function checkIn(handle: string, status: Signal = 'ok', options: CheckInOptions = {}): Promise<boolean> {
  try {
    return await deliver(handle, status, options);
  } catch (failure) {
    (options.warn ?? logged)(`heartbeat: the check-in was not sent: ${reason(failure)}`);

    return false;
  }
}

const logged = (line: string): void => console.warn(`[tasalio] ${line}`);

async function deliver(handle: string, status: Signal, options: CheckInOptions): Promise<boolean> {
  const env = options.env ?? process.env;
  const warn = options.warn ?? logged;
  const error = options.error ?? warn;
  const host = (options.host ?? env['TASALIO_HOST'] ?? DEFAULT_HOST).replace(/\/+$/, '');
  const environment = options.environment ?? (env['TASALIO_ENVIRONMENT'] || 'production');
  const key = options.key ?? env['TASALIO_KEY'] ?? '';
  const byToken = options.token === true || TOKEN.test(handle);
  const name = byToken ? 'heartbeat' : `heartbeat ${handle}`;
  const first = (cause: string): boolean => {
    const said = `${host} ${handle} ${cause}`;
    if (once.has(said)) return false;
    once.add(said);

    return true;
  };
  // `all` is for scheduler hooks to check in unnamed jobs too; a handle given here is named either way.
  const switched = env['TASALIO_HEARTBEATS']?.trim().toLowerCase().replace(/^all$/, '') ?? '';

  if (once.has(`${host} ${handle} gone`)) return false;
  if (!(options.heartbeats ?? (switched === '' ? !DEVELOPMENT.includes(environment) : truthy(switched)))) {
    if (first('off')) warn(`${name}: check-ins are off in ${environment}, so nothing is sent. TASALIO_HEARTBEATS=true sends them.`);

    return false;
  }
  if (!byToken && !key.startsWith('tsl_sk_')) {
    if (first('key')) warn(`${name}: a check-in by handle needs the secret key (tsl_sk_…, TASALIO_KEY), so nothing is sent.`);

    return false;
  }

  const code = typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 255 ? status : undefined;
  const state = status === 'start' ? 'start' : status === 'ok' || code === 0 ? 'ok' : 'fail';
  const output = tail(redact(tail(options.output ?? '', OUTPUT_BYTES + SLACK_BYTES)));
  const request = byToken
    ? {
        url: `${host}/v1/check-ins/${encodeURIComponent(handle)}${status === 'ok' ? '' : `/${code ?? state}`}${options.runId === undefined ? '' : `?rid=${encodeURIComponent(options.runId)}`}`,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: output,
      }
    : {
        url: `${host}/v1/check-ins`,
        key,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          handle,
          status: state,
          runId: options.runId,
          durationMs: options.durationMs === undefined ? undefined : Math.max(0, Math.round(options.durationMs)),
          exitCode: code === 0 ? undefined : code,
          output: output === '' ? undefined : output,
          environment,
          release: options.release === '' ? undefined : options.release,
          monitor: options.monitor,
        }),
      };

  // In order and in-line: three attempts, 1 s then 2 s apart, inside the one deadline.
  const over = (): boolean => options.signal?.aborted === true;
  const deadline = performance.now() + (options.timeoutMs ?? TIMEOUT_MS);
  for (let attempt = 1; ; attempt += 1) {
    let reply: { status: number; text: string };
    try {
      reply = await send({
        method: 'POST',
        ...request,
        timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
        env,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (failure) {
      reply = { status: 0, text: reason(failure) };
    }
    const said = answered(reply.text);

    if (reply.status >= 200 && reply.status < 300) {
      const refused = said['config_refused'];
      if (refused !== undefined && first('refused')) warn(`${name}: its monitor config was refused (${String(refused)}). The check-in counted.`);

      return true;
    }
    if (reply.status === 0 || reply.status === 408 || reply.status >= 500) {
      const wait = 1000 << (attempt - 1);
      if (attempt < 3 && performance.now() + wait < deadline && !over()) {
        await (options.sleep ?? pause)(wait, options.signal);
        if (!over()) continue;
      }
      warn(`${name}: ${state} was not sent after ${attempt} attempt(s): ${reply.status === 0 ? reply.text : `HTTP ${reply.status}`}`);
    } else if (reply.status === 404) {
      once.add(`${host} ${handle} gone`);
      error(`${name}: ${byToken ? 'no heartbeat has that token, so nothing more is sent for it.' : 'there is no such heartbeat, so nothing more is sent for it. Create it in Tasalio, or from here with --schedule or --interval.'}`);
    } else if (reply.status === 429) {
      warn(`${name}: ${state} was refused: more than 60 check-ins a minute.`);
    } else {
      const why = [said['error'], said['message']].filter((part) => typeof part === 'string' && part !== '').join(': ');
      error(`${name}: ${state} was refused (HTTP ${reply.status}${why === '' ? '' : ` ${why}`}).${reply.status === 403 ? ' A check-in by handle needs the secret key, TASALIO_KEY, not the CLI key.' : ''}`);
    }

    return false;
  }
}

const pause = (ms: number, signal?: AbortSignal): Promise<unknown> => sleep(ms, undefined, signal === undefined ? {} : { signal }).catch(() => {});

function answered(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);

    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Sends `start` without waiting for it, so the job never waits on the network. `finish` sends after it, and once the
 * job is over the two share one budget, `shutdownTimeoutMs`, so no check-in holds the exit for longer.
 */
function begin(handle: string, options: CheckInOptions): { runId: string; finish(status: Signal, output?: string): Promise<boolean> } {
  const runId = options.runId ?? randomUUID();
  const { monitor: _onStartOnly, ...rest } = options;
  const over = new AbortController();
  const began = performance.now();
  const started = checkIn(handle, 'start', { ...options, runId, signal: over.signal });

  return {
    runId,
    finish: async (status, output) => {
      const durationMs = performance.now() - began;
      const budget = options.shutdownTimeoutMs ?? SHUTDOWN_MS;
      const timer = setTimeout(() => over.abort(new Error(`no answer within ${budget} ms of the job ending`)), budget);
      try {
        await started;

        return await checkIn(handle, status, { ...rest, runId, durationMs, signal: over.signal, ...(output === undefined ? {} : { output }) });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Runs `fn` as one run of the heartbeat: `start`, then `ok`, or `fail` with what it threw, which is thrown on. */
export async function withHeartbeat<T>(handle: string, fn: () => T | Promise<T>, options: CheckInOptions = {}): Promise<T> {
  const run = begin(handle, options);
  let value: T;
  try {
    value = await fn();
  } catch (error) {
    await run.finish('fail', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    throw error;
  }
  await run.finish('ok');

  return value;
}

export interface CronRun {
  readonly exitCode: number;
  readonly runId: string;
}

/** Runs a command as one run of the heartbeat. The exit code is the command's, whatever came of the check-ins. */
export async function cronRun(handle: string, command: readonly string[], options: CheckInOptions = {}): Promise<CronRun> {
  const { runId, finish } = begin(handle, options);

  let kept = Buffer.alloc(0);
  const keep = (chunk: Buffer): void => {
    kept = Buffer.concat([kept, chunk]);
    // Four bytes more than is read, so a character this cut splits never reaches the output.
    if (kept.length > KEPT_BYTES) kept = kept.subarray(kept.length - KEPT_BYTES);
  };

  const file = command[0]!;
  const [found, args, verbatim] = invocation(command);
  const outcome = await new Promise<{ code: number | null; signal?: NodeJS.Signals | null; error?: Error }>((resolve) => {
    const child = spawn(found, args, { stdio: ['inherit', 'pipe', 'pipe'], ...verbatim });
    // A CI cancel or `docker stop` reaches the job too, and the run is still reported.
    const forward = (signal: NodeJS.Signals): void => void child.kill(signal);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, forward);
    child.on('close', () => {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, forward);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      (options.toStderr === true ? process.stderr : process.stdout).write(chunk);
      keep(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk);
      keep(chunk);
    });
    child.on('error', (error) => resolve({ code: null, error }));
    child.on('close', (code, signal) => resolve({ code, signal }));
  });

  if (outcome.error !== undefined) {
    await finish('fail', `could not start ${file}: ${outcome.error.message}`);

    return { exitCode: 127, runId };
  }

  const output = kept.toString('utf8');
  if (outcome.code === null) {
    await finish('fail', `${output}\n${file} was killed by ${outcome.signal ?? 'a signal'}`);

    return { exitCode: 128 + (constants.signals[outcome.signal as NodeJS.Signals] ?? 0), runId };
  }
  await finish(outcome.code, output);

  return { exitCode: outcome.code, runId };
}
