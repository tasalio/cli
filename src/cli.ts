import { basename, dirname } from 'node:path';

import { credentialsPath, load } from './agent/store.js';
import { releaseSource, removeMaps } from './bundler/core.js';
import { AGENT_COMMANDS, client, explain, mcpUrl, runAgent, storedCliKey, type Context } from './commands/agent.js';
import { doctor } from './commands/doctor.js';
import { deploy, testError } from './commands/ingest.js';
import { inject } from './commands/inject.js';
import { installAgents } from './commands/install.js';
import { resolvePosition } from './commands/resolve.js';
import { uploadSymbols } from './commands/symbols.js';
import { applyMonitors, endMaintenance, listMonitors, startMaintenance } from './commands/uptime.js';
import { check, upload, type UploadSummary } from './commands/upload.js';
import { resolve, type Resolved } from './config.js';
import type { Artifact } from './discover.js';
import { loadDotEnv } from './env.js';
import { CliError, EXIT, kindOfStatus, type Kind } from './errors.js';
import { checkIn, cronRun, type CheckInOptions, type Signal } from './heartbeat.js';
import { DEFAULT_HOST } from './limits.js';
import { output, type Out } from './out.js';
import { UploadError } from './upload.js';
import { VERSION } from './version.js';

const USAGE = `
tasalio: source maps, releases, deploys and heartbeats in CI, and Tasalio for agents without MCP

Usage: npx @tasalio/cli <command> [options]

Sign in
  login [--wait]        Sign in. In a terminal it opens the browser. Anywhere else it prints a
                        link and a code, exits 3, and "login --wait" finishes it once a person
                        has approved. Makes a source-map key for this machine when it may.
  logout                Sign out and revoke the connection.
  whoami                The workspace and projects this sign-in reaches.
  auth status           Signed in or not, how, and which upload key is in use. No network.
  keys                  The project's keys (the secret ones are never shown).
  keys create [cli|otlp|write] --to gh|vercel|netlify|fly|env-file
                        Make a key and put it straight into that store; it is never printed.
                        --name, --label, --file (env-file), --env (vercel).

Agents
  tools                 Every tool an agent can call.
  call <tool> k=v …     Call one. Values are JSON when they parse; --args '{…}' for nesting.
  guide | status | changes [--last 7d] | sql "<query>"
  agents-md [--write [file]]
                        The block that tells the next agent Tasalio is here.
  init                  Find the coding agents on this machine and add Tasalio to each.
  agent install [id …]  The same for the agents named: claude-code, codex, cursor, vscode,
                        copilot, windsurf, antigravity. --dry-run shows what it would do.

Source maps
  sourcemaps upload <dir>   Stamp debug ids into the chunks, then send the maps.
                            --delete-after then removes every map, whatever came of it.
  sourcemaps upload --bundle <file> --bundle-sourcemap <map>
                            One React Native bundle (JavaScript or Hermes) and its map.
  sourcemaps inject <dir>   Only the stamping.
  sourcemaps check <dir>    Which maps the server already holds, and their debug ids.
  sourcemaps resolve <map> --line <n> --column <n>
  sourcemaps explain <issue>  Why an issue's frames did not resolve.
  symbols upload <dir or files …> [--release r] [--dist d]
                            The .symbols files a Dart or Flutter build wrote with
                            --split-debug-info, so its address frames resolve.

Releases, deploys, heartbeats
  release               Print the release the SDK and uploads will use. No network.
  deploys new --env <environment> [--release r] [--url u] [--name n]
  heartbeat <handle> -- <command …>
                        Run a job as a heartbeat, by its handle and the secret key: start, then
                        ok or fail with the duration, the exit code and the output tail. The
                        exit code is the job's, whatever came of the check-ins.
                        --schedule "<cron>" | --interval <seconds>, --timezone <IANA name>,
                        --grace <minutes>, --name <name>: create the heartbeat, or update it.
                        --env, --release, --rid. A 32-hex token works in place of the handle.
  cron run <token> -- <command …>
                        The same by a heartbeat's token, with no key.
  cron ping <token> start|ok|fail|<code> [--rid id]
  test-error            Send a tagged error and wait until it shows up.

Monitors and maintenance (the CLI key)
  monitors list         The project's monitors by handle.
  monitors apply <file> Make the monitors what a JSON file declares, {"monitors": {"<handle>": {…}}}.
                        Prints what it would create, update and leave, and changes nothing without
                        --yes. A field the file leaves out keeps its value. --prune deletes the
                        monitors the file does not name. Header values may hold \${NAME}, read
                        from the environment and never printed.
  maintenance start --title <title> --for <30m|2h|1h30m> | --ends <ISO 8601 time>
                        Open a window and print its id. --starts <time> for a later one, --body,
                        --monitor <handle> (repeat it), --no-notify.
  maintenance end <id>  End a window now.
  doctor [--dir <dir>]  Check the host, the upload key, the sign-in and a build.

Options
  --json              NDJSON on stdout, one object per result; nothing else goes there.
  --key <key>         The CLI key (scope "cli"). Defaults to $TASALIO_CLI_KEY, then the key
                      "login" made. test-error takes the public key and heartbeat the secret
                      key (both $TASALIO_KEY).
  --host <url>        Ingest. Defaults to $TASALIO_HOST or ${DEFAULT_HOST}.
  --mcp <url>         Defaults to $TASALIO_MCP_URL or https://mcp.tasalio.com/mcp.
  --project <handle>  Which project, when the sign-in covers several.
  --release <name>    Defaults to $TASALIO_RELEASE, then the CI commit, then git.
  --dist, --url-prefix <p>, --ignore <glob>, --ext js,mjs, --no-inject, --no-rewrite-sources,
  --dry-run, --concurrency, --timeout, --retries, --deadline, --header "Name: value",
  --dotenv-file <path>, --quiet, --debug
  --soft              A failed upload warns and exits 0, so the deploy carries on.
  --strict            Warnings from an upload that worked exit 1 too.

$TASALIO_TOKEN signs agent commands in without "login". There is no telemetry.

Exit codes
  0 fine   1 failed   2 usage   3 a person must act   4 not signed in or key refused
  5 not allowed (scope or role)   6 rate limited   7 network
  A failed "sourcemaps upload" exits by its cause; with --soft it warns and exits 0.
`;

