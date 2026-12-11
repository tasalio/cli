import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

import {
  commentDebugId,
  deriveDebugId,
  existingDebugId,
  hasSnippet,
  inject as injectCode,
  injectIntoMap,
  mapDebugId,
  snippetCount,
} from '../debug-id.js';
import { allFiles, discover, isEmptyMap, type DiscoverOptions } from '../discover.js';
import { MAX_READ_BYTES } from '../limits.js';

export interface InjectResult {
  readonly injected: number;
  readonly skipped: number;
  readonly adopted: number;
  readonly repaired: number;
  readonly withoutMaps: number;
  readonly empty: number;
  readonly invalid: number;
  readonly warnings: string[];
}

export async function inject(
  root: string,
  log: (line: string) => void,
  options: DiscoverOptions = {},
): Promise<InjectResult> {
  const { artifacts, warnings } = await discover(root, options);
  let injected = 0;
  let skipped = 0;
  let adopted = 0;
  let repaired = 0;
  let withoutMaps = 0;
  let empty = 0;
  let invalid = 0;

  for (const artifact of artifacts) {
    if (artifact.map === null) {
      withoutMaps += 1;
      continue;
    }

    const read = await Promise.all([readChunk(artifact.file), readSized(artifact.map)]).catch((error: unknown) => error);
    const [code, rawMap] = Array.isArray(read) ? read : [null, ''];
    // Checked before the chunk is touched: writing a snippet into a chunk whose map cannot take
    // the matching shift leaves the two out of step.
    const problem = Array.isArray(read) ? (mapDebugId(rawMap) === null && !isJsonObject(rawMap) ? 'not a JSON object' : null) : message(read);
    if (problem !== null) {
      invalid += 1;
      warnings.push(`${artifact.relative}: its source map could not be read (${problem}), so it was left alone.`);
      continue;
    }

    if (isEmptyMap(rawMap)) {
      empty += 1;
      continue;
    }
    // Bytecode (Hermes) is never edited; its id is read from its strings at upload.
    if (code === null) continue;

    const fromChunk = existingDebugId(code);
    const fromMap = mapDebugId(rawMap);
    // Derived from the code BEFORE injection, so it stays stable across repeated runs: hashing
    // the injected output would give a different id every time.
    const debugId = fromChunk ?? fromMap ?? deriveDebugId(code);

    const complete = hasSnippet(code, debugId) && commentDebugId(code) === debugId;
    if (complete && fromMap === debugId) {
      skipped += 1;
      continue;
    }

    const injection = injectCode(code, debugId);

    // Both prepared before either is written, and each replaced whole: an interrupted run never
    // leaves a chunk whose map no longer lines up.
    const map = fromMap !== debugId || injection.line !== null ? injectIntoMap(rawMap, debugId, injection.line) : null;
    if (injection.code !== code) await replace(artifact.file, injection.code);
    if (map !== null) await replace(artifact.map, map);

    if (complete) {
      // The chunk was fine; its map was filed under something else, or nothing.
      repaired += 1;
    } else {
      injected += 1;
      if (fromChunk === null && fromMap !== null) adopted += 1;
    }

    log(`  ${artifact.relative}  ${debugId}`);
  }

  if (injected > 0) {
    // Hashes taken of the chunks before this run are now stale, and a stale hash blocks the file.
    for (const file of await allFiles(root).catch(() => [])) {
      const stale =
        basename(file) === 'ngsw.json' ? 'Angular\'s service worker' : file.endsWith('.html') && /\sintegrity=/.test(await readFile(file, 'utf8').catch(() => '')) ? 'subresource integrity' : null;
      if (stale !== null) warnings.push(`${file} holds ${stale} hashes taken before the chunks were stamped; stamp in the bundler with a plugin, or regenerate it after this.`);
    }
  }

  return { injected, skipped, adopted, repaired, withoutMaps, empty, invalid, warnings };
}

/** The chunk as text, or null for bytecode; a chunk that is not valid UTF-8 would be corrupted by rewriting it. */
async function readChunk(path: string): Promise<string | null> {
  const bytes = await readFile(path);
  if (bytes.includes(0)) return null;

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('the chunk itself is not valid UTF-8');
  }
}

async function replace(path: string, text: string): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, text, 'utf8');
  await rename(temp, path);
}

async function readSized(path: string): Promise<string> {
  const { size } = await stat(path);
  if (size > MAX_READ_BYTES) throw new Error(`${(size / 1_048_576).toFixed(1)} MB is more than a map may be`);

  return readFile(path, 'utf8');
}

function isJsonObject(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);

    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface AuditEntry {
  readonly relative: string;
  readonly chunkId: string | null;
  readonly mapId: string | null;
  readonly registered: boolean;
  readonly snippets: number;
  readonly empty: boolean;
  readonly hasSourcesContent: boolean;
}

export interface AuditResult {
  readonly entries: readonly AuditEntry[];
  readonly injected: number;
  readonly notInjected: number;
  readonly mismatched: number;
  readonly unregistered: number;
  readonly withoutMaps: number;
  readonly warnings: string[];
}

export async function audit(root: string, options: DiscoverOptions = {}): Promise<AuditResult> {
  const { artifacts, warnings } = await discover(root, options);
  const entries: AuditEntry[] = [];
  let withoutMaps = 0;

  for (const artifact of artifacts) {
    if (artifact.map === null) {
      withoutMaps += 1;
      continue;
    }

    const read = await Promise.all([readFile(artifact.file, 'utf8'), readSized(artifact.map)]).catch((error: unknown) => {
      warnings.push(`${artifact.relative}: ${message(error)}`);

      return null;
    });
    if (read === null) continue;
    const [code, rawMap] = read;

    let hasSourcesContent = false;
    try {
      const map: unknown = JSON.parse(rawMap);
      const content = (map as Record<string, unknown> | null)?.['sourcesContent'];
      hasSourcesContent = Array.isArray(content) && content.some((entry) => typeof entry === 'string');
    } catch {
      // Not JSON: treated as carrying no id and no sources, which the counts then report.
    }

    const chunkId = existingDebugId(code);
    entries.push({
      relative: artifact.relative,
      chunkId,
      mapId: mapDebugId(rawMap),
      registered: chunkId !== null && hasSnippet(code, chunkId),
      snippets: snippetCount(code),
      empty: isEmptyMap(rawMap),
      hasSourcesContent,
    });
  }

  const injected = entries.filter((entry) => entry.chunkId !== null).length;
  const mismatched = entries.filter((entry) => entry.chunkId !== null && entry.mapId !== entry.chunkId).length;
  const unregistered = entries.filter((entry) => entry.chunkId !== null && !entry.registered).length;

  return {
    entries,
    injected,
    notInjected: entries.length - injected,
    mismatched,
    unregistered,
    withoutMaps,
    warnings,
  };
}
