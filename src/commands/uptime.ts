import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

import { CliError } from '../errors.js';
import type { Out } from '../out.js';
import { call, type Target } from './ingest.js';

type Json = Record<string, unknown>;

export interface MaintenanceFields {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly starts?: string | undefined;
  readonly ends?: string | undefined;
  readonly for?: string | undefined;
  readonly monitors: readonly string[];
  readonly notify: boolean;
}

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `90s`, `30m`, `2h`, `1d`, or a sum like `1h30m`. */
export function duration(text: string): number | undefined {
  if (!/^(?:\d+[smhd])+$/.test(text)) return undefined;

  return [...text.matchAll(/(\d+)([smhd])/g)].reduce((sum, [, count, unit]) => sum + Number(count) * UNITS[unit!]!, 0);
}

export async function startMaintenance(target: Target, fields: MaintenanceFields, out: Out): Promise<number> {
  const usage = 'tasalio maintenance start --title "Database upgrade" --for 30m | --ends <ISO 8601 time>';
  if (fields.title === undefined) throw new CliError(`Give the window a title: ${usage}`, 'usage');
  if ((fields.for === undefined) === (fields.ends === undefined)) throw new CliError(`Give --for or --ends, one of them: ${usage}`, 'usage');
  for (const [flag, value] of [['starts', fields.starts], ['ends', fields.ends]] as const) {
    if (value !== undefined && Number.isNaN(Date.parse(value))) throw new CliError(`--${flag} is an ISO 8601 time like 2026-12-01T10:00:00Z, not "${value}".`, 'usage');
  }
  const length = fields.for === undefined ? undefined : duration(fields.for);
  if (fields.for !== undefined && length === undefined) throw new CliError(`--for is a duration like 30m, 2h or 1h30m, not "${fields.for}".`, 'usage');
  if (target.key === '') throw new CliError('Missing a key.', 'auth', 'Pass --key, set TASALIO_CLI_KEY, or run tasalio login.');

  const window = await call(target, 'POST', '/v1/maintenance', {
    title: fields.title,
    ...(fields.body === undefined ? {} : { body: fields.body }),
    ...(fields.starts === undefined ? {} : { startsAt: fields.starts }),
    endsAt: fields.ends ?? new Date((fields.starts === undefined ? Date.now() : Date.parse(fields.starts)) + length!).toISOString(),
    ...(fields.monitors.length === 0 ? {} : { monitors: fields.monitors }),
    ...(fields.notify ? {} : { notify: false }),
  });
  out.emit({ type: 'maintenance', ...window });
  out.say(String(window['id']));

  return 0;
}

export async function endMaintenance(target: Target, id: string | undefined, out: Out): Promise<number> {
  if (id === undefined || id === '') throw new CliError('Give the window\'s id: tasalio maintenance end <id>', 'usage');
  if (target.key === '') throw new CliError('Missing a key.', 'auth', 'Pass --key, set TASALIO_CLI_KEY, or run tasalio login.');

  const window = await call(target, 'POST', `/v1/maintenance/${encodeURIComponent(id)}/end`);
  out.emit({ type: 'maintenance', ...window });
  out.say(`Maintenance ${String(window['id'])} is ${String(window['phase'])}.`);

  return 0;
}

async function current(target: Target): Promise<Json[]> {
  if (target.key === '') throw new CliError('Missing a key.', 'auth', 'Pass --key, set TASALIO_CLI_KEY, or run tasalio login.');
  const { monitors } = await call(target, 'GET', '/v1/monitors');

  return Array.isArray(monitors) ? (monitors as Json[]) : [];
}

export async function listMonitors(target: Target, out: Out): Promise<number> {
  const monitors = await current(target);
  const width = Math.max(0, ...monitors.map((monitor) => String(monitor['handle']).length));
  for (const monitor of monitors) {
    out.emit({ type: 'monitor', ...monitor });
    const what = monitor['kind'] === 'heartbeat' ? String(monitor['schedule'] || `every ${String(monitor['intervalSeconds'])}s`) : String(monitor['target']);
    out.say(`${String(monitor['handle']).padEnd(width)}  ${String(monitor['kind']).padEnd(9)}  ${what}${monitor['paused'] === true ? '  (paused)' : ''}`);
  }
  if (monitors.length === 0) out.say('No monitors.');

  return 0;
}

type Action = 'create' | 'update' | 'unchanged' | 'delete' | 'not_in_file';

const LABEL: Record<Action, [plan: string, done: string]> = {
  create: ['create', 'created'],
  update: ['update', 'updated'],
  unchanged: ['unchanged', 'unchanged'],
  delete: ['delete', 'deleted'],
  not_in_file: ['not in file', 'not in file'],
};

