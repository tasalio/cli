import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';

import type { Pending } from './oauth.js';
import { dirname, join } from 'node:path';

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
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));

    return parsed !== null && typeof parsed === 'object' ? (parsed as File) : {};
  } catch {
    return {};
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
