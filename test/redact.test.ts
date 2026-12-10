import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { redact } from '../src/redact.js';
import { REDACT } from '../src/redact-patterns.js';

const read = (path: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../spec/${path}`, import.meta.url), 'utf8')) as Record<string, unknown>;
const contract = read('contracts/redact-patterns.json');
// The CLI has no redactValues option, so the cases that set one have nothing to run against.
const cases = (read('fixtures/privacy.json')['cases'] as { name: string; kind: string; in: string; out: string; redactValues?: string[] }[]).filter(
  (entry) => entry.kind === 'text' && entry.redactValues === undefined,
);

describe('value patterns', () => {
  it('are the spec contract as scripts/contracts.mjs wrote it (pnpm contracts)', () => {
    expect(REDACT).toEqual({ mask: contract['mask'], minBytes: contract['minBytes'], patterns: contract['patterns'] });
  });

  it('runs the spec cases', () => {
    expect(cases.length).toBeGreaterThan(20);
  });

  for (const entry of cases) {
    it(entry.name, () => {
      expect(redact(entry.in)).toBe(entry.out);
    });
  }

  it('leaves a string under the contract\'s minimum alone', () => {
    expect(redact('pwd=abc')).toBe('pwd=abc');
  });

  it('reads a job\'s output tail in linear time, whatever it holds', () => {
    const size = 11_024;
    const hostile = ['x', 'a.b-', '7', '4242 ', '&a', 'eyJ', 'https', 'Bearer ', 'NL91', 'password', 'token.', 'x:y@', '-----BEGIN PRIVATE KEY-----'];
    const began = performance.now();
    for (const piece of hostile) redact(piece.repeat(Math.ceil(size / piece.length)));

    expect(performance.now() - began).toBeLessThan(3000);
  });
});