export interface Args {
  readonly positional: string[];
  readonly flags: Map<string, string | boolean>;
  readonly repeated: Map<string, string[]>;
  readonly rest: string[];
}

const REPEATABLE = new Set(['ignore', 'header', 'monitor']);

const BOOLEAN_FLAGS = new Set([
  'json', 'dry-run', 'no-inject', 'no-rewrite-sources', 'strict', 'no-strict', 'soft', 'quiet', 'debug', 'help', 'h',
  'version', 'v', 'wait', 'device', 'no-browser', 'delete-after', 'no-notify', 'yes', 'prune',
]);

const VALUE_FLAGS = new Set([
  'key', 'release', 'dist', 'host', 'url-prefix', 'ignore', 'ext', 'concurrency', 'timeout', 'retries', 'deadline',
  'header', 'dotenv-file', 'dir', 'line', 'column', 'project', 'mcp', 'args', 'last', 'write', 'env', 'url', 'name',
  'started-at', 'finished-at', 'to', 'file', 'label', 'rid', 'body', 'bundle', 'bundle-sourcemap', 'schedule', 'interval',
  'timezone', 'grace', 'title', 'starts', 'ends', 'for', 'monitor',
]);

export function parse(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  const repeated = new Map<string, string[]>();
  let rest: string[] = [];

  const record = (name: string, value: string): void => {
    flags.set(name, value);
    if (REPEATABLE.has(name)) repeated.set(name, [...(repeated.get(name) ?? []), value]);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      rest = argv.slice(i + 1);
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      positional.push(token);
      continue;
    }

    const body = token.replace(/^--?/, '');
    const equals = body.indexOf('=');
    if (equals !== -1) {
      record(body.slice(0, equals), body.slice(equals + 1));
      continue;
    }
    // A switch never takes a value, so `--dry-run ./dist` leaves `./dist` as the directory.
    if (BOOLEAN_FLAGS.has(body)) {
      flags.set(body, true);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('-')) {
      flags.set(body, true);
      continue;
    }
    record(body, next);
    i += 1;
  }

  return { positional, flags, repeated, rest };
}

