import { createRequire } from 'node:module';
import { join } from 'node:path';

import { deriveDebugId, registrationSnippet, setDebugIdComment } from '../debug-id.js';

/** Same width as a debug id, so swapping it in moves no column of the map. */
const PLACEHOLDER = 'tasalio0-dbid-4000-8000-placeholder0';
const PRELUDE = '__prelude__';

type Serializer = (entryPoint: string, preModules: readonly Module[], graph: Graph, options: Record<string, unknown>) => unknown;

interface Module {
  path: string;
  [key: string]: unknown;
}

interface Graph {
  transformOptions?: { hot?: boolean; dev?: boolean };
  dependencies: Map<string, Module>;
}

interface MetroConfig {
  serializer?: { customSerializer?: Serializer | null; [key: string]: unknown };
  [key: string]: unknown;
}

/**
 * Wraps metro.config.js so every release bundle carries a debug id: a premodule registers it at
 * run time, the bundle ends with `//# debugId=`, and the map has `debugId`. Dev and hot builds are
 * left alone, and so is output that is not one bundle (Expo's static web export).
 *
 * ```js
 * const { withTasalioMetro } = require('@tasalio/cli/metro');
 * module.exports = withTasalioMetro(getDefaultConfig(__dirname));
 * ```
 */
export function withTasalioMetro<C>(config: C): C {
  const metro = config as MetroConfig;

  return { ...metro, serializer: { ...metro.serializer, customSerializer: tasalioSerializer(metro.serializer?.customSerializer ?? undefined) } } as C;
}

export function tasalioSerializer(inner: Serializer = defaultSerializer()): Serializer {
  return async (entryPoint, preModules, graph, options) => {
    if (graph.transformOptions?.hot === true || graph.transformOptions?.dev === true) return inner(entryPoint, preModules, graph, options);

    const premodules = withPremodule(preModules);
    const result = await inner(entryPoint, premodules, graph, options);
    // Expo's static export hands back its artifacts as JSON; that is not one bundle to stamp.
    if (typeof result === 'string' && /^\s*[[{]/.test(result)) return result;
    // For a bare string Metro builds the map from its own premodules, which lack ours: one line out.
    const bundle = typeof result === 'string' ? { code: result, map: sourceMap(premodules, graph, options) } : (result as { code?: unknown; map?: unknown } | null);
    if (bundle === null || typeof bundle !== 'object' || Array.isArray(result) || typeof bundle.code !== 'string' || !bundle.code.includes(PLACEHOLDER)) {
      return result;
    }

    const debugId = deriveDebugId(bundle.code);
    const code = setDebugIdComment(bundle.code.split(PLACEHOLDER).join(debugId), debugId);
    if (typeof bundle.map !== 'string') return { ...bundle, code };

    return { ...bundle, code, map: JSON.stringify({ ...(JSON.parse(bundle.map.split(PLACEHOLDER).join(debugId)) as object), debugId }) };
  };
}

function withPremodule(preModules: readonly Module[]): Module[] {
  const code = registrationSnippet(PLACEHOLDER);
  const premodule: Module = {
    path: '__tasalio_debug_id__',
    dependencies: new Map(),
    inverseDependencies: new Set(),
    getSource: () => Buffer.from(code),
    output: [{ type: 'js/script/virtual', data: { code, lineCount: 1, map: [] } }],
  };
  // The prelude defines what every later module needs, so it stays first.
  const at = preModules[0]?.path === PRELUDE ? 1 : 0;

  return [...preModules.slice(0, at), premodule, ...preModules.slice(at)];
}

type Fn = (...args: unknown[]) => unknown;

/** A Metro internal, from the app's install. */
function metro(name: string): Fn {
  const require = createRequire(join(process.cwd(), 'package.json'));
  for (const base of ['metro/private', 'metro/src']) {
    try {
      const found = require(`${base}/${name}`) as Record<string, unknown>;
      const own = name.split('/').pop()!;

      return (found['default'] ?? found[own] ?? found) as Fn;
    } catch {
      // Metro 0.83 moved its internals under `private`.
    }
  }
  throw new Error(`Metro's ${name} was not found from ${process.cwd()}; run the build from the app's folder.`);
}

function sourceMap(preModules: readonly Module[], graph: Graph, options: Record<string, unknown>): string {
  const moduleId = options['createModuleId'] as (path: string) => number;
  const modules = [...graph.dependencies.values()].sort((a, b) => moduleId(a.path) - moduleId(b.path));

  return metro('DeltaBundler/Serializers/sourceMapString')([...preModules, ...modules], {
    excludeSource: options['excludeSource'],
    processModuleFilter: options['processModuleFilter'],
    shouldAddToIgnoreList: options['shouldAddToIgnoreList'],
  }) as string;
}

/** Metro's own serializer, as `metro` exports it. */
function defaultSerializer(): Serializer {
  return (entryPoint, preModules, graph, options) => {
    const { code } = metro('lib/bundleToString')(metro('DeltaBundler/Serializers/baseJSBundle')(entryPoint, preModules, graph, options)) as { code: string };

    return { code, map: sourceMap(preModules, graph, options) };
  };
}
