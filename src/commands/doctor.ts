import { reason, userAgent } from '../http.js';
import { REQUIRED_SCOPE } from '../limits.js';
import { seconds } from '../upload.js';
import { audit } from './inject.js';

export interface Check {
  readonly name: string;
  readonly ok: boolean | null;
  readonly detail: string;
}

export interface DoctorOptions {
  readonly dir?: string;
  readonly ignore?: readonly string[];
  readonly extensions?: readonly string[];
  readonly timeoutMs?: number;
  /** Probes the MCP connection; null when there is no sign-in to probe. */
  readonly mcp?: (() => Promise<string>) | null;
}

export async function doctor(host: string, key: string, options: DoctorOptions = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const timeoutMs = options.timeoutMs ?? 10_000;

  if (options.dir !== undefined) checks.push(...(await checkBuild(options.dir, options)));

  const health = await probe(`${host}/v1/health`, timeoutMs);
  checks.push({ name: 'host', ok: health.ok, detail: health.ok ? host : `${host}: ${health.detail}` });

  if (key === '') {
    checks.push({ name: 'upload key', ok: false, detail: 'none: set TASALIO_CLI_KEY, pass --key, or run tasalio login' });
  } else if (health.ok) {
    checks.push(await checkKey(host, key, timeoutMs));
  }

  if (options.mcp === null) {
    checks.push({ name: 'signed in', ok: false, detail: 'no: run tasalio login, or set TASALIO_TOKEN' });
  } else if (options.mcp !== undefined) {
    try {
      checks.push({ name: 'mcp', ok: true, detail: await options.mcp() });
    } catch (error) {
      checks.push({ name: 'mcp', ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }

  return checks;
}

async function checkKey(host: string, key: string, timeoutMs: number): Promise<Check> {
  const name = 'upload key';
  let response: Response;
  try {
    response = await fetch(`${host}/v1/sourcemaps`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'User-Agent': userAgent() },
      body: new FormData(),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { name, ok: null, detail: unreachable(error, timeoutMs) };
  }

  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const code = String(payload['error'] ?? '');
  const shown = `${key.slice(0, 11)}…${key.slice(-4)}`;

  if (response.status === 401 || code === 'invalid_api_key' || code === 'missing_api_key') {
    return { name, ok: false, detail: `${shown} is unknown or revoked` };
  }
  if (code === 'cli_scope_required') {
    return { name, ok: false, detail: `${shown} lacks the "${REQUIRED_SCOPE}" scope, so it cannot upload source maps` };
  }
  // The release is checked after the key and its scope, so being refused for it means both passed.
  if (code === 'missing_release') return { name, ok: true, detail: `${shown} may upload source maps` };
  if (response.status === 429) return { name, ok: null, detail: 'throttled before the key was read; try again in a minute' };

  return { name, ok: null, detail: `unexpected answer HTTP ${response.status}${code === '' ? '' : ` ${code}`}` };
}

async function checkBuild(dir: string, options: DoctorOptions): Promise<Check[]> {
  let found: Awaited<ReturnType<typeof audit>>;
  try {
    found = await audit(dir, options);
  } catch (error) {
    return [{ name: 'build', ok: false, detail: `cannot read ${dir}: ${error instanceof Error ? error.message : String(error)}` }];
  }

  const total = found.injected + found.notInjected;
  if (total === 0) {
    return [
      {
        name: 'build',
        ok: false,
        detail: found.withoutMaps > 0 ? `${found.withoutMaps} chunk(s) in ${dir} have no source map; build with source maps on` : `no JavaScript in ${dir}`,
      },
    ];
  }

  const checks: Check[] = [
    {
      name: 'debug ids',
      ok: found.notInjected === 0 ? true : null,
      detail: `${found.injected} of ${total} chunks${found.notInjected > 0 ? '; the rest match by release + url only (sourcemaps upload injects)' : ''}`,
    },
  ];
  const mismatched = found.entries.filter((entry) => entry.chunkId !== null && entry.mapId !== entry.chunkId);
  checks.push({
    name: 'maps match',
    ok: mismatched.length === 0,
    detail:
      mismatched.length === 0
        ? 'every map carries its chunk\'s id'
        : mismatched.map((entry) => `${entry.relative}: chunk ${entry.chunkId}, map ${entry.mapId ?? 'none'}`).join('; '),
  });
  if (found.unregistered > 0) {
    checks.push({ name: 'registered', ok: false, detail: `${found.unregistered} chunk(s) name a debug id but never register it at runtime` });
  }
  const twice = found.entries.filter((entry) => entry.snippets > 1).length;
  if (twice > 0) checks.push({ name: 'stamped twice', ok: false, detail: `${twice} chunk(s); clean the output directory and rebuild` });
  const bare = found.entries.filter((entry) => !entry.empty && !entry.hasSourcesContent).length;
  if (bare > 0) checks.push({ name: 'sourcesContent', ok: null, detail: `${bare} map(s) carry no source text` });

  return checks;
}

async function probe(url: string, timeoutMs: number): Promise<{ ok: boolean; detail: string }> {
  try {
    const response = await fetch(url, { headers: { 'User-Agent': userAgent() }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });

    return { ok: response.ok, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, detail: unreachable(error, timeoutMs) };
  }
}

function unreachable(error: unknown, timeoutMs: number): string {
  return error instanceof Error && error.name === 'TimeoutError' ? `did not answer within ${seconds(timeoutMs)}` : reason(error);
}
