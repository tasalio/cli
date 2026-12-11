import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_MCP_URL, McpClient, type Tool } from '../agent/mcp.js';
import { bounded, REQUEST_TIMEOUT_MS } from '../agent/net.js';
import {
  authorizeUrl,
  discover,
  exchange,
  listen,
  OAuthError,
  pkce,
  pollDevice,
  randomState,
  register,
  revoke,
  startDevice,
  type Endpoints,
  type Pending,
} from '../agent/oauth.js';
import { load, save, type Session } from '../agent/store.js';
import { CliError } from '../errors.js';
import type { Out } from '../out.js';
import { invocation } from '../spawn.js';

export interface Context {
  readonly out: Out;
  readonly flags: ReadonlyMap<string, string | boolean>;
  readonly env: NodeJS.ProcessEnv;
  readonly fetcher?: typeof fetch;
  readonly timeoutMs?: number;
  readonly open?: (url: string) => void;
  readonly credentials?: string;
  readonly interactive?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
}

export const AGENT_COMMANDS = new Set([
  'login', 'logout', 'whoami', 'auth', 'tools', 'call', 'guide', 'keys', 'status', 'changes', 'sql', 'agents-md',
]);

export const AGENTS_MD_BEGIN = '<!-- tasalio:begin -->';
export const AGENTS_MD_END = '<!-- tasalio:end -->';
const AGENTS_MD_URI = 'tasalio://guide/agents-md';
const EXPLAIN_TOOL = 'explain_sourcemaps';

export function mcpUrl(flags: ReadonlyMap<string, string | boolean>, env: NodeJS.ProcessEnv): string {
  const flag = flags.get('mcp');
  if (typeof flag === 'string' && flag !== '') return flag;

  return env.TASALIO_MCP_URL || DEFAULT_MCP_URL;
}

/** How each platform opens an address. On Windows not `cmd /c start`: cmd.exe cuts the address at its first `&`. */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'darwin' ? ['open', url] : platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url];
}

function openBrowser(url: string): void {
  try {
    const [file, args, verbatim] = invocation(browserCommand(url));
    spawn(file, args, { stdio: 'ignore', detached: true, ...verbatim }).on('error', () => {}).unref();
  } catch {
    // The URL is printed either way.
  }
}

