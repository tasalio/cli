import { createHash } from 'node:crypto';

export const REGISTRY_GLOBAL = '_tasalioDebugIds';

export const MARKER_GLOBAL = '_tasalioDebugIdIdentifier';

const MARKER_PREFIX = 'tasalio-dbid-';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isDebugId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function deriveDebugId(code: string): string {
  const hex = createHash('sha256').update(code).digest('hex').slice(0, 32);

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    // Version and variant nibbles, so it is a well-formed UUIDv4-shaped string rather than
    // something that merely looks like one.
    `4${hex.slice(13, 16)}`,
    ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16) + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join('-');
}

export function registrationSnippet(debugId: string): string {
  const id = JSON.stringify(debugId);

  return (
    // globalThis first: a bundler that rewrites `global` into a `const` makes the bare name a
    // temporal-dead-zone error here, and the catch would swallow the registration.
    `!function(){try{var e="undefined"!=typeof globalThis?globalThis:` +
    `"undefined"!=typeof window?window:` +
    `"undefined"!=typeof global?global:` +
    `"undefined"!=typeof self?self:{};` +
    `var n=(new e.Error).stack;` +
    `n&&(e.${REGISTRY_GLOBAL}=e.${REGISTRY_GLOBAL}||{},e.${REGISTRY_GLOBAL}[n]=${id},` +
    `e.${MARKER_GLOBAL}=${JSON.stringify(MARKER_PREFIX + debugId)})}catch(e){}}();`
  );
}

export function debugIdComment(debugId: string): string {
  return `//# debugId=${debugId}`;
}

