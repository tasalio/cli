import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { sep } from 'node:path';

import { upload, type StoredMap, type UploadSummary } from '../commands/upload.js';
import { deriveDebugId, existingDebugId, inject } from '../debug-id.js';
import { allFiles, discover } from '../discover.js';
import { DEFAULT_HOST } from '../limits.js';
import { UploadError, type UploadOptions } from '../upload.js';

export interface BundlerOptions {
  disable?: boolean;
  injectDebugIds?: boolean;
  urlPrefix?: string;
  uploadSourcemaps?: boolean;
  deleteSourcemapsAfterUpload?: boolean;
  dist?: string;
  release?: string;
  host?: string;
  key?: string;
  strict?: boolean;
  errorHandler?: (error: Error) => void;
  timeoutMs?: number;
  maxRetries?: number;
  concurrency?: number;
  deadlineMs?: number;
  silent?: boolean;
}

export interface Stamped {
  readonly code: string;
  readonly debugId: string;
  readonly line: number | null;
  readonly changed: boolean;
}

export function stamp(code: string, options: { prepend?: boolean } = {}): Stamped {
  const debugId = existingDebugId(code) ?? deriveDebugId(code);
  const injection = inject(code, debugId, options);

  return {
    code: injection.code,
    debugId,
    line: injection.line,
    changed: injection.code !== code,
  };
}

export function disabled(options: BundlerOptions, env: Record<string, string | undefined> = process.env): boolean {
  if (options.disable === true) return true;

  return truthy(env['TASALIO_DISABLE']);
}

function truthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());
}

export function environmentWarnings(
  outDir: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const warnings: string[] = [];

  if (env['TURBO_HASH'] !== undefined && (env['TASALIO_CLI_KEY'] ?? '') === '') {
    warnings.push(
      'Running under Turborepo, which passes only the environment a task declares. Add TASALIO_* to that task\'s passThroughEnv, or the key will never reach this build.',
    );
  }

  if (outDir.split(sep).includes('node_modules')) {
    warnings.push(
      `The build output is inside node_modules (${outDir}). Those files are not served, so uploading their maps files them under URLs no frame will ever report.`,
    );
  }

  return warnings;
}

export function isScript(name: string): boolean {
  return /\.[cm]?js$/.test(name.split('?')[0] ?? name);
}

export interface Session {
  upload(outDir: string): Promise<void>;
  cleanup(): Promise<void>;
}

