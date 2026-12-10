import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { describe, expect, it } from 'vitest';

import { checkIn, withHeartbeat, type CheckInOptions, type Signal } from '../src/heartbeat.js';

interface Step {
  do: string;
  args?: unknown[];
  steps?: Step[];
  returns?: unknown;
  throws?: string;
}
interface Scenario {
  name: string;
  capability: string;
  options?: { key?: string; environment?: string; heartbeats?: boolean };
  respond?: { status: number; body?: unknown; headers?: Record<string, string>; endpoint?: string }[];
  steps: Step[];
  expect: { sent?: Record<string, unknown>[]; notSent?: Record<string, unknown>[]; neverSent?: string[]; requests?: Record<string, number>; logged?: string[] };
}

const manifest = JSON.parse(readFileSync(new URL('../tasalio-spec.json', import.meta.url), 'utf8')) as {
  capabilities: string[];
  skipped: Record<string, string>;
};
const files = ['heartbeats', 'scenarios', 'consent', 'config', 'hostile', 'otlp', 'redaction', 'replay', 'responses', 'sampling', 'stacks', 'traits'];
const scenarios = files.flatMap((file) => {
  const parsed = JSON.parse(readFileSync(new URL(`../spec/fixtures/${file}.json`, import.meta.url), 'utf8')) as {
    scenarios?: Scenario[];
  };

  return parsed.scenarios ?? [];
});
const applicable = scenarios.filter((s) => manifest.capabilities.includes(s.capability));
const mine = applicable.filter((s) => !(s.name in manifest.skipped));

async function ingest(respond: Scenario['respond'] = []) {
  const items: Record<string, Record<string, unknown>>[] = [];
  const paths: string[] = [];
  const bodies: string[] = [];
  const queue = [...respond];
  const server: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://x');
      const [, , , token, signal = ''] = url.pathname.split('/');
      paths.push(url.pathname);
      bodies.push(body);
      items.push(
        token === undefined
          ? { checkIn: JSON.parse(body) as Record<string, unknown> }
          : { ping: { token, signal, rid: url.searchParams.get('rid') ?? '', body, authorization: request.headers.authorization ?? null } },
      );
      const at = queue.findIndex((r) => r.endpoint === undefined || r.endpoint === url.pathname);
      const reply = at === -1 ? { status: 200, body: { ok: true } } : queue.splice(at, 1)[0]!;
      response.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    host: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    items,
    paths,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const repeated = (value: unknown): unknown => (typeof value === 'string' ? value.replace(/repeat\((.),(\d+)\)/g, (_, char: string, times: string) => char.repeat(Number(times))) : value);

async function perform(steps: Step[], options: CheckInOptions): Promise<unknown> {
  for (const step of steps) {
    if (step.do === 'value') return step.args?.[0];
    if (step.do === 'throw') throw new Error(String(step.args?.[0]));
    // Every ping is awaited when it is made, so there is nothing queued to flush.
    if (step.do === 'flush') continue;

    const given = (at: number): Record<string, unknown> => Object.fromEntries(Object.entries((step.args?.[at] ?? {}) as Record<string, unknown>).map(([key, value]) => [key, repeated(value)]));
    let call: Promise<unknown>;
    if (step.do === 'withHeartbeat') {
      call = withHeartbeat(String(step.args![0]), () => perform(step.steps ?? [], options), { ...options, ...given(1) });
    } else if (step.do === 'checkIn') {
      call = checkIn(String(step.args![0]), step.args![1] as Signal, { ...options, ...given(2) });
    } else {
      throw new Error(`unknown step ${step.do}`);
    }

    if (step.throws !== undefined) {
      await expect(call).rejects.toThrow(step.throws);
    } else {
      const value = await call;
      if ('returns' in step) expect(value).toEqual(step.returns);
    }
  }

  return undefined;
}

function matches(item: unknown, want: unknown): boolean {
  if (want === null) return item === undefined || item === null || item === '';
  if (want === 'any') return item !== undefined && item !== null && item !== '';
  if (typeof want === 'object' && 'contains' in want) return typeof item === 'string' && item.includes(String(want.contains));
  if (typeof want === 'object' && 'pattern' in want) return typeof item === 'string' && new RegExp(String(want.pattern)).test(item);
  if (typeof want === 'object') {
    return Object.entries(want).every(([key, value]) => matches((item as Record<string, unknown> | undefined)?.[key], value));
  }

  return item === want;
}

describe('spec fixtures', () => {
  it('runs at least one case', () => {
    expect(mine.length).toBeGreaterThan(0);
  });

  it('skips only cases the spec has', () => {
    expect(Object.keys(manifest.skipped).filter((name) => !applicable.some((s) => s.name === name))).toEqual([]);
  });

  for (const scenario of mine) {
    it(scenario.name, async () => {
      const server = await ingest(scenario.respond);
      const logged: string[] = [];
      try {
        await perform(scenario.steps, {
          host: server.host,
          key: 'tsl_sk_test',
          environment: 'production',
          ...scenario.options,
          env: {},
          warn: () => logged.push('warn'),
          error: () => logged.push('error'),
          sleep: async () => {},
        });
      } finally {
        await server.close();
      }

      // The CLI sends no errors, so `errorCount` has nothing to count.
      const remembered = new Map<string, unknown>();
      let from = 0;
      for (const entry of scenario.expect.sent ?? []) {
        const { capture, same, ...shape } = entry as {
          capture?: Record<string, string>;
          same?: Record<string, string>;
        } & Record<string, unknown>;
        const at = server.items.findIndex((item, index) => index >= from && matches(item, shape));
        expect(at, JSON.stringify(entry)).not.toBe(-1);
        from = at + 1;
        const fields = Object.values(server.items[at]!)[0]!;
        for (const [field, label] of Object.entries(capture ?? {})) {
          expect(fields[field]).toBeTruthy();
          remembered.set(label, fields[field]);
        }
        for (const [field, label] of Object.entries(same ?? {})) expect(fields[field]).toBe(remembered.get(label));
      }
      for (const entry of scenario.expect.notSent ?? []) expect(server.items.filter((item) => matches(item, entry)), JSON.stringify(entry)).toEqual([]);
      for (const secret of scenario.expect.neverSent ?? []) expect(server.bodies.join('\n')).not.toContain(secret);
      for (const [endpoint, count] of Object.entries(scenario.expect.requests ?? {})) expect(server.paths.filter((path) => path === endpoint), endpoint).toHaveLength(count);
      for (const level of scenario.expect.logged ?? []) expect(logged).toContain(level);
    });
  }
});