function text(flags: ReadonlyMap<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);

  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function kindOf(error: unknown): Kind {
  if (error instanceof CliError) return error.kind;
  if (error instanceof UploadError) return error.code === 'network' || error.code === 'deadline' ? 'network' : kindOfStatus(error.status, error.code);

  return 'failed';
}

function report(error: unknown, out: Out): number {
  const kind = kindOf(error);
  const message = error instanceof Error ? error.message : String(error);
  const hint = error instanceof CliError || error instanceof UploadError ? error.hint : undefined;

  out.emit({ type: 'error', error: kind, exit: EXIT[kind], message, ...(hint === undefined ? {} : { hint }) });
  if (!out.json) {
    out.warn(message);
    if (hint !== undefined) out.warn(hint);
  }

  return EXIT[kind];
}

export async function run(
  argv: readonly string[],
  log: (line: string) => void = console.log,
  fail: (line: string) => void = console.error,
  env: NodeJS.ProcessEnv = process.env,
  extra: Partial<Context> = {},
): Promise<number> {
  const { positional, flags, repeated, rest } = parse(argv);

  if (flags.has('version') || flags.has('v')) {
    log(VERSION);

    return 0;
  }
  if (flags.has('help') || flags.has('h') || positional.length === 0) {
    log(USAGE.trim());

    return positional.length === 0 ? EXIT.usage : 0;
  }

  const out = output(flags.get('json') === true, log, fail, flags.get('quiet') === true);
  const unknown = [...flags.keys()].filter((name) => !BOOLEAN_FLAGS.has(name) && !VALUE_FLAGS.has(name));
  if (unknown.length > 0) return report(new CliError(`Unknown flag ${unknown.map((n) => `--${n}`).join(', ')}. Try --help.`, 'usage'), out);

  const ctx: Context = {
    out,
    flags,
    env,
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true && !out.json,
    credentials: credentialsPath(env),
    ...extra,
  };

  try {
    return await dispatch(positional, rest, repeated, ctx);
  } catch (error) {
    return report(error, out);
  }
}

