import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { CliError } from '../errors.js';
import type { Pending } from './oauth.js';

export interface Session {
  readonly clientId: string;
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: number;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string | null;
  readonly scope: string;
}

export interface Remembered {
  readonly clientId?: string;
  readonly session?: Session;
  readonly pending?: Pending;
  readonly cliKey?: string;
}

type File = Record<string, Remembered>;

export function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== '' ? env.XDG_CONFIG_HOME : join(homedir(), '.config');

  return env.TASALIO_CREDENTIALS && env.TASALIO_CREDENTIALS !== ''
    ? env.TASALIO_CREDENTIALS
    : join(base, 'tasalio', 'credentials.json');
}

async function readAll(path: string): Promise<File> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new CliError(`Could not read ${path}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(`${path} is not valid JSON, so it was left as it is.`, 'failed', 'Fix or delete it, then run tasalio login.');
  }

  return parsed !== null && typeof parsed === 'object' ? (parsed as File) : {};
}

const STALE_LOCK_MS = 60_000;

/** Runs `work` while no other process holds the credentials lock. */
export async function locked<T>(work: () => Promise<T>, path = credentialsPath()): Promise<T> {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Left behind by a process that died holding it.
      const age = Date.now() - ((await stat(lock).catch(() => null))?.mtimeMs ?? Date.now());
      if (age > STALE_LOCK_MS) await rm(lock, { force: true });
      else await sleep(25);
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

export async function load(mcpUrl: string, path = credentialsPath()): Promise<Remembered> {
  return (await readAll(path))[mcpUrl] ?? {};
}

export async function save(mcpUrl: string, value: Remembered, path = credentialsPath()): Promise<void> {
  const all = await readAll(path);
  all[mcpUrl] = value;

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
  await chmod(path, 0o600);
}
