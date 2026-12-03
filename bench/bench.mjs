// pnpm build && node bench/bench.mjs — the numbers in the README's "Overhead" section.
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [, , mode, dir] = process.argv;

if (mode === 'build') {
  const { rollup } = await import('rollup');
  const { tasalioRollup } = await import('../dist/bundler/rollup.js');
  const plugins = process.argv[4] === 'with' ? [tasalioRollup({ uploadSourcemaps: false, silent: true })] : [];
  const began = performance.now();
  const bundle = await rollup({ input: join(dir, 'main.js'), plugins });
  await bundle.write({ dir: join(dir, `out-${process.argv[4]}`), format: 'es', sourcemap: true });
  console.log(JSON.stringify({ ms: performance.now() - began }));
} else if (mode === 'upload') {
  const { createServer } = await import('node:http');
  const { upload } = await import('../dist/commands/upload.js');
  const server = createServer((q, r) => { q.resume(); q.on('end', () => r.writeHead(q.url.endsWith('/check') ? 200 : 201).end('{"stored":[]}')); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const began = performance.now();
  const summary = await upload(dir, { host: `http://127.0.0.1:${server.address().port}`, key: 'k', release: 'bench', urlPrefix: '~/', dryRun: false }, () => {});
  server.close();
  console.log(JSON.stringify({ ms: performance.now() - began, uploaded: summary.uploaded, maxRssMb: process.resourceUsage().maxRSS / 1024 }));
} else {
  const self = new URL(import.meta.url).pathname;
  const run = (...args) => JSON.parse(spawnSync(process.execPath, [self, ...args], { encoding: 'utf8' }).stdout);

  const app = await mkdtemp(join(tmpdir(), 'tasalio-bench-'));
  const lines = [];
  for (let i = 0; i < 1000; i += 1) {
    await writeFile(join(app, `m${i}.js`), `export const value${i} = () => ${'Math.random() + '.repeat(50)}${i};\n`);
    lines.push(`document.addEventListener('c${i}', () => import('./m${i}.js'));`);
  }
  await writeFile(join(app, 'main.js'), lines.join('\n'));
  const times = { without: [], with: [] };
  for (let round = 0; round < 3; round += 1) for (const side of ['without', 'with']) times[side].push(run('build', app, side).ms);
  const median = (xs) => xs.sort((a, b) => a - b)[1];
  console.log(`1,000-chunk rollup build: ${median(times.without).toFixed(0)} ms without, ${median(times.with).toFixed(0)} ms with the plugin`);

  const maps = await mkdtemp(join(tmpdir(), 'tasalio-bench-maps-'));
  await mkdir(maps, { recursive: true });
  const content = 'x'.repeat(5_000_000);
  for (let i = 0; i < 100; i += 1) {
    await writeFile(join(maps, `c${i}.js`), `run(${i});\n//# sourceMappingURL=c${i}.js.map\n`);
    await writeFile(join(maps, `c${i}.js.map`), JSON.stringify({ version: 3, sources: [`c${i}.ts`], sourcesContent: [`${content}${i}`], mappings: 'AAAA' }));
  }
  const up = run('upload', maps);
  console.log(`upload of 100 maps, 500 MB: ${(up.ms / 1000).toFixed(1)} s, peak RSS ${up.maxRssMb.toFixed(0)} MB, ${up.uploaded} uploaded`);
}
