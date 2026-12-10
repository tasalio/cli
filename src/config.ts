import { DEFAULT_HOST, MAX_NAME_BYTES } from './limits.js';

export interface Sources {
  readonly flags: ReadonlyMap<string, string | boolean>;
  readonly repeated: ReadonlyMap<string, readonly string[]>;
  readonly env: Record<string, string | undefined>;
  readonly dotenv?: Record<string, string>;
}

export interface Resolved {
  readonly host: string;
  readonly key: string;
  readonly release: string;
  readonly dist: string;
  readonly urlPrefix: string;
  readonly concurrency: number | undefined;
  readonly timeoutMs: number | undefined;
  readonly maxRetries: number | undefined;
  readonly deadlineMs: number | undefined;
  readonly headers: Record<string, string>;
  readonly ignore: string[];
  readonly extensions: string[] | undefined;
  readonly rewriteSources: boolean;
  readonly debug: boolean;
  readonly strict: boolean;
  readonly dryRun: boolean;
  readonly inject: boolean;
  readonly errors: string[];
  readonly usage: string[];
  readonly warnings: string[];
}

const CONTROL = new RegExp('[\\u0000-\\u001f\\u007f]');

export function resolve(sources: Sources): Resolved {
  const errors: string[] = [];
  const usage: string[] = [];
  const warnings: string[] = [];
  const misuse = (message: string): void => {
    errors.push(message);
    usage.push(message);
  };

  const text = (flag: string, ...names: string[]): string => {
    const value = sources.flags.get(flag);
    if (typeof value === 'string') return check(value, `--${flag}`, errors);

    for (const name of names) {
      const found = sources.env[name] ?? sources.dotenv?.[name];
      if (found !== undefined && found !== '') return check(found, `$${name}`, errors);
    }

    return '';
  };

  const switched = (name: string, ...envNames: string[]): boolean => {
    if (sources.flags.get(name) === true) return true;
    if (sources.flags.get(`no-${name}`) === true) return false;

    return envNames.some((envName) => truthy(sources.env[envName] ?? sources.dotenv?.[envName]));
  };

  const host = (text('host', 'TASALIO_HOST') || DEFAULT_HOST).replace(/\/+$/, '');
  try {
    const parsed = new URL(host);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      misuse(`The host must be http or https, not "${parsed.protocol.replace(':', '')}".`);
    }
  } catch {
    misuse(`"${host}" is not a URL. Pass --host like https://in.tasalio.com.`);
  }

  const key = text('key', 'TASALIO_CLI_KEY');
  if (key.startsWith('tsl_pk_')) {
    warnings.push(
      'That looks like a public key. Source-map upload needs a CLI key (scope "cli"); set $TASALIO_CLI_KEY to one.',
    );
  }

  const given = text('release', 'TASALIO_RELEASE');
  const release = unexpanded('TASALIO_RELEASE', given) ? '' : given;
  nameable(release, 'release', errors);

  const dist = text('dist', 'TASALIO_DIST');
  nameable(dist, 'dist', errors);

  const ignore = [
    ...(sources.repeated.get('ignore') ?? []),
    ...split(sources.env['TASALIO_IGNORE'] ?? sources.dotenv?.['TASALIO_IGNORE']),
  ];

  return {
    host,
    key,
    release,
    dist,
    urlPrefix: text('url-prefix', 'TASALIO_URL_PREFIX') || '~/',
    concurrency: count(text('concurrency', 'TASALIO_UPLOAD_CONCURRENCY'), 'concurrency', 1, 32, misuse),
    timeoutMs: count(text('timeout', 'TASALIO_HTTP_TIMEOUT'), 'timeout', 1, 3_600, misuse, 1_000),
    maxRetries: count(text('retries', 'TASALIO_HTTP_MAX_RETRIES'), 'retries', 1, 10, misuse),
    deadlineMs: count(text('deadline', 'TASALIO_UPLOAD_DEADLINE'), 'deadline', 1, 86_400, misuse, 1_000),
    headers: headersFrom(sources.repeated.get('header') ?? [], misuse),
    ignore,
    extensions: extensionsFrom(text('ext', 'TASALIO_EXTENSIONS')),
    rewriteSources: sources.flags.get('no-rewrite-sources') !== true,
    debug: switched('debug', 'TASALIO_DEBUG'),
    strict: switched('strict', 'TASALIO_STRICT'),
    dryRun: sources.flags.get('dry-run') === true,
    inject: sources.flags.get('no-inject') !== true,
    errors,
    usage,
    warnings,
  };
}

function check(value: string, source: string, errors: string[]): string {
  const trimmed = value.trim();
  if (trimmed === '') {
    errors.push(`${source} is empty. Remove it, or give it a value.`);

    return '';
  }

  return trimmed;
}

function nameable(value: string, field: 'release' | 'dist', errors: string[]): void {
  if (value === '') return;

  if (Buffer.byteLength(value) > MAX_NAME_BYTES) {
    errors.push(`The ${field} is longer than ${MAX_NAME_BYTES} bytes; the server will not store it under that name.`);
  }
  if (/[/\\]/.test(value)) errors.push(`The ${field} may not contain a slash.`);
  if (/\s/.test(value)) errors.push(`The ${field} may not contain whitespace.`);
  if (CONTROL.test(value)) errors.push(`The ${field} contains a control character.`);
  if (value === '.' || value === '..') errors.push(`"${value}" is not a usable ${field}.`);
}

function count(
  value: string,
  option: string,
  min: number,
  max: number,
  refuse: (message: string) => void,
  scale = 1,
): number | undefined {
  if (value === '') return undefined;

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    refuse(`--${option} must be a whole number between ${min} and ${max}, not "${value}".`);

    return undefined;
  }

  return parsed * scale;
}

function headersFrom(values: readonly string[], refuse: (message: string) => void): Record<string, string> {
  const found: Record<string, string> = {};

  for (const value of values) {
    const colon = value.indexOf(':');
    if (colon <= 0) {
      refuse(`--header "${value}" is not "Name: value".`);
      continue;
    }
    found[value.slice(0, colon).trim()] = value.slice(colon + 1).trim();
  }

  return found;
}

function extensionsFrom(value: string): string[] | undefined {
  const found = split(value);

  return found.length === 0 ? undefined : found;
}

function split(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

export function truthy(value: string | undefined): boolean {
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** A variable a CI template left as it was: its own name, `$NAME` or `${NAME}` (SPEC section 23). */
export function unexpanded(name: string, value: string): boolean {
  return value === name || /^\$(?:\w+|\{\w+\})$/.test(value);
}
