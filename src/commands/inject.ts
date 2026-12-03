import { readFile, writeFile } from 'node:fs/promises';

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
import { discover, isEmptyMap, type DiscoverOptions } from '../discover.js';

export interface InjectResult {
  readonly injected: number;
  readonly skipped: number;
  readonly adopted: number;
  readonly repaired: number;
  readonly withoutMaps: number;
  readonly empty: number;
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

  for (const artifact of artifacts) {
    if (artifact.map === null) {
      withoutMaps += 1;
      continue;
    }

    const code = await readFile(artifact.file, 'utf8');
    const rawMap = await readFile(artifact.map, 'utf8');

    if (isEmptyMap(rawMap)) {
      empty += 1;
      continue;
    }

    const fromChunk = existingDebugId(code);
    const fromMap = mapDebugId(rawMap);
    // Derived from the code BEFORE injection, so it stays stable across repeated runs: hashing
    // the injected output would give a different id every time.
    const debugId = fromChunk ?? fromMap ?? deriveDebugId(code);

    const complete = hasSnippet(code) && commentDebugId(code) === debugId;
    if (complete && fromMap === debugId) {
      skipped += 1;
      continue;
    }

    const injection = injectCode(code, debugId);

    if (injection.code !== code) {
      await writeFile(artifact.file, injection.code, 'utf8');
    }
    if (fromMap !== debugId || injection.line !== null) {
      await writeFile(artifact.map, injectIntoMap(rawMap, debugId, injection.line), 'utf8');
    }

    if (complete) {
      // The chunk was fine; its map was filed under something else, or nothing.
      repaired += 1;
    } else {
      injected += 1;
      if (fromChunk === null && fromMap !== null) adopted += 1;
    }

    log(`  ${artifact.relative}  ${debugId}`);
  }

  return { injected, skipped, adopted, repaired, withoutMaps, empty, warnings };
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

    const code = await readFile(artifact.file, 'utf8');
    const rawMap = await readFile(artifact.map, 'utf8');

    let hasSourcesContent = false;
    try {
      const map: unknown = JSON.parse(rawMap);
      const content = (map as Record<string, unknown> | null)?.['sourcesContent'];
      hasSourcesContent = Array.isArray(content) && content.some((entry) => typeof entry === 'string');
    } catch {
      // Not JSON: treated as carrying no id and no sources, which the counts then report.
    }

    entries.push({
      relative: artifact.relative,
      chunkId: existingDebugId(code),
      mapId: mapDebugId(rawMap),
      registered: hasSnippet(code),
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
