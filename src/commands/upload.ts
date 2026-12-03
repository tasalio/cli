import { discover, type Artifact, type DiscoverOptions } from '../discover.js';
import { MAX_FILE_BYTES, MAX_READ_BYTES } from '../limits.js';
import {
  batch,
  deadlineError,
  DEFAULT_CONCURRENCY,
  DEFAULT_DEADLINE_MS,
  index,
  materialise,
  mb,
  pooled,
  preflight,
  send,
  UploadError,
  type Limits,
  type UploadEntry,
  type UploadOptions,
} from '../upload.js';
import { timeoutFor } from '../http.js';
import { normalise } from '../url.js';
import { audit, inject } from './inject.js';

export interface StoredMap {
  readonly map: string;
  readonly chunk: string;
  readonly sha256: string;
}

export interface UploadSummary {
  readonly stored: number;
  readonly uploaded: number;
  readonly skipped: number;
  readonly alreadyStored: number;
  readonly oversized: number;
  readonly empty: number;
  readonly duplicates: number;
  readonly invalid: number;
  readonly bytes: number;
  readonly injected: number;
  readonly uninjected: number;
  readonly storedMaps: StoredMap[];
  readonly warnings: string[];
  readonly limits?: Limits | null;
}

export interface UploadCommandOptions extends UploadOptions, DiscoverOptions {
  readonly dryRun: boolean;
  readonly inject?: boolean;
  /** These pairs instead of a walk of the directory: a React Native bundle and its map. */
  readonly files?: Artifact[];
}

export async function upload(
  root: string,
  options: UploadCommandOptions,
  log: (line: string) => void,
  warn: (line: string) => void = log,
): Promise<UploadSummary> {
  const started = Date.now();
  const controller = new AbortController();
  const arm = (ms: number): NodeJS.Timeout => setTimeout(() => controller.abort(deadlineError(ms)), Math.max(0, started + ms - Date.now()));
  let timer = arm(options.deadlineMs ?? DEFAULT_DEADLINE_MS);
  // The default grows with what there is to send, as each request's timeout does: a fixed total is
  // what a build of a thousand chunks runs into.
  const sizeTo = (bytes: number): void => {
    if (options.deadlineMs !== undefined) return;
    clearTimeout(timer);
    timer = arm(timeoutFor(bytes, DEFAULT_DEADLINE_MS));
  };
  const forward = (): void => controller.abort(options.signal?.reason);

  if (options.signal?.aborted === true) forward();
  else options.signal?.addEventListener('abort', forward, { once: true });

  try {
    return await run(root, { ...options, signal: controller.signal }, log, warn, controller, sizeTo);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', forward);
  }
}