export function session(options: BundlerOptions, env: Record<string, string | undefined> = process.env): Session {
  const log = (line: string): void => {
    if (options.silent !== true) console.log(`[tasalio] ${line}`);
  };
  // Warnings are never silenced. `silent` means "do not narrate a successful build"; every line
  // that reaches here says symbolication is about to be worse than the user thinks it is.
  const warn = (line: string): void => {
    console.warn(`[tasalio] ${line}`);
  };

  const key = options.key ?? env['TASALIO_CLI_KEY'] ?? '';
  // Default TRUE, not "only when a key is set". A build with no key is the case worth talking
  // about — a CI job whose secret was never wired up looks exactly like a working one — so it
  // takes this path and warns, instead of quietly deciding the user meant to skip it.
  const wantsUpload = options.uploadSourcemaps !== false;
  // Deletion is the second half of uploading, so switching the upload off switches it off too.
  // A build with no key still deletes: the maps are the application's source sitting in a
  // directory that is about to be served. A FAILED upload does not — see `failed` below.
  const wantsDelete = options.deleteSourcemapsAfterUpload ?? wantsUpload;
  const strict = options.strict ?? truthy(env['TASALIO_STRICT']);

  const seen = new Map<string, StoredMap[] | null>();

  const failed = (outDir: string, failure: Error): void => {
    seen.delete(outDir);

    const message = /[.!?]$/.test(failure.message) ? failure.message : `${failure.message}.`;
    const hint = failure instanceof UploadError && failure.hint !== undefined ? ` ${failure.hint}` : '';
    const kept = wantsDelete
      ? ` The source maps were left in place in ${outDir}, and a deploy that publishes that directory publishes them.`
      : '';

    if (options.errorHandler !== undefined) {
      options.errorHandler(failure);
      if (kept !== '') warn(kept.trim());

      return;
    }

    if (strict) {
      throw new Error(`source-map upload failed: ${message}${hint}`, { cause: failure });
    }

    warn(`source-map upload failed: ${message}${hint}`);
    warn(
      `The build carries on, and errors from this release keep their minified stack traces.${kept} ` +
        'Set strict: true, or TASALIO_STRICT=1, to fail the build instead.',
    );
  };

  let announced = false;

  return {
    async upload(outDir: string): Promise<void> {
      if (outDir === '' || (!wantsUpload && !wantsDelete)) return;

      if (!announced) {
        announced = true;
        for (const line of environmentWarnings(outDir, env)) warn(line);
      }

      if (!wantsUpload) {
        seen.set(outDir, null);

        return;
      }

      if (key === '') {
        // Never fatal: a contributor running `pnpm build` on a laptop has no key and does not
        // need one. Loud anyway, and specific about what it costs, because the failure mode is
        // silent minified stack traces weeks later.
        warn(
          wantsDelete
            ? 'TASALIO_CLI_KEY is not set: the source maps will be deleted from the build output and NOT uploaded, so this release cannot be symbolicated.'
            : 'TASALIO_CLI_KEY is not set: source maps were not uploaded, so this release cannot be symbolicated.',
        );
        seen.set(outDir, null);

        return;
      }

      let summary: UploadSummary;
      try {
        const release = (options.release ?? detectRelease(env)).trim();
        // Checked here, before anything is sent. Detection comes back empty on a machine with no
        // CI variables and no git (a Docker build stage, usually), and the server's answer to an
        // empty release is `missing_release` with a hint about flags this plugin does not have.
        if (release === '') {
          throw new UploadError(
            'There is no release to file the maps under.',
            0,
            'missing_release',
            'None was given, no CI commit variable is set, and git found no commit here. Pass `release`, or set TASALIO_RELEASE, to the value your SDK reports.',
          );
        }

        summary = await upload(
          outDir,
          {
            host: (options.host ?? env['TASALIO_HOST'] ?? DEFAULT_HOST).replace(/\/+$/, ''),
            key,
            release,
            ...(options.dist === undefined || options.dist === '' ? {} : { dist: options.dist }),
            urlPrefix: options.urlPrefix ?? '~/',
            dryRun: false,
            // The chunks were stamped as they were rendered; a second pass would re-read every
            // file in the build and change nothing.
            inject: false,
            ...shaping(options, env, warn),
          },
          log,
          warn,
        );
      } catch (error) {
        // Everything, not only what the server said: a map that is not JSON and a directory that
        // cannot be read throw from the same call, and cost the build exactly as much.
        failed(outDir, error instanceof Error ? error : new Error(String(error)));

        return;
      }

      seen.set(outDir, summary.storedMaps.slice());
    },

    async cleanup(): Promise<void> {
      if (!wantsDelete) return;

      let removed = 0;
      for (const [dir, stored] of seen) removed += await removeMaps(dir, stored, warn);

      if (removed > 0) log(`removed ${removed} source map(s) from the build output`);
      seen.clear();
    },
  };
}

function shaping(
  options: BundlerOptions,
  env: Record<string, string | undefined>,
  warn: (line: string) => void,
): Pick<UploadOptions, 'timeoutMs' | 'maxRetries' | 'concurrency' | 'deadlineMs'> {
  const read = (given: number | undefined, name: string, scale: number): number | undefined => {
    if (given !== undefined) return given;

    const raw = (env[name] ?? '').trim();
    if (raw === '') return undefined;

    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return parsed * scale;

    warn(`${name} is "${raw}", which is not a whole number above zero; using the default.`);

    return undefined;
  };

  const found = {
    timeoutMs: read(options.timeoutMs, 'TASALIO_HTTP_TIMEOUT', 1_000),
    maxRetries: read(options.maxRetries, 'TASALIO_HTTP_MAX_RETRIES', 1),
    concurrency: read(options.concurrency, 'TASALIO_UPLOAD_CONCURRENCY', 1),
    deadlineMs: read(options.deadlineMs, 'TASALIO_UPLOAD_DEADLINE', 1_000),
  };

  return Object.fromEntries(Object.entries(found).filter(([, value]) => value !== undefined));
}