async function dispatch(positional: string[], rest: string[], repeated: Args['repeated'], ctx: Context): Promise<number> {
  const [command, action] = positional;
  const { out, flags, env } = ctx;

  if (AGENT_COMMANDS.has(command!)) return runAgent(command!, positional, ctx);

  if (command === 'init' || (command === 'agent' && action === 'install')) {
    return installAgents(command === 'init' ? [] : positional.slice(2), {
      url: mcpUrl(flags, env),
      dryRun: flags.get('dry-run') === true,
      out,
      env,
    });
  }

  if (command === 'release') {
    const found = releaseSource(env);
    out.emit({ type: 'release', ...found });
    if (found.release === '') throw new CliError('No release found: no TASALIO_RELEASE, no CI commit variable, and no git here.');
    out.say(found.release);

    return 0;
  }

  if (command === 'cron') return cron(action, positional[2], positional[3], rest, ctx);
  if (command === 'heartbeat') return heartbeat(action, rest, ctx);

  const dotenvPath = text(flags, 'dotenv-file');
  const dotenv = dotenvPath === undefined ? null : await loadDotEnv(dotenvPath);
  for (const warning of dotenv?.warnings ?? []) out.warn(`WARNING: ${warning}`);
  if (dotenv !== null && !dotenv.found) throw new CliError(`No such file: ${dotenvPath}`, 'usage');

  const config = resolve({ flags, repeated, env, ...(dotenv === null ? {} : { dotenv: dotenv.values }) });
  if (config.usage.length > 0) throw new CliError(config.usage.join('\n'), 'usage');
  const key = config.key || (await storedCliKey(ctx));
  const target = { host: config.host, key, env, ...(ctx.sleep === undefined ? {} : { sleep: ctx.sleep }) };

  if (command === 'maintenance') {
    failOn(config);
    if (action === 'end') return endMaintenance(target, positional[2], out);
    if (action !== 'start') throw new CliError('Try: tasalio maintenance start --title <title> --for 30m, or tasalio maintenance end <id>', 'usage');

    return startMaintenance(
      target,
      {
        title: text(flags, 'title'),
        body: text(flags, 'body'),
        starts: text(flags, 'starts'),
        ends: text(flags, 'ends'),
        for: text(flags, 'for'),
        monitors: repeated.get('monitor') ?? [],
        notify: flags.get('no-notify') !== true,
      },
      out,
    );
  }

  if (command === 'monitors') {
    failOn(config);
    if (action === 'list') return listMonitors(target, out);
    if (action !== 'apply') throw new CliError('Try: tasalio monitors list, or tasalio monitors apply <file> [--yes] [--prune]', 'usage');

    return applyMonitors(target, positional[2], { yes: flags.get('yes') === true, prune: flags.get('prune') === true }, out);
  }

  if (command === 'deploys') {
    if (action !== 'new') throw new CliError('Try: tasalio deploys new --env production', 'usage');
    failOn(config);

    return deploy(
      target,
      {
        release: config.release || releaseSource(env).release,
        environment: text(flags, 'env') ?? env.TASALIO_ENVIRONMENT ?? 'production',
        ...optional('url', text(flags, 'url')),
        ...optional('name', text(flags, 'name')),
        ...optional('startedAt', text(flags, 'started-at')),
        ...optional('finishedAt', text(flags, 'finished-at')),
      },
      out,
    );
  }

  if (command === 'test-error') {
    failOn(config);

    return testError(
      { host: config.host, key: text(flags, 'key') ?? env.TASALIO_KEY ?? '', env },
      ctx,
      text(flags, 'env') ?? env.TASALIO_ENVIRONMENT ?? 'production',
      config.release || releaseSource(env).release,
    );
  }

  if (command === 'doctor') return runDoctor(config, key, ctx);

  if (command === 'symbols') {
    if (action !== 'upload' || positional.length < 3) throw new CliError('Try: tasalio symbols upload <dir or files> --release <release>', 'usage');
    failOn(config);
    const release = config.release || releaseSource(env).release;
    if (key === '') throw new CliError('Missing a key.', 'auth', 'Pass --key, set TASALIO_CLI_KEY, or run tasalio login.');
    if (release === '') throw new CliError('Missing a release.', 'usage', 'Pass --release or set TASALIO_RELEASE, matching what your SDK reports.');

    return uploadSymbols(
      positional.slice(2),
      {
        host: config.host,
        key,
        release,
        ...optional('dist', config.dist || undefined),
        urlPrefix: '',
        ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
        ...(config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries }),
        ...(Object.keys(config.headers).length === 0 ? {} : { headers: config.headers }),
        ...(config.debug ? { debug: (line: string) => out.warn(`[debug] ${line}`) } : {}),
      },
      out,
    );
  }

  if (command !== 'sourcemaps') throw new CliError(`Unknown command "${command}". Try --help.`, 'usage');

  if (action === 'resolve') return runResolve(positional[2], ctx);
  if (action === 'explain') {
    if (positional[2] === undefined) throw new CliError('Name the issue: tasalio sourcemaps explain <issue id>', 'usage');

    return explain(ctx, positional[2]);
  }

  const bundle = text(flags, 'bundle');
  const bundleMap = text(flags, 'bundle-sourcemap');
  if ((bundle === undefined) !== (bundleMap === undefined)) throw new CliError('--bundle and --bundle-sourcemap go together.', 'usage');
  const directory = positional[2] ?? (action === 'upload' && bundleMap !== undefined ? dirname(bundleMap) : undefined);
  if (!['inject', 'upload', 'check'].includes(action ?? '')) {
    throw new CliError(`Unknown sourcemaps action "${action ?? ''}". Try upload, inject, check, resolve or explain.`, 'usage');
  }
  if (directory === undefined) throw new CliError('Missing a directory, e.g. ./dist', 'usage');

  if (action === 'inject') return runInject(directory, config, out);
  if (action === 'check') return runCheck(directory, config, key, out);

  try {
    failOn(config);
    for (const warning of config.warnings) out.warn(`WARNING: ${warning}`);

    return await runUpload(directory, config, key, ctx, bundle === undefined ? undefined : [{ file: bundle, map: bundleMap!, relative: basename(bundle) }]);
  } catch (error) {
    if (flags.get('soft') !== true) throw error;

    // One fixed line first, so a log search finds every deploy that went out without its maps.
    out.warn('WARNING: source maps were not uploaded.');
    report(error, out);
    out.warn('Errors from this release keep their minified stack traces until the maps are uploaded. Exiting 0 because of --soft.');

    return 0;
  }
}