async function run(
  root: string,
  options: UploadCommandOptions,
  log: (line: string) => void,
  warn: (line: string) => void,
  controller: AbortController,
  sizeTo: (bytes: number) => void,
): Promise<UploadSummary> {
  let injected = 0;

  if (options.inject !== false && options.files === undefined) {
    if (options.dryRun) {
      // A dry run touches nothing, but the id it prints is the one injection would derive, so
      // the output is still what the real run will send.
      const found = await audit(root, options);
      if (found.notInjected > 0) log(`Would inject debug ids into ${found.notInjected} chunk(s).`);
    } else {
      const result = await inject(root, () => {}, options);
      injected = result.injected;
      if (result.injected > 0 || result.repaired > 0) {
        log(
          `Injected debug ids into ${result.injected} chunk(s)` +
            `${result.adopted > 0 ? `, ${result.adopted} adopted from the bundler` : ''}` +
            `${result.repaired > 0 ? `, ${result.repaired} map(s) repaired` : ''}` +
            `${result.skipped > 0 ? `, ${result.skipped} already stamped` : ''}.`,
        );
      }
      for (const line of result.warnings) warn(`WARNING: ${line}`);
    }
  }

  const { artifacts, warnings } = options.files === undefined ? await discover(root, options) : { artifacts: options.files, warnings: [] };
  if (options.inject === false) {
    for (const line of warnings) warn(`WARNING: ${line}`);
  }

  const indexed: Array<{ artifact: Artifact; entry: UploadEntry }> = [];
  const oversized: UploadEntry[] = [];
  const seenIds = new Map<string, string>();
  const seenMaps = new Set<string>();
  let skipped = 0;
  let blank = 0;
  let duplicates = 0;
  let invalid = 0;

  for (const artifact of artifacts) {
    // A map two chunks both point at belongs to neither of them, and `discover` has already
    // refused it for both. This only catches the same map reached twice.
    if (artifact.map !== null && seenMaps.has(artifact.map)) continue;

    // One unreadable map costs that chunk its symbolication, not the whole build's.
    const found = await index(artifact, options.urlPrefix, options).catch((error: unknown) => {
      invalid += 1;
      warn(`WARNING: ${artifact.map} could not be read as a source map (${error instanceof Error ? error.message : String(error)}) — skipped.`);

      return undefined;
    });
    if (found === undefined) continue;
    if (found === null) {
      skipped += 1;
      continue;
    }
    if (found.oversized) {
      oversized.push(found.entry);
      continue;
    }
    if (found.empty) {
      blank += 1;
      continue;
    }

    // Byte-identical chunks emitted under two names derive the same id, and the server keeps one
    // artifact per debug id: sending both means the second silently replaces the first, so the
    // url stored for that id is whichever request happened to land last.
    const already = seenIds.get(found.entry.debugId);
    if (already !== undefined) {
      duplicates += 1;
      warn(
        `WARNING: ${found.entry.name} has the same debug id as ${already}; only the first is uploaded. ` +
          'The two chunks are byte-identical, so frames from either resolve through the same map.',
      );
      continue;
    }

    seenIds.set(found.entry.debugId, found.entry.name);
    if (artifact.map !== null) seenMaps.add(artifact.map);
    indexed.push({ artifact, entry: found.entry });
  }

  // Loud, but not fatal. Losing one chunk's symbolication is a bad afternoon; losing the whole
  // build's because one chunk was large is a bad week, and that is what throwing here used to do.
  for (const entry of oversized) {
    warn(`WARNING: ${entry.name} is ${mb(entry.bytes)}, over the ${mb(MAX_READ_BYTES)} a map may be — skipped.`);
  }

  const base = { skipped, injected, oversized: oversized.length, empty: blank, duplicates, invalid, warnings };

  if (indexed.length === 0) {
    // The single most common way this package does nothing useful, and it used to say nothing at
    // all: a bundler with source maps switched off produces a directory full of chunks and not
    // one map, which looks from here exactly like a directory with nothing in it.
    if (skipped > 0) {
      warn(
        `WARNING: found ${skipped} JavaScript file(s) under ${root} and no source maps. ` +
          'Nothing can be symbolicated without them — turn source maps on in your bundler ' +
          "(Vite `build.sourcemap`, webpack `devtool: 'source-map'`, esbuild `--sourcemap`).",
      );
    }
    const summary = nothing(base);
    summarise(log, summary);

    return summary;
  }

  const uninjected = indexed.filter((item) => !item.entry.injected);

  for (const { entry } of indexed) {
    log(`  ${entry.name}`);
    log(`    served as  ${normalise(entry.url)}`);
    log(`    debug id   ${entry.debugId}${entry.injected ? '' : '   (not in the chunk)'}`);
  }

  // Loud on purpose. With `--no-inject` this is the one thing that decides whether these maps
  // will resolve frames from a CDN-rewritten path, and it is easy to get here by running the
  // upload on a machine that never ran `inject`.
  if (uninjected.length > 0 && !options.dryRun) {
    warn('');
    for (const { entry } of uninjected) {
      warn(`WARNING: ${entry.name.replace(/\.map$/, '')} has no debug id. Run without --no-inject, or run "sourcemaps inject" on the build first.`);
    }
    warn(`${uninjected.length} chunk(s) have no debug id; frames from them will only match by release + url.`);
  }

  if (options.dryRun) {
    const bytes = indexed.reduce((total, item) => total + item.entry.bytes, 0);
    log('');
    log(`Dry run: ${indexed.length} map(s), ${mb(bytes)}. Nothing was uploaded.`);

    return {
      ...base,
      stored: 0,
      uploaded: 0,
      alreadyStored: 0,
      bytes,
      uninjected: uninjected.length,
      storedMaps: [],
    };
  }

  const stored = (items: ReadonlyArray<{ artifact: Artifact; entry: UploadEntry }>): StoredMap[] =>
    items
      .filter((item): item is { artifact: Artifact & { map: string }; entry: UploadEntry } => item.artifact.map !== null)
      .map((item) => ({ map: item.artifact.map, chunk: item.artifact.file, sha256: item.entry.mapSha256 }));

  const { stored: already, limits, status, code } = await preflight(options, indexed.map((item) => item.entry.sha256));
  // The pre-flight answers "none" to every failure, this one included, and an upload that has
  // been abandoned must not read that as "send everything".
  if (controller.signal.aborted) throw controller.signal.reason;
  options.debug?.(limits === null ? `no limits from the server (${status === 0 ? code : `HTTP ${status}`}); using ${mb(MAX_FILE_BYTES)} per file` : `server limits ${JSON.stringify(limits)}`);

  // The server's own ceiling, which can be smaller than the protocol's: the same deployment
  // advertises a 20 MiB limit and a 2 MiB `upload_max_filesize`, and only one of those is true of
  // the socket. A part over it is dropped in silence, so it is worth saying here instead.
  const perFile = limits?.maxPartBytes ?? MAX_FILE_BYTES;
  const overPart = indexed.filter((item) => item.entry.bytes > perFile);
  for (const item of overPart) {
    warn(`WARNING: ${item.entry.name} is ${mb(item.entry.bytes)} and this server accepts ${mb(perFile)} per file — skipped.`);
  }

  const accepted = overPart.length === 0 ? indexed : indexed.filter((item) => !overPart.includes(item));
  const pending = accepted.filter((item) => !already.has(item.entry.sha256));
  const alreadyStored = accepted.length - pending.length;

  if (alreadyStored > 0) {
    log(`${alreadyStored} map(s) are already on the server and were not sent again.`);
  }

  if (pending.length === 0) {
    const summary: UploadSummary = {
      ...base,
      oversized: oversized.length + overPart.length,
      stored: 0,
      uploaded: 0,
      alreadyStored,
      bytes: 0,
      uninjected: uninjected.length,
      storedMaps: stored(accepted),
    };
    summarise(log, summary);

    return summary;
  }

  const groups = batch(pending, limits);
  const bytes = pending.reduce((total, item) => total + item.entry.bytes, 0);
  sizeTo(bytes);
  const sent: Array<{ artifact: Artifact; entry: UploadEntry }> = [];
  let done = 0;
  let count = 0;
  let refused = 0;

  // Bodies are read here, not held from the index pass: one batch's worth of maps is in memory at
  // a time, whatever the size of the build.
  const load = (group: typeof pending): Promise<Array<{ entry: UploadEntry; body: string }>> =>
    Promise.all(group.map(async (item) => ({ entry: item.entry, body: await materialise(item.artifact, options) })));

  // A 413 is halved down to one map (SPEC 15.2); a map that still does not fit is skipped and named.
  const deliver = async (group: typeof pending): Promise<number> => {
    try {
      const result = await send(options, await load(group), limits);
      sent.push(...group);

      return result.stored;
    } catch (error) {
      if (!(error instanceof UploadError && error.status === 413 && error.code !== 'quota_exceeded')) throw error;
      if (group.length === 1) {
        refused += 1;
        warn(`WARNING: ${group[0]!.entry.name} (${mb(group[0]!.entry.bytes)}) is too large for this server, which answered 413 — skipped.`);

        return 0;
      }
      options.debug?.(`HTTP 413 for ${group.length} maps; sending them in two halves`);
      const half = Math.ceil(group.length / 2);

      return (await deliver(group.slice(0, half))) + (await deliver(group.slice(half)));
    }
  };

  try {
    const results = await pooled(
      groups,
      options.concurrency ?? limits?.concurrency ?? DEFAULT_CONCURRENCY,
      async (group) => {
        const stored = await deliver(group);
        done += 1;
        if (groups.length > 1) log(`Uploaded ${done} of ${groups.length} batches.`);

        return stored;
      },
      // The same controller the deadline aborts, so a refused batch stops the ones in flight too.
      controller,
    );

    count = results.reduce((total, stored) => total + stored, 0);
  } catch (error) {
    // Whatever did land is still on the server, and the next run will find it there. The
    // summary says how far it got before saying why it stopped.
    summarise(log, {
      ...base,
      oversized: oversized.length + overPart.length + refused,
      stored: count,
      uploaded: sent.length,
      alreadyStored,
      bytes,
      uninjected: uninjected.length,
      storedMaps: stored([...accepted.filter((item) => already.has(item.entry.sha256)), ...sent]),
    });

    throw error;
  }

  const summary: UploadSummary = {
    ...base,
    oversized: oversized.length + overPart.length + refused,
    stored: count,
    uploaded: sent.length,
    alreadyStored,
    bytes,
    uninjected: uninjected.length,
    storedMaps: stored([...accepted.filter((item) => already.has(item.entry.sha256)), ...sent]),
  };
  summarise(log, summary);

  return summary;
}

