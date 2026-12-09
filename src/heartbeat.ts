import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { randomUUID } from 'node:crypto';

import { reason, send } from './http.js';
import { DEFAULT_HOST } from './limits.js';
import { invocation } from './spawn.js';

export type Signal = 'start' | 'ok' | 'fail' | number;

export interface CheckInOptions {
  readonly host?: string;
  readonly runId?: string;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly warn?: (line: string) => void;
  readonly env?: Record<string, string | undefined>;
  /** Echo the job's stdout to our stderr, so stdout stays machine-readable. */
  readonly toStderr?: boolean;
}

const TAIL_BYTES = 10_000;

export async function checkIn(token: string, signal: Signal, options: CheckInOptions = {}): Promise<boolean> {
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((line: string) => console.warn(`[tasalio] ${line}`));
  const host = (options.host ?? env['TASALIO_HOST'] ?? DEFAULT_HOST).replace(/\/+$/, '');
  const path = signal === 'ok' ? '' : `/${signal}`;
  const query = options.runId === undefined ? '' : `?rid=${encodeURIComponent(options.runId)}`;

  try {
    const reply = await send({
      method: 'POST',
      url: `${host}/v1/check-ins/${encodeURIComponent(token)}${path}${query}`,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: options.body ?? '',
      timeoutMs: options.timeoutMs ?? 10_000,
      env,
    });
    if (reply.status >= 200 && reply.status < 300) return true;
    warn(`heartbeat ${signal} got HTTP ${reply.status}${reply.status === 404 ? ': no monitor has that token' : ''}`);
  } catch (error) {
    warn(`heartbeat ${signal} failed: ${reason(error)}`);
  }

  return false;
}

export async function withHeartbeat<T>(token: string, fn: () => T | Promise<T>, options: CheckInOptions = {}): Promise<T> {
  const runId = options.runId ?? randomUUID();
  await checkIn(token, 'start', { ...options, runId });
  let value: T;
  try {
    value = await fn();
  } catch (error) {
    await checkIn(token, 'fail', { ...options, runId, body: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  await checkIn(token, 'ok', { ...options, runId });

  return value;
}

export interface CronRun {
  readonly exitCode: number;
  readonly runId: string;
}

export async function cronRun(token: string, command: readonly string[], options: CheckInOptions = {}): Promise<CronRun> {
  const runId = options.runId ?? randomUUID();
  await checkIn(token, 'start', { ...options, runId });

  let tail = Buffer.alloc(0);
  const keep = (chunk: Buffer): void => {
    tail = Buffer.concat([tail, chunk]);
    if (tail.length > TAIL_BYTES) tail = tail.subarray(tail.length - TAIL_BYTES);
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
    await checkIn(token, 'fail', { ...options, runId, body: `could not start ${file}: ${outcome.error.message}` });

    return { exitCode: 127, runId };
  }

  const body = tail.toString('utf8');
  if (outcome.code === null) {
    const signal = outcome.signal ?? 'a signal';
    await checkIn(token, 'fail', { ...options, runId, body: `${body}\n${file} was killed by ${signal}` });

    return { exitCode: 128 + (constants.signals[outcome.signal as NodeJS.Signals] ?? 0), runId };
  }
  await checkIn(token, Math.min(outcome.code, 255), { ...options, runId, body });

  return { exitCode: outcome.code, runId };
}
