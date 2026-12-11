import { open, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { matches } from './glob.js';

export interface Artifact {
  readonly file: string;
  readonly map: string | null;
  readonly relative: string;
}

export interface Discovery {
  readonly artifacts: Artifact[];
  readonly warnings: string[];
}

// Entry names, matched against a single directory name. A path such as `.next/cache` would never
// match anything here, because a directory entry is never a path.
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', 'coverage', 'cache']);

export const DEFAULT_EXTENSIONS = ['js', 'cjs', 'mjs'];

export interface DiscoverOptions {
  readonly ignore?: readonly string[];
  readonly extensions?: readonly string[];
}

const SOURCE_MAPPING_COMMENT = /^\/\/[#@] sourceMappingURL=(.*)$/gm;

const TAIL_BYTES = 65_536;

export async function discover(given: string, options: DiscoverOptions = {}): Promise<Discovery> {
  // Absolute, or a relative root's files never equal the absolute map paths `locate` resolves.
  const root = resolve(given);
  const warnings: string[] = [];
  const files = await walk(root, new Set());
  const script = extensionMatcher(options.extensions);
  const ignore = options.ignore ?? [];

  const scripts = files
    .filter((file) => script.test(file))
    .filter((file) => !matches(relative(root, file).split(sep).join('/'), ignore))
    .sort((a, b) => a.localeCompare(b));
  const present = new Set(files);

  const resolved: Array<{ file: string; map: string | null; explicit: boolean }> = [];
  for (const file of scripts) {
    resolved.push(await locate(file, present, warnings));
  }

  return { artifacts: assign(resolved, root, warnings), warnings };
}

async function locate(
  file: string,
  present: ReadonlySet<string>,
  warnings: string[],
): Promise<{ file: string; map: string | null; explicit: boolean }> {
  const referenced = await reference(file);

  if (referenced !== null) {
    if (referenced.startsWith('data:')) {
      // Decoding it would mean rewriting the chunk to carry a map we then upload separately, for a
      // configuration that has already chosen to ship its map to users.
      warnings.push(`${file} has an inline source map; inline maps are not uploaded.`);

      return { file, map: null, explicit: false };
    }

    // A remote or protocol-relative URL names something on a CDN, not on this disk. Joining it to
    // the chunk's directory produced paths like `dist/https:/cdn.example.com/app.js.map`.
    if (!/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(referenced)) {
      const target = clean(referenced);
      const candidate = isAbsolute(target) ? target : resolve(dirname(file), target);

      if (present.has(candidate)) return { file, map: candidate, explicit: true };
    }
  }

  const sibling = `${file}.map`;

  return { file, map: present.has(sibling) ? sibling : null, explicit: false };
}

function clean(url: string): string {
  const bare = (url.split('#')[0] ?? '').split('?')[0] ?? '';

  try {
    return decodeURIComponent(bare);
  } catch {
    return bare;
  }
}

async function reference(file: string): Promise<string | null> {
  let tail: string;
  try {
    const handle = await open(file, 'r');
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, Math.max(0, size - length));
      tail = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }

  let last: RegExpExecArray | null = null;
  for (const match of tail.matchAll(SOURCE_MAPPING_COMMENT)) last = match;

  const url = last?.[1]?.trim();

  return url === undefined || url === '' ? null : url;
}

function assign(
  resolved: ReadonlyArray<{ file: string; map: string | null; explicit: boolean }>,
  root: string,
  warnings: string[],
): Artifact[] {
  const claimants = new Map<string, Array<{ file: string; explicit: boolean }>>();
  for (const entry of resolved) {
    if (entry.map === null) continue;
    const list = claimants.get(entry.map) ?? [];
    list.push({ file: entry.file, explicit: entry.explicit });
    claimants.set(entry.map, list);
  }

  const owner = new Map<string, string | null>();
  for (const [map, list] of claimants) {
    if (list.length === 1) {
      owner.set(map, list[0]!.file);
      continue;
    }

    const explicit = list.filter((entry) => entry.explicit);
    if (explicit.length === 1) {
      owner.set(map, explicit[0]!.file);
      warnings.push(
        `${map} is claimed by ${list.length} chunks; using the one that references it (${explicit[0]!.file}).`,
      );
      continue;
    }

    owner.set(map, null);
    warnings.push(
      `${map} is claimed by ${list.length} chunks and none of them names it; leaving all of them without a map.`,
    );
  }

  return resolved.map((entry) => ({
    file: entry.file,
    map: entry.map !== null && owner.get(entry.map) === entry.file ? entry.map : null,
    // Always forward slashes: a URL is not a Windows path.
    relative: relative(root, entry.file).split(sep).join('/'),
  }));
}

async function walk(directory: string, seen: Set<string>): Promise<string[]> {
  const real = await realpath(directory).catch(() => directory);
  if (seen.has(real)) return [];
  seen.add(real);

  const entries = await readdir(directory, { withFileTypes: true });
  const found: string[] = [];

  for (const entry of entries) {
    const path = join(directory, entry.name);
    let isDirectory = entry.isDirectory();
    let isFile = entry.isFile();

    if (entry.isSymbolicLink()) {
      // `readdir` reports the link, never its target, so a symlinked chunk is neither a file nor a
      // directory here and was silently dropped from every build that used one.
      const target = await stat(path).catch(() => null);
      if (target === null) continue;
      isDirectory = target.isDirectory();
      isFile = target.isFile();
    }

    if (isDirectory) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      found.push(...(await walk(path, seen)));
      continue;
    }

    if (isFile) found.push(path);
  }

  return found;
}

export async function allFiles(root: string): Promise<string[]> {
  return walk(root, new Set());
}

function extensionMatcher(extensions: readonly string[] = DEFAULT_EXTENSIONS): RegExp {
  const cleaned = extensions
    .map((extension) => extension.trim().replace(/^\./, ''))
    .filter((extension) => extension !== '')
    .map((extension) => extension.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  if (cleaned.length === 0) return new RegExp(`\\.(?:${DEFAULT_EXTENSIONS.join('|')})$`);

  return new RegExp(`\\.(?:${cleaned.join('|')})$`);
}

export function isEmptyMap(mapJson: string): boolean {
  try {
    const parsed: unknown = JSON.parse(mapJson);
    if (typeof parsed !== 'object' || parsed === null) return false;

    const map = parsed as Record<string, unknown>;
    if (Array.isArray(map['sections'])) return map['sections'].length === 0;

    const mappings = map['mappings'];
    const sources = map['sources'];

    return (
      (typeof mappings !== 'string' || mappings === '') && (!Array.isArray(sources) || sources.length === 0)
    );
  } catch {
    return false;
  }
}