function summarise(log: (line: string) => void, summary: UploadSummary): void {
  const parts = [`${summary.uploaded} uploaded`];
  if (summary.uploaded > 0 && summary.stored < summary.uploaded) parts.push(`${summary.stored} new`);
  if (summary.alreadyStored > 0) parts.push(`${summary.alreadyStored} already stored`);
  if (summary.skipped > 0) parts.push(`${summary.skipped} without maps`);
  if (summary.empty > 0) parts.push(`${summary.empty} empty`);
  if (summary.duplicates > 0) parts.push(`${summary.duplicates} duplicate ids`);
  if (summary.invalid > 0) parts.push(`${summary.invalid} unreadable`);
  if (summary.oversized > 0) parts.push(`${summary.oversized} oversized`);

  log('');
  log(`Source maps: ${parts.join(', ')}.`);
}

function nothing(partial: {
  skipped: number;
  injected: number;
  oversized: number;
  empty: number;
  duplicates: number;
  invalid: number;
  warnings: string[];
}): UploadSummary {
  return {
    ...partial,
    stored: 0,
    uploaded: 0,
    alreadyStored: 0,
    bytes: 0,
    uninjected: 0,
    storedMaps: [],
  };
}

export interface CheckedMap {
  readonly file: string;
  readonly url: string;
  readonly debugId: string;
  readonly injected: boolean;
  readonly stored: boolean | null;
}

export async function check(
  root: string,
  options: UploadOptions & DiscoverOptions,
): Promise<{ maps: CheckedMap[]; withoutMaps: number; status: number; code: string }> {
  const { artifacts } = await discover(root, options);
  const entries: UploadEntry[] = [];
  let withoutMaps = 0;
  for (const artifact of artifacts) {
    const found = await index(artifact, options.urlPrefix, options).catch(() => undefined);
    if (found === null) withoutMaps += 1;
    else if (found !== undefined && !found.empty && !found.oversized) entries.push(found.entry);
  }

  const asked = options.key === '' || entries.length === 0 ? null : await preflight(options, entries.map((entry) => entry.sha256));
  const ok = asked !== null && asked.status >= 200 && asked.status < 300;

  return {
    maps: entries.map((entry) => ({
      file: entry.name.replace(/\.map$/, ''),
      url: normalise(entry.url),
      debugId: entry.debugId,
      injected: entry.injected,
      stored: ok ? asked.stored.has(entry.sha256) : null,
    })),
    withoutMaps,
    status: asked?.status ?? -1,
    code: asked?.code ?? '',
  };
}