const DEBUG_ID_COMMENT = /^\/\/# debugId=(.+)$/gm;
const SOURCE_MAPPING_COMMENT = /^\/\/[#@] sourceMappingURL=[^\s'"`]*[ \t]*$/gm;
const TRAILING_DEBUG_ID = /(?:^|\n)\/\/# debugId=([^\n]*)\n?(?:\/\/[#@] sourceMappingURL=[^\n]*\n?)?\s*$/;
const MARKER = /_(?:tasalio|sentry)DebugIdIdentifier\s*=\s*["'](?:tasalio|sentry)-dbid-([0-9a-fA-F-]{36})["']/g;

// The id's literal alone: what a minifier that rewrote the quotes leaves, and what survives in
// Hermes bytecode, whose string table keeps it while the comment and the map's `debugId` are gone.
const LITERAL = /(?:tasalio|sentry)-dbid-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;

/**
 * The id a chunk was stamped with: its trailing comment, the one place nothing but a stamp writes.
 * A snippet or comment anywhere else may belong to a library bundled into the chunk.
 */
export function existingDebugId(code: string): string | null {
  // Hermes bytecode keeps the id only in its string table.
  if (code.includes('\u0000')) return LITERAL.exec(code)?.[1] ?? null;
  const trailing = TRAILING_DEBUG_ID.exec(code)?.[1]?.trim();

  return isDebugId(trailing) ? trailing : null;
}

export function commentDebugId(code: string): string | null {
  let comment: RegExpExecArray | null = null;
  for (const match of code.matchAll(DEBUG_ID_COMMENT)) comment = match;

  const value = comment?.[1]?.trim();

  return value === undefined || value === '' ? null : value;
}

const LEGACY_REGISTRATION = /\._(?:tasalio|sentry)DebugIds\[[^\]]+\]\s*=\s*["']([0-9a-fA-F-]{36})["']/g;

/** Whether the chunk registers `debugId` at runtime, as opposed to some bundled library's id. */
export function hasSnippet(code: string, debugId: string): boolean {
  const id = debugId.toLowerCase();

  return [...code.matchAll(MARKER), ...code.matchAll(LEGACY_REGISTRATION)].some((match) => match[1]!.toLowerCase() === id);
}

export function snippetCount(code: string): number {
  return code.split(MARKER_GLOBAL).length - 1;
}

const DIRECTIVES_ONLY = /^(?:\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*;)+\s*$/;

export function insertionOffset(code: string): number | null {
  let offset = 0;

  if (code.startsWith('#!')) {
    const newline = code.indexOf('\n');
    if (newline === -1) return null;
    offset = newline + 1;
  }

  for (;;) {
    const rest = code.slice(offset);

    // Whitespace and comments are not statements: stepping over them cannot demote a directive.
    const skip = /^(?:\s+|\/\*[\s\S]*?\*\/|\/\/[^\n]*)/.exec(rest);
    if (skip !== null) {
      offset += skip[0].length;
      continue;
    }

    // A leading string is a directive only when it is a complete statement. `"undefined"!=typeof x`
    // and `"a"\n.trim()` are expressions, and treating either as a prologue would inject into the
    // middle of one and produce a syntax error.
    const directive = /^(?:"[^"\\\n]*"|'[^'\\\n]*')\s*;/.exec(rest);
    if (directive !== null) {
      offset += directive[0].length;
      continue;
    }

    break;
  }

  if (offset === 0 || code[offset - 1] === '\n') return offset;

  const lineStart = code.lastIndexOf('\n', offset - 1) + 1;

  return DIRECTIVES_ONLY.test(code.slice(lineStart, offset)) ? offset : null;
}

export interface Injection {
  readonly code: string;
  readonly line: number | null;
}

export function inject(code: string, debugId: string): Injection {
  let line: number | null = null;
  let result = code;

  // Idempotent per part, because the two halves genuinely arrive separately. Rollup's own
  // `output.sourcemapDebugIds` writes the comment and the map field and NO runtime registration,
  // so a chunk can carry a perfectly good id that no stack frame will ever report. Adopting that
  // id and adding only the missing snippet keeps the map that is already filed under it.
  if (!hasSnippet(result, debugId)) {
    const snippet = registrationSnippet(debugId);
    const offset = insertionOffset(result);

    if (offset === null) {
      result = `${result}\n${snippet}\n`;
    } else {
      // `"use strict";code` on one line: the snippet goes on a new line above, after a copy of the
      // directives, so it runs first, in the same mode, and only whole lines move.
      const at = result.lastIndexOf('\n', offset - 1) + 1;
      line = countNewlines(result.slice(0, at));
      result = `${result.slice(0, at)}${result.slice(at, offset)}${snippet}\n${result.slice(at)}`;
    }
  }

  return { code: setDebugIdComment(result, debugId), line };
}

export function setDebugIdComment(code: string, debugId: string): string {
  if (commentDebugId(code) === debugId) return code;

  return withComment(stripComment(code), debugIdComment(debugId));
}

function stripComment(code: string): string {
  return code.replace(/^\/\/# debugId=.*\n?/gm, '');
}

function withComment(code: string, comment: string): string {
  let mapping: RegExpExecArray | null = null;
  for (const match of code.matchAll(SOURCE_MAPPING_COMMENT)) mapping = match;

  if (mapping?.index === undefined || code.slice(mapping.index + mapping[0].length).trim() !== '') {
    return code.endsWith('\n') ? `${code}${comment}\n` : `${code}\n${comment}\n`;
  }

  return `${code.slice(0, mapping.index)}${comment}\n${code.slice(mapping.index)}`;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') count += 1;

  return count;
}

export function shiftMappings(map: Record<string, unknown>, atLine: number): Record<string, unknown> {
  if (Array.isArray(map['sections'])) {
    return {
      ...map,
      sections: map['sections'].map((section: unknown) => {
        const offset = (section as { offset?: { line?: unknown; column?: unknown } })?.offset;
        const line = typeof offset?.line === 'number' ? offset.line : null;
        if (line === null || line < atLine) return section;

        return { ...(section as object), offset: { ...offset, line: line + 1 } };
      }),
    };
  }

  if (typeof map['mappings'] !== 'string') return map;

  const groups = map['mappings'].split(';');
  groups.splice(Math.min(atLine, groups.length), 0, '');

  return { ...map, mappings: groups.join(';') };
}

export function injectIntoMap(mapJson: string, debugId: string, shiftAtLine: number | null = null): string {
  const parsed: unknown = JSON.parse(mapJson);

  // `typeof [] === 'object'`, so the array check is not redundant: without it a malformed map
  // would be spread into `{0: …, debugId: …}` and uploaded as nonsense.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('source map is not a JSON object');
  }

  const map = parsed as Record<string, unknown>;
  const shifted = shiftAtLine === null ? map : shiftMappings(map, shiftAtLine);

  return JSON.stringify({ ...shifted, debugId, debug_id: debugId });
}

export function mapDebugId(mapJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(mapJson);
    if (typeof parsed !== 'object' || parsed === null) return null;

    const record = parsed as Record<string, unknown>;
    const value = record['debugId'] ?? record['debug_id'];

    return isDebugId(value) ? value : null;
  } catch {
    return null;
  }
}