async function declared(path: string | undefined): Promise<[string, Json][]> {
  const shape = 'a JSON file like {"monitors": {"api": {"target": "https://example.com/health"}}}, monitors by handle';
  if (path === undefined) throw new CliError(`Give the file: tasalio monitors apply <file>, ${shape}.`, 'usage');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new CliError(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}. It is ${shape}.`, 'usage');
  }
  const object = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
  const monitors = object(parsed) ? parsed['monitors'] : undefined;
  if (!object(monitors)) throw new CliError(`${path} has no "monitors" object. It is ${shape}.`, 'usage');
  const entries = Object.entries(monitors);
  const wrong = entries.find(([, fields]) => !object(fields));
  if (wrong !== undefined) throw new CliError(`${path}: monitor "${wrong[0]}" is not an object of fields.`, 'usage');

  return entries as [string, Json][];
}

const names = (headers: unknown): string => (Array.isArray(headers) ? headers.map((header) => String((header as Json)['name'])).join(', ') : '') || '(none)';
const shown = (value: unknown): string => (value === undefined ? '(none)' : JSON.stringify(value));
const valued = (fields: Json): boolean => Array.isArray(fields['headers']) && fields['headers'].some((header) => typeof (header as Json)['value'] === 'string');

function changes(fields: Json, monitor: Json): string[] {
  return Object.entries(fields).flatMap(([field, want]) => {
    if (field === 'headers') return names(want) === names(monitor['headers']) ? [] : [`headers: ${names(monitor['headers'])} -> ${names(want)}`];

    return isDeepStrictEqual(want, monitor[field]) ? [] : [`${field}: ${shown(monitor[field])} -> ${shown(want)}`];
  });
}

/** Header values with each `${NAME}` taken from the environment; the names not set are collected. */
function expand(handle: string, fields: Json, env: Target['env'], missing: string[]): Json {
  if (!Array.isArray(fields['headers'])) return fields;
  const headers = (fields['headers'] as Json[]).map((header) =>
    typeof header['value'] !== 'string'
      ? header
      : {
          ...header,
          value: header['value'].replace(/\$\{([A-Za-z_]\w*)\}/g, (_, name: string) => {
            if ((env[name] ?? '') === '') missing.push(`${handle}: header ${String(header['name'])} needs $${name}, which is not set.`);

            return env[name] ?? '';
          }),
        },
  );

  return { ...fields, headers };
}

/**
 * Makes the project's monitors what the file declares, by handle. A field the file names is sent; one it leaves
 * out keeps the server's value, so to reset a field, set it to its default. Header values are never read back,
 * so a monitor that declares them is sent again on every --yes.
 */
export async function applyMonitors(target: Target, path: string | undefined, options: { yes: boolean; prune: boolean }, out: Out): Promise<number> {
  const file = await declared(path);
  const held = new Map((await current(target)).map((monitor) => [String(monitor['handle']), monitor]));
  const inFile = new Set(file.map(([handle]) => handle));

  const plan = [
    ...file.map(([handle, fields]) => {
      const monitor = held.get(handle);
      const changed = monitor === undefined ? [] : changes(fields, monitor);
      const action: Action = monitor === undefined ? 'create' : changed.length > 0 ? 'update' : 'unchanged';

      return { handle, fields, action, changed, resend: action === 'unchanged' && valued(fields) };
    }),
    ...[...held.keys()].filter((handle) => !inFile.has(handle)).map((handle) => ({ handle, fields: {}, action: (options.prune ? 'delete' : 'not_in_file') as Action, changed: [], resend: false })),
  ];

  const missing: string[] = [];
  const bodies = new Map(plan.map(({ handle, fields }) => [handle, expand(handle, fields, target.env, missing)]));
  if (options.yes && missing.length > 0) throw new CliError(missing.join('\n'), 'usage');
  for (const line of missing) out.warn(`WARNING: ${line}`);

  for (const { handle, action, changed, resend } of plan) {
    if (options.yes) {
      try {
        if (action === 'create' || action === 'update' || resend) await call(target, 'PUT', `/v1/monitors/${encodeURIComponent(handle)}`, bodies.get(handle));
        if (action === 'delete') await call(target, 'DELETE', `/v1/monitors/${encodeURIComponent(handle)}`);
      } catch (error) {
        if (error instanceof CliError) throw new CliError(`${handle}: ${error.message}`, error.kind, error.hint);
        throw error;
      }
    }
    const note = resend ? (options.yes ? '(header values sent again)' : '(header values are sent again with --yes)') : changed.join(', ');
    out.emit({ type: 'monitor.apply', handle, action, changes: changed });
    out.say(`${LABEL[action][options.yes ? 1 : 0].padEnd(13)}${handle}${note === '' ? '' : `  ${note}`}`);
  }

  const count = (action: Action): number => plan.filter((entry) => entry.action === action).length;
  const summary = { created: count('create'), updated: count('update'), unchanged: count('unchanged'), notInFile: count('not_in_file'), deleted: count('delete') };
  out.emit({ type: 'monitors.apply', ...summary, applied: options.yes });
  const last = options.prune ? `${summary.deleted} ${options.yes ? 'deleted' : 'to delete'}` : `${summary.notInFile} not in the file`;
  out.say(
    options.yes
      ? `${summary.created} created, ${summary.updated} updated, ${summary.unchanged} unchanged, ${last}.`
      : `${summary.created} to create, ${summary.updated} to update, ${summary.unchanged} unchanged, ${last}. Nothing was changed: --yes applies it.`,
  );

  return 0;
}
