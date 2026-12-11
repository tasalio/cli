import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { tasalioSerializer, withTasalioMetro } from '../src/bundler/metro.js';
import { existingDebugId, REGISTRY_GLOBAL } from '../src/debug-id.js';

const graph = (hot = false) => ({ transformOptions: { hot, dev: false }, dependencies: new Map() });
const prelude = { path: '__prelude__' };

/** Stands in for Metro's serializer: one line per premodule, then the app. */
const fake = (seen: string[][] = []) => async (_entry: string, pre: readonly { path: string; output?: unknown }[]) => {
  seen.push(pre.map((m) => m.path));
  const lines = pre.map((m) => (m.output as Array<{ data: { code: string } }> | undefined)?.[0]?.data.code ?? `/* ${m.path} */`);

  return { code: `${lines.join('\n')}\nrunApp();\n//# sourceMappingURL=index.bundle.map\n`, map: '{"version":3,"sources":["App.tsx"],"mappings":";;AAAA"}' };
};

describe('the Metro serializer', () => {
  it('registers a debug id right after the prelude, and files the map under it', async () => {
    const seen: string[][] = [];
    const out = (await tasalioSerializer(fake(seen))('index.js', [prelude, { path: 'polyfill' }], graph(), {})) as { code: string; map: string };
    const id = existingDebugId(out.code);

    expect(seen[0]).toEqual(['__prelude__', '__tasalio_debug_id__', 'polyfill']);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    expect(out.code.split('\n')[1]).toContain(REGISTRY_GLOBAL);
    expect(out.code).not.toContain('placeholder');
    expect(out.code.trimEnd().endsWith(`//# debugId=${id}\n//# sourceMappingURL=index.bundle.map`)).toBe(true);
    expect(JSON.parse(out.map)).toMatchObject({ debugId: id, mappings: ';;AAAA' });
  });

  it('maps the premodule too when the serializer returns a bare string', async () => {
    const app = await mkdtemp(join(tmpdir(), 'tasalio-metro-'));
    const serializers = join(app, 'node_modules/metro/src/DeltaBundler/Serializers');
    await mkdir(serializers, { recursive: true });
    await writeFile(join(app, 'package.json'), '{}');
    await writeFile(join(serializers, 'sourceMapString.js'), 'module.exports = (modules) => JSON.stringify({ version: 3, sources: modules.map((m) => m.path), mappings: "" });');
    const cwd = process.cwd();
    process.chdir(app);
    try {
      const out = (await tasalioSerializer(async (...args) => ((await fake()(...args)) as { code: string }).code)('i', [prelude], graph(), { createModuleId: () => 0 })) as { code: string; map: string };

      expect(JSON.parse(out.map)).toMatchObject({ sources: ['__prelude__', '__tasalio_debug_id__'], debugId: existingDebugId(out.code) });
    } finally {
      process.chdir(cwd);
    }
  });

  it('gives the same bundle the same id', async () => {
    const a = (await tasalioSerializer(fake())('i', [prelude], graph(), {})) as { code: string };
    const b = (await tasalioSerializer(fake())('i', [prelude], graph(), {})) as { code: string };

    expect(existingDebugId(a.code)).toBe(existingDebugId(b.code));
  });

  it('leaves hot builds and Expo\'s static JSON output alone', async () => {
    const seen: string[][] = [];
    await tasalioSerializer(fake(seen))('i', [prelude], graph(true), {});
    expect(seen[0]).toEqual(['__prelude__']);

    const json = '[{"type":"js","source":"tasalio0-dbid-4000-8000-placeholder0"}]';
    expect(await tasalioSerializer(async () => json)('i', [], graph(), {})).toBe(json);
  });

  it('wraps the serializer a config already has, and keeps the rest', () => {
    const inner = async () => 'x';
    const config = withTasalioMetro({ resolver: { a: 1 }, serializer: { customSerializer: inner, other: true } });

    expect(config.resolver).toEqual({ a: 1 });
    expect(config.serializer.other).toBe(true);
    expect(config.serializer.customSerializer).not.toBe(inner);
  });
});