function optional<K extends string, V = string>(name: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [name]: value } as Record<K, V>);
}

function failOn(config: Resolved): void {
  if (config.errors.length > 0) throw new CliError(config.errors.join('\n'), 'usage');
}

function checkInOptions({ out, flags, env }: Context): CheckInOptions {
  return {
    host: (text(flags, 'host') ?? env.TASALIO_HOST ?? DEFAULT_HOST).replace(/\/+$/, ''),
    env,
    warn: (line: string) => out.warn(`WARNING: ${line}`),
    toStderr: out.json,
    ...optional('runId', text(flags, 'rid')),
  };
}

async function heartbeat(handle: string | undefined, rest: string[], ctx: Context): Promise<number> {
  const { out, flags, env } = ctx;
  const usage = 'tasalio heartbeat <handle> [--schedule "0 3 * * *" | --interval <seconds>] -- <command>';
  if (handle === undefined || handle === '') throw new CliError(`Give the heartbeat's handle: ${usage}`, 'usage');
  if (rest.length === 0) throw new CliError(`Give the command after --: ${usage}`, 'usage');

  const whole = (name: string, unit: string): number | undefined => {
    const value = flags.get(name);
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new CliError(`--${name} is a whole number of ${unit}, not "${value}".`, 'usage');

    return Number(value);
  };
  const monitor = {
    ...optional('name', text(flags, 'name')),
    ...optional('schedule', text(flags, 'schedule')),
    ...optional('interval_seconds', whole('interval', 'seconds')),
    ...optional('timezone', text(flags, 'timezone')),
    ...optional('grace', whole('grace', 'minutes')),
  };
  if (monitor.schedule !== undefined && monitor.interval_seconds !== undefined) throw new CliError('Give --schedule or --interval, not both.', 'usage');

  const result = await cronRun(handle, rest, {
    ...checkInOptions(ctx),
    ...optional('key', text(flags, 'key')),
    ...optional('environment', text(flags, 'env')),
    release: text(flags, 'release') ?? releaseSource(env).release,
    ...(Object.keys(monitor).length === 0 ? {} : { monitor }),
  });
  out.emit({ type: 'heartbeat', runId: result.runId, exitCode: result.exitCode });

  return result.exitCode;
}

async function cron(action: string | undefined, token: string | undefined, word: string | undefined, rest: string[], ctx: Context): Promise<number> {
  const { out, flags } = ctx;
  if (token === undefined || token === '') throw new CliError('Give the heartbeat token: tasalio cron run <token> -- <command>', 'usage');
  const options = { ...checkInOptions(ctx), token: true };

  if (action === 'run') {
    if (rest.length === 0) throw new CliError('Give the command after --: tasalio cron run <token> -- ./nightly.sh', 'usage');
    const result = await cronRun(token, rest, options);
    out.emit({ type: 'cron', runId: result.runId, exitCode: result.exitCode });

    return result.exitCode;
  }

  if (action === 'ping') {
    const signal: Signal = /^\d+$/.test(word ?? '') && Number(word) <= 255 ? Number(word) : (word as Signal);
    if (typeof signal !== 'number' && !['start', 'ok', 'fail'].includes(signal)) {
      throw new CliError(`"${word}" is not start, ok, fail or an exit code from 0 to 255.`, 'usage');
    }
    const ok = await checkIn(token, signal, { ...options, ...optional('output', text(flags, 'body')) });
    out.emit({ type: 'cron', signal, ok });
    out.say(ok ? `Sent ${signal}.` : `${signal} was not accepted.`);

    return ok ? 0 : 1;
  }

  throw new CliError('Try: tasalio cron run <token> -- <command>, or tasalio cron ping <token> start|ok|fail|<code>', 'usage');
}