export async function removeMaps(
  dir: string,
  stored: readonly StoredMap[] | null,
  warn: (line: string) => void,
): Promise<number> {
  const { artifacts } = await discover(dir).catch(() => ({ artifacts: [] }));
  const hashes = new Map<string, string>();
  for (const entry of stored ?? []) hashes.set(entry.map, entry.sha256);

  let removed = 0;

  for (const artifact of artifacts) {
    if (artifact.map === null) continue;
    if (stored !== null && !hashes.has(artifact.map)) continue;

    const expected = hashes.get(artifact.map);
    if (expected !== undefined) {
      const actual = await readFile(artifact.map).then((raw) => sha256(raw)).catch(() => null);
      if (actual === null) continue;
      if (actual !== expected) {
        warn(`${artifact.map} changed after it was uploaded; leaving it in place.`);
        continue;
      }
    }

    try {
      await unlink(artifact.map);
      removed += 1;
    } catch {
      continue;
    }

    await unpoint(artifact.file, warn);
  }

  // CSS maps are never uploaded — the server symbolicates JavaScript — but a build that emitted
  // them publishes the stylesheets' sources just as plainly, and `sourcemap: true` emits both.
  // They are not artifacts, so they need their own sweep rather than a filter over the ones above.
  for (const file of await allFiles(dir).catch(() => [])) {
    if (!file.endsWith('.css.map')) continue;
    try {
      await unlink(file);
      removed += 1;
    } catch {
      continue;
    }

    await unpoint(file.slice(0, -'.map'.length), warn);
  }

  return removed;
}

async function unpoint(file: string, warn: (line: string) => void): Promise<void> {
  let code: string;
  try {
    code = await readFile(file, 'utf8');
  } catch {
    return;
  }

  // Both spellings: `//#` for JavaScript and `/*# … */` for CSS, which is the same comment in the
  // only syntax a stylesheet has.
  const stripped = code.replace(
    /\n?(?:\/\/[#@] sourceMappingURL=[^\s'"`]*[ \t]*|\/\*[#@] sourceMappingURL=[^\n]*?\*\/)(?=(?:\s*\n\/\/# debugId=[^\n]*)?\s*$)/,
    '',
  );
  if (stripped === code) return;

  try {
    await writeFile(file, stripped, 'utf8');
  } catch (error) {
    warn(`could not remove the sourceMappingURL comment from ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

export { injectIntoMap, mapDebugId } from '../debug-id.js';

// SPEC §23 order. FLY_IMAGE_REF is left out: it holds a slash, which the server refuses in a release.
const RELEASE_VARIABLES = [
  'VERCEL_GIT_COMMIT_SHA',
  'CF_PAGES_COMMIT_SHA',
  'RENDER_GIT_COMMIT',
  'RAILWAY_GIT_COMMIT_SHA',
  'HEROKU_SLUG_COMMIT',
  'GITHUB_SHA',
  'CI_COMMIT_SHA',
  'BITBUCKET_COMMIT',
  'CIRCLE_SHA1',
  'BUILD_SOURCEVERSION',
  'COMMIT_REF',
];

export function detectRelease(env: Record<string, string | undefined> = process.env): string {
  return releaseSource(env).release;
}

export function releaseSource(env: Record<string, string | undefined> = process.env): { release: string; source: string | null } {
  const explicit = env['TASALIO_RELEASE']?.trim();
  if (explicit) return { release: explicit, source: 'TASALIO_RELEASE' };

  // On pull_request, GITHUB_SHA is a merge commit that exists only on the runner.
  const pull = pullRequestHead(env);
  if (pull !== null) return { release: pull, source: 'GITHUB_EVENT_PATH' };

  for (const name of RELEASE_VARIABLES) {
    const value = env[name]?.trim();
    if (value) return { release: value, source: name };
  }

  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString().trim();

    return { release: sha, source: sha === '' ? null : 'git' };
  } catch {
    return { release: '', source: null };
  }
}

function pullRequestHead(env: Record<string, string | undefined>): string | null {
  if (env['GITHUB_EVENT_NAME'] !== 'pull_request' && env['GITHUB_EVENT_NAME'] !== 'pull_request_target') {
    return null;
  }

  const path = env['GITHUB_EVENT_PATH'];
  if (path === undefined || path === '') return null;

  try {
    // Read synchronously on purpose: this runs inside a bundler's config hook, which cannot await.
    const payload: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const sha = (payload as { pull_request?: { head?: { sha?: unknown } } })?.pull_request?.head?.sha;

    return typeof sha === 'string' && sha !== '' ? sha : null;
  } catch {
    return null;
  }
}
