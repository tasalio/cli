import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { CliError } from '../errors.js';
import { MAX_SYMBOL_FILE_BYTES, MAX_SYMBOL_FILES } from '../limits.js';
import type { Out } from '../out.js';
import { batch, mb, preflight, send, type UploadEntry, type UploadOptions } from '../upload.js';

/** Sends the `.symbols` files a Dart or Flutter build wrote with `--split-debug-info`, so address frames resolve. */
export async function uploadSymbols(paths: readonly string[], options: UploadOptions, out: Out): Promise<number> {
  const files: string[] = [];
  for (const path of paths) {
    if (!(await stat(path)).isDirectory()) files.push(path);
    else files.push(...(await readdir(path, { recursive: true })).filter((name) => name.endsWith('.symbols')).sort().map((name) => join(path, name)));
  }
  if (files.length === 0) {
    throw new CliError(`No .symbols files under ${paths.join(', ')}.`, 'failed', 'Build with flutter build … --split-debug-info=<dir>, then name that directory.');
  }

  const { limits } = await preflight(options, []);
  const items: { file: string; entry: UploadEntry }[] = [];
  for (const file of files) {
    const bytes = (await stat(file)).size;
    const most = limits?.maxSymbolFileBytes ?? MAX_SYMBOL_FILE_BYTES;
    if (bytes > most) throw new CliError(`${file} is ${mb(bytes)}, and a symbol file may be ${mb(most)}.`);
    items.push({ file, entry: { name: basename(file), url: basename(file), debugId: '', bytes, sha256: '', injected: false } });
  }

  const perRequest = limits?.maxSymbolFilesPerRequest ?? MAX_SYMBOL_FILES;
  const groups = batch(items, limits).flatMap((group) => Array.from({ length: Math.ceil(group.length / perRequest) }, (_, at) => group.slice(at * perRequest, (at + 1) * perRequest)));
  const total = { stored: 0, duplicates: 0, evicted: 0 };

  for (const group of groups) {
    const result = await send({ ...options, kind: 'symbols' }, await Promise.all(group.map(async ({ file, entry }) => ({ entry, body: await readFile(file) }))), limits);
    for (const [at, { file }] of group.entries()) {
      const artifact = result.artifacts[at];
      const stored = artifact?.stored !== false;
      out.emit({ type: 'symbols', file, debugId: artifact?.debug_id ?? '', stored });
      out.say(`${stored ? 'stored   ' : 'duplicate'}  ${artifact?.debug_id ?? ''}  ${file}`);
    }
    total.stored += result.stored;
    total.duplicates += result.duplicates;
    total.evicted += result.evicted;
  }

  out.emit({ type: 'symbols.upload', release: options.release, ...total });
  out.say(
    `Symbol files: ${total.stored} stored` +
      `${total.duplicates > 0 ? `, ${total.duplicates} already there` : ''}` +
      `${total.evicted > 0 ? `, ${total.evicted} of the release's oldest dropped` : ''}.`,
  );

  return 0;
}