async function runDoctor(config: Resolved, key: string, ctx: Context): Promise<number> {
  const { out, flags, env } = ctx;
  const url = mcpUrl(flags, env);
  const signed = (env.TASALIO_TOKEN ?? '') !== '' || (await load(url, ctx.credentials)).session !== undefined;
  const checks = await doctor(config.host, key, {
    ...optional('dir', text(flags, 'dir')),
    ignore: config.ignore,
    ...(config.extensions === undefined ? {} : { extensions: config.extensions }),
    mcp: signed
      ? async () => {
          const tools = await (await client(ctx)).tools();

          return `${url}, ${tools.length} tools`;
        }
      : null,
  });

  for (const found of checks) {
    out.emit({ type: 'check', ...found });
    out.say(`${found.name.padEnd(16)} ${found.ok === true ? 'ok  ' : found.ok === false ? 'NO  ' : '??  '} ${found.detail}`);
  }

  return checks.some((found) => found.ok === false) ? EXIT.failed : 0;
}

async function runInject(directory: string, config: Resolved, out: Out): Promise<number> {
  const result = await inject(directory, out.say, {
    ignore: config.ignore,
    ...(config.extensions === undefined ? {} : { extensions: config.extensions }),
  });
  for (const line of result.warnings) out.warn(`WARNING: ${line}`);
  out.emit({ type: 'sourcemaps.inject', ...result });
  out.say(
    `Injected ${result.injected}, already stamped ${result.skipped}` +
      `${result.adopted > 0 ? `, ${result.adopted} adopted from the bundler` : ''}` +
      `${result.repaired > 0 ? `, ${result.repaired} map(s) repaired` : ''}.`,
  );
  if (result.withoutMaps > 0) out.say(`${result.withoutMaps} file(s) had no .map beside them and were left alone.`);

  return config.strict && result.warnings.length > 0 ? EXIT.failed : 0;
}

async function runCheck(directory: string, config: Resolved, key: string, out: Out): Promise<number> {
  const result = await check(directory, {
    host: config.host,
    key,
    release: '',
    urlPrefix: config.urlPrefix,
    rewriteSources: config.rewriteSources,
    root: directory,
    ignore: config.ignore,
    ...(config.extensions === undefined ? {} : { extensions: config.extensions }),
    ...(Object.keys(config.headers).length === 0 ? {} : { headers: config.headers }),
  });

  if (result.status !== -1 && (result.status < 200 || result.status >= 300)) {
    throw new CliError(
      result.status === 0 ? `Could not reach ${config.host}: ${result.code}` : `${config.host} answered ${result.status} ${result.code}.`,
      kindOfStatus(result.status, result.code),
    );
  }

  for (const map of result.maps) {
    out.emit({ type: 'sourcemap', ...map });
    out.say(`${map.stored === null ? '?' : map.stored ? 'stored ' : 'MISSING'}  ${map.debugId}${map.injected ? '' : ' (not in chunk)'}  ${map.url}`);
  }
  const missing = result.maps.filter((map) => map.stored === false).length;
  out.emit({ type: 'sourcemaps.check', maps: result.maps.length, missing, withoutMaps: result.withoutMaps, serverChecked: result.status !== -1 });
  if (result.maps.length === 0) out.say(`No source maps under ${directory}.`);
  else if (result.status === -1) out.say('No key, so the server was not asked. Set TASALIO_CLI_KEY or run tasalio login.');
  else out.say(missing === 0 ? `All ${result.maps.length} map(s) are on the server.` : `${missing} of ${result.maps.length} map(s) are not on the server.`);

  return missing > 0 || result.maps.length === 0 ? EXIT.failed : 0;
}