export function toolArguments(pairs: readonly string[], json: string | undefined): Record<string, unknown> {
  let args: Record<string, unknown> = {};
  if (json !== undefined && json !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (error) {
      throw new CliError(
        `--args is not valid JSON (${error instanceof Error ? error.message : String(error)}). It takes one object, like --args '{"limit":10}'.`,
        'usage',
      );
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CliError('--args must be a JSON object.', 'usage');
    args = { ...(parsed as Record<string, unknown>) };
  }
  for (const pair of pairs) {
    const equals = pair.indexOf('=');
    if (equals <= 0) throw new CliError(`Arguments are key=value; got "${pair}".`, 'usage');
    const raw = pair.slice(equals + 1);
    try {
      args[pair.slice(0, equals)] = JSON.parse(raw);
    } catch {
      args[pair.slice(0, equals)] = raw;
    }
  }

  return args;
}

export function upsertBlock(existing: string, block: string): string {
  const start = existing.indexOf(AGENTS_MD_BEGIN);
  const end = existing.indexOf(AGENTS_MD_END);
  if (start !== -1 && end > start) {
    return existing.slice(0, start) + block.trim() + existing.slice(end + AGENTS_MD_END.length);
  }
  if (existing.trim() === '') return `${block.trim()}\n`;

  return `${existing.replace(/\s*$/, '')}\n\n${block.trim()}\n`;
}

function describe(tool: Tool): string {
  const kind = tool.annotations?.readOnlyHint === false ? 'write' : 'read';
  const summary = (tool.description ?? '').split(/(?<!\b[ei]\.[ge]\.)(?<=\.)\s+(?=[A-Z"`])/)[0] ?? '';

  return `${tool.name.padEnd(24)} ${kind.padEnd(6)} ${summary}`;
}

/** The `NAME=value` line `create_api_key` and `get_project_keys` print. */
export function keyLine(text: string, name?: string): { name: string; value: string } | null {
  const pattern = name === undefined ? /^(TASALIO_(?:CLI_)?KEY)=(\S+)$/m : new RegExp(`^(${name})=(\\S+)$`, 'm');
  const found = pattern.exec(text);

  return found === null ? null : { name: found[1]!, value: found[2]! };
}

export async function storedCliKey(ctx: Pick<Context, 'flags' | 'env' | 'credentials'>): Promise<string> {
  return (await load(mcpUrl(ctx.flags, ctx.env), ctx.credentials)).cliKey ?? '';
}

export async function client(ctx: Context): Promise<McpClient> {
  const fetcher = bounded(ctx.fetcher ?? fetch, ctx.timeoutMs ?? REQUEST_TIMEOUT_MS);

  return McpClient.signedIn(mcpUrl(ctx.flags, ctx.env), fetcher, ctx.credentials, ctx.env.TASALIO_TOKEN ?? '');
}

function text(ctx: Context, name: string): string | undefined {
  const value = ctx.flags.get(name);

  return typeof value === 'string' && value !== '' ? value : undefined;
}

function withProject(ctx: Context, args: Record<string, unknown>): Record<string, unknown> {
  const project = text(ctx, 'project');

  return project === undefined ? args : { project, ...args };
}

async function callTool(ctx: Context, name: string, args: Record<string, unknown>): Promise<number> {
  const result = await (await client(ctx)).call(name, args);
  ctx.out.emit({ type: 'tool', name, ok: !result.isError, text: result.text });
  if (result.isError) throw new CliError(result.text);
  ctx.out.say(result.text);

  return 0;
}

export async function runAgent(command: string, positional: readonly string[], ctx: Context): Promise<number> {
  const action = positional[1];

  if (command === 'login') return login(ctx);
  if (command === 'logout') return logout(ctx);
  if (command === 'auth') {
    if (action !== 'status') throw new CliError('Try: tasalio auth status', 'usage');

    return authStatus(ctx);
  }
  if (command === 'whoami') return callTool(ctx, 'list_projects', {});
  if (command === 'guide') return callTool(ctx, 'get_install_guide', {});
  if (command === 'status') return callTool(ctx, 'get_setup_status', withProject(ctx, {}));
  if (command === 'changes') {
    const last = text(ctx, 'last');

    return callTool(ctx, 'whats_changed', withProject(ctx, last === undefined ? {} : { last }));
  }
  if (command === 'sql') {
    if (action === undefined) throw new CliError('Give the query: tasalio sql "SELECT event_name, count() FROM events GROUP BY event_name"', 'usage');

    return callTool(ctx, 'run_sql', withProject(ctx, { query: action }));
  }
  if (command === 'call') {
    if (action === undefined) throw new CliError('Name the tool: tasalio call <tool> key=value … (tasalio tools lists them).', 'usage');

    return callTool(ctx, action, withProject(ctx, toolArguments(positional.slice(2), text(ctx, 'args'))));
  }
  if (command === 'keys') {
    if (action === 'create') return createKey(ctx, positional[2] ?? 'cli');
    if (action !== undefined) throw new CliError(`Unknown keys action "${action}". Try: tasalio keys, or tasalio keys create cli --to gh`, 'usage');

    return callTool(ctx, 'get_project_keys', withProject(ctx, {}));
  }

  const mcp = await client(ctx);

  if (command === 'tools') {
    const tools = await mcp.tools();
    for (const tool of tools) {
      ctx.out.emit({ type: 'tool', ...tool });
      ctx.out.say(describe(tool));
    }
    ctx.out.say('');
    ctx.out.say('Run one with: tasalio call <tool> key=value … (tasalio tools --json has every argument).');

    return 0;
  }

  const block = await mcp.resource(AGENTS_MD_URI);
  const target = ctx.flags.get('write');
  if (target === undefined) {
    ctx.out.emit({ type: 'agents-md', text: block });
    ctx.out.say(block);

    return 0;
  }
  const path = typeof target === 'string' ? target : 'AGENTS.md';
  const existing = await readFile(path, 'utf8').catch(() => '');
  await writeFile(path, upsertBlock(existing, block));
  ctx.out.emit({ type: 'agents-md', path, created: existing === '' });
  ctx.out.say(`${existing === '' ? 'Created' : 'Updated'} the Tasalio block in ${path}.`);

  return 0;
}

export async function explain(ctx: Context, issue: string): Promise<number> {
  const mcp = await client(ctx);
  const tools = await mcp.tools();
  const supported = tools.some((tool) => tool.name === EXPLAIN_TOOL);
  if (!supported) ctx.out.warn(`This server has no ${EXPLAIN_TOOL} tool yet; showing the issue's frames instead.`);

  return callTool(ctx, supported ? EXPLAIN_TOOL : 'get_issue', { issueId: issue });
}

async function login(ctx: Context): Promise<number> {
  const url = mcpUrl(ctx.flags, ctx.env);
  const fetcher = bounded(ctx.fetcher ?? fetch, ctx.timeoutMs ?? REQUEST_TIMEOUT_MS);
  const remembered = await load(url, ctx.credentials);
  const wait = ctx.flags.get('wait') === true;

  if (wait && remembered.pending !== undefined && remembered.pending.expiresAt > Date.now()) {
    return finishDevice(ctx, url, remembered.pending, fetcher);
  }

  const endpoints = await discover(url, fetcher);
  const clientId = remembered.clientId ?? (await register(endpoints, fetcher));
  await save(url, { ...remembered, clientId }, ctx.credentials);

  const device = wait || ctx.flags.get('device') === true || ctx.interactive !== true;
  if (!device) return loopback(ctx, url, endpoints, clientId, fetcher);

  let pending: Pending;
  try {
    pending = await startDevice(endpoints, clientId, url, fetcher);
  } catch (error) {
    if (!(error instanceof OAuthError) || !['invalid_client', 'unauthorized_client'].includes(error.code)) throw error;
    pending = await startDevice(endpoints, await register(endpoints, fetcher), url, fetcher);
  }
  await save(url, { ...(await load(url, ctx.credentials)), clientId: pending.clientId, pending }, ctx.credentials);

  ctx.out.emit({ type: 'login', state: 'pending', url: pending.verificationUri, code: pending.userCode, expiresAt: new Date(pending.expiresAt).toISOString() });
  ctx.out.warn(`Open ${pending.verificationUri} and enter the code ${pending.userCode}.`);
  ctx.out.warn('Pick the workspace, optionally one project, and read or read and write.');
  if (ctx.interactive === true && ctx.flags.get('no-browser') !== true) (ctx.open ?? openBrowser)(pending.verificationUri);

  if (!wait && ctx.interactive !== true) {
    ctx.out.warn('A person has to approve this. Then run: tasalio login --wait');

    return 3;
  }

  return finishDevice(ctx, url, pending, fetcher);
}

async function finishDevice(ctx: Context, url: string, pending: Pending, fetcher: typeof fetch): Promise<number> {
  const session = await pollDevice(pending, url, { fetcher, ...(ctx.sleep === undefined ? {} : { sleep: ctx.sleep }) });
  const { pending: _, ...rest } = await load(url, ctx.credentials);
  await save(url, { ...rest, clientId: pending.clientId, session: session! }, ctx.credentials);

  return signedIn(ctx, url, session!);
}

async function loopback(ctx: Context, url: string, endpoints: Endpoints, clientId: string, fetcher: typeof fetch): Promise<number> {
  const { verifier, challenge } = pkce();
  const state = randomState();
  const callback = await listen(state, endpoints.issuer);
  const link = authorizeUrl(endpoints, { clientId, redirectUri: callback.redirectUri, challenge, state, resource: url });

  ctx.out.warn('Opening Tasalio in your browser to sign in. If it does not open, visit:');
  ctx.out.warn(`  ${link}`);
  ctx.out.warn('Pick the workspace, optionally one project, and read or read and write.');
  if (ctx.flags.get('no-browser') !== true) (ctx.open ?? openBrowser)(link);

  const code = await callback.code;
  const session = await exchange(endpoints, { clientId, code, redirectUri: callback.redirectUri, verifier, resource: url }, fetcher);
  await save(url, { ...(await load(url, ctx.credentials)), clientId, session }, ctx.credentials);

  return signedIn(ctx, url, session);
}

async function signedIn(ctx: Context, url: string, session: Session): Promise<number> {
  const write = session.scope.includes('mcp:write');
  let cliKey = (await load(url, ctx.credentials)).cliKey !== undefined;

  if (!cliKey && write) {
    try {
      const mcp = await client({ ...ctx, env: { ...ctx.env, TASALIO_TOKEN: '' } });
      const result = await mcp.call('create_api_key', withProject(ctx, { scope: 'cli', label: `tasalio CLI on ${hostname()}` }));
      const key = result.isError ? null : keyLine(result.text, 'TASALIO_CLI_KEY');
      if (key === null) throw new Error(result.text.split('\n')[0] ?? 'no key in the answer');
      await save(url, { ...(await load(url, ctx.credentials)), cliKey: key.value }, ctx.credentials);
      cliKey = true;
    } catch (error) {
      ctx.out.warn(`No source-map key was made: ${error instanceof Error ? error.message : String(error)}`);
      ctx.out.warn('Uploads will need TASALIO_CLI_KEY, or run: tasalio login --project <handle>');
    }
  }

  ctx.out.emit({ type: 'login', state: 'signed_in', scope: session.scope, cliKey });
  ctx.out.say(`Signed in (${write ? 'read and write' : 'read only'})${cliKey ? ', with a source-map key for uploads from this machine' : ''}.`);
  ctx.out.say('Next: tasalio status, or tasalio tools to see everything an agent can call.');

  return 0;
}

async function logout(ctx: Context): Promise<number> {
  const url = mcpUrl(ctx.flags, ctx.env);
  const remembered = await load(url, ctx.credentials);
  const revoked = remembered.session === undefined ? false : await revoke(remembered.session, bounded(ctx.fetcher ?? fetch, ctx.timeoutMs ?? REQUEST_TIMEOUT_MS));
  await save(url, remembered.clientId === undefined ? {} : { clientId: remembered.clientId }, ctx.credentials);

  ctx.out.emit({ type: 'logout', wasSignedIn: remembered.session !== undefined, revoked });
  ctx.out.say(
    remembered.session === undefined
      ? 'Not signed in.'
      : revoked
        ? 'Signed out, and the connection revoked.'
        : 'Signed out here. Remove the connection on the AI agents page too.',
  );

  return 0;
}

async function authStatus(ctx: Context): Promise<number> {
  const url = mcpUrl(ctx.flags, ctx.env);
  const remembered = await load(url, ctx.credentials);
  const token = (ctx.env.TASALIO_TOKEN ?? '') !== '';
  const session = remembered.session;
  const status = {
    type: 'auth',
    mcp: url,
    signedIn: token || session !== undefined,
    via: token ? 'TASALIO_TOKEN' : session !== undefined ? 'login' : null,
    scope: token ? null : (session?.scope ?? null),
    pendingLogin: remembered.pending !== undefined && remembered.pending.expiresAt > Date.now(),
    cliKey: (ctx.env.TASALIO_CLI_KEY ?? '') !== '' ? 'TASALIO_CLI_KEY' : remembered.cliKey !== undefined ? 'login' : null,
  };

  ctx.out.emit(status);
  ctx.out.say(`mcp          ${url}`);
  ctx.out.say(`signed in    ${status.signedIn ? `yes, via ${status.via}${status.scope === null ? '' : ` (${status.scope})`}` : 'no'}`);
  if (status.pendingLogin) ctx.out.say('pending      a sign-in is waiting for approval; finish it with tasalio login --wait');
  ctx.out.say(`upload key   ${status.cliKey ?? 'none'}`);

  return status.signedIn ? 0 : 4;
}

const DESTINATIONS: Record<string, (name: string, value: string, ctx: Context) => Promise<string>> = {
  gh: (name, value, ctx) => pipe(['gh', 'secret', 'set', name], value, ctx),
  vercel: (name, value, ctx) => pipe(['vercel', 'env', 'add', name, text(ctx, 'environment') ?? 'production'], value, ctx),
  // `env:set` takes the value only as an argument, where every process on the machine can read it.
  netlify: async (name, value, ctx) => {
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-'));
    try {
      const file = join(dir, '.env');
      await writeFile(file, `${name}=${value}\n`, { mode: 0o600 });
      await pipe(['netlify', 'env:import', file], '', ctx);

      return await pipe(['netlify', 'env:set', name, '--secret'], '', ctx);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  fly: (name, value, ctx) => pipe(['fly', 'secrets', 'import'], `${name}=${value}\n`, ctx),
  'env-file': async (name, value, ctx) => {
    const path = text(ctx, 'file') ?? '.env';
    const existing = await readFile(path, 'utf8').catch(() => '');
    const line = `${name}=${value}`;
    const pattern = new RegExp(`^${name}=.*$`, 'm');
    const next = pattern.test(existing) ? existing.replace(pattern, line) : `${existing}${existing === '' || existing.endsWith('\n') ? '' : '\n'}${line}\n`;
    await writeFile(path, next, { mode: 0o600 });

    return path;
  },
};

function pipe(run: string[], input: string, ctx: Context): Promise<string> {
  const command = run[0]!;
  const [file, args, verbatim] = invocation(run, ctx.env.PATH ?? '');

  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'ignore', 'pipe'], env: ctx.env, ...verbatim });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', (error) => reject(new CliError(`Could not run ${command}: ${error.message}`, 'failed', `Install the ${command} CLI and sign in to it first.`)));
    child.on('close', (code) =>
      code === 0 ? resolve(command) : reject(new CliError(`${command} ${run[1]} failed (exit ${code}): ${stderr.trim().split('\n').at(-1) ?? ''}`)),
    );
    child.stdin.end(input);
  });
}

const KEY_NAMES: Record<string, string> = { cli: 'CLI', otlp: 'secret', write: 'public' };

async function createKey(ctx: Context, scope: string): Promise<number> {
  const to = text(ctx, 'to');
  if (KEY_NAMES[scope] === undefined) throw new CliError(`Scope "${scope}" is not one of cli, otlp, write.`, 'usage');
  if (to === undefined || DESTINATIONS[to] === undefined) {
    throw new CliError(`Say where the key goes: --to ${Object.keys(DESTINATIONS).join('|')}. It is never printed.`, 'usage');
  }

  const result = await (await client(ctx)).call('create_api_key', withProject(ctx, { scope, label: text(ctx, 'label') ?? `${to} (tasalio CLI)` }));
  if (result.isError) throw new CliError(result.text);
  const key = keyLine(result.text);
  if (key === null) throw new CliError('The server did not return a key.');

  const where = await DESTINATIONS[to]!(text(ctx, 'name') ?? key.name, key.value, ctx);
  const id = /\(id (\d+)\)/.exec(result.text)?.[1] ?? null;
  ctx.out.emit({ type: 'key', scope, id, name: text(ctx, 'name') ?? key.name, to, where });
  ctx.out.say(`Created a ${KEY_NAMES[scope]} key${id === null ? '' : ` (id ${id})`} and stored it as ${text(ctx, 'name') ?? key.name} in ${where}. It was not printed.`);

  return 0;
}