async function runUpload(directory: string, config: Resolved, key: string, ctx: Context, files?: Artifact[]): Promise<number> {
  const { out, env } = ctx;
  const release = config.release === '' ? releaseSource(env).release : config.release;
  if (config.release === '' && release !== '') out.say(`Release not given; using ${release}.`);

  if (!config.dryRun && key === '') throw new CliError('Missing a key.', 'auth', 'Pass --key, set TASALIO_CLI_KEY, or run tasalio login.');
  if (!config.dryRun && release === '') throw new CliError('Missing a release.', 'usage', 'Pass --release or set TASALIO_RELEASE, matching what your SDK reports.');

  if (config.debug) out.warn(`[debug] host ${config.host}, release ${release}, key ${key.slice(0, 7)}…redacted`);
  out.say(`${config.dryRun ? 'Checking' : 'Uploading'} source maps in ${directory}…`);

  // The maps go whatever came of the upload, and a failed upload still exits by its cause.
  const deleting = ctx.flags.get('delete-after') === true && !config.dryRun;
  let deleted = 0;
  let summary: UploadSummary;
  try {
    summary = await upload(
      directory,
      {
        host: config.host,
        key,
        release,
        ...optional('dist', config.dist || undefined),
        urlPrefix: config.urlPrefix,
        dryRun: config.dryRun,
        inject: config.inject,
        rewriteSources: config.rewriteSources,
        root: directory,
        ignore: config.ignore,
        ...(config.extensions === undefined ? {} : { extensions: config.extensions }),
        ...(config.concurrency === undefined ? {} : { concurrency: config.concurrency }),
        ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
        ...(config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries }),
        ...(config.deadlineMs === undefined ? {} : { deadlineMs: config.deadlineMs }),
        ...(Object.keys(config.headers).length === 0 ? {} : { headers: config.headers }),
        ...(config.debug ? { debug: (line: string) => out.warn(`[debug] ${line}`) } : {}),
        ...(files === undefined ? {} : { files }),
      },
      out.say,
      out.warn,
    );
  } finally {
    // A React Native bundle may be Hermes bytecode, which is never rewritten.
    if (deleting) deleted = (await removeMaps(directory, (line) => out.warn(`WARNING: ${line}`), files !== undefined, files)).removed;
    if (deleted > 0) out.say(`Removed ${deleted} source map(s) from ${directory}.`);
  }

  if (summary.uploaded + summary.alreadyStored + summary.oversized === 0 && !config.dryRun) {
    throw new CliError('No source maps found.', 'failed', 'Run your bundler with source maps on first.');
  }

  const { limits: _limits, ...counts } = summary;
  out.emit({ type: 'sourcemaps.upload', release, ...counts, deleted, dryRun: config.dryRun });

  const problems = summary.warnings.length + summary.oversized + summary.uninjected + summary.skipped + summary.duplicates;

  return config.strict && problems > 0 ? EXIT.failed : 0;
}

async function runResolve(mapPath: string | undefined, ctx: Context): Promise<number> {
  const { out, flags } = ctx;
  if (mapPath === undefined) throw new CliError('Missing a map, e.g. ./dist/app.js.map', 'usage');

  const line = Number(text(flags, 'line') ?? 0);
  const column = Number(text(flags, 'column') ?? 1);
  if (!Number.isInteger(line) || line < 1) throw new CliError('Missing a line: --line <n>, 1-based, as a stack frame reports it.', 'usage');
  if (!Number.isInteger(column) || column < 1) throw new CliError('Missing a column: --column <n>, 1-based.', 'usage');

  const result = await resolvePosition(mapPath, line, column);
  for (const warning of result.warnings) out.warn(`WARNING: ${warning}`);
  out.emit({ type: 'resolve', ...result });

  if (result.debugId !== null) out.say(`debug id  ${result.debugId}`);
  if (result.position === null) {
    if (!out.json) out.say(`Nothing resolves at ${line}:${column}.`);

    return EXIT.failed;
  }

  const { source, name } = result.position;
  out.say(`${source}:${result.position.line}:${result.position.column}${name === null ? '' : `  (${name})`}`);
  if (result.context.length > 0) {
    out.say('');
    for (const entry of result.context) out.say(`${entry.here ? '>' : ' '} ${String(entry.line).padStart(5)} | ${entry.text}`);
  }

  return 0;
}

export function streamFailed(
  error: NodeJS.ErrnoException,
  report: (line: string) => void = console.error,
  target: { exitCode?: typeof process.exitCode } = process,
): void {
  // A reader that stopped reading (`| head`) is not a failure.
  if (error.code === 'EPIPE') return;

  target.exitCode = 1;
  report(`tasalio: could not write output: ${error.message}`);
}

export function escaped(
  error: unknown,
  report: (line: string) => void = console.error,
  target: { exitCode?: typeof process.exitCode } = process,
): void {
  target.exitCode = 1;
  report(`tasalio: ${error instanceof Error ? error.message : String(error)}`);
}

export { VERSION };
