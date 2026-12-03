import { execFileSync, spawn } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('..', import.meta.url));
const spec = process.env.TASALIO_SPEC_DIR ?? join(root, '..', 'spec');
const port = 4399;
const mock = `http://127.0.0.1:${port}`;
const only = process.argv.slice(2);

const sh = (cmd, args, cwd, env = {}) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } }).toString();
const control = (path, body) => fetch(`${mock}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
const requests = async () => (await fetch(`${mock}/__requests`)).json();

sh('pnpm', ['pack', '--out', 'e2e/tasalio-cli.tgz'], root);
const server = spawn(process.execPath, [join(spec, 'mock-ingest', 'server.mjs'), String(port)], { stdio: 'ignore' });
for (let i = 0; ; i++) {
  try {
    await requests();
    break;
  } catch (error) {
    if (i > 50) throw error;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function files(dir) {
  return readdirSync(dir, { recursive: true }).map(String);
}

async function app(name) {
  const dir = join(root, 'e2e', 'apps', name);
  rmSync(join(dir, 'node_modules', '@tasalio'), { recursive: true, force: true });
  rmSync(join(dir, 'package-lock.json'), { force: true });
  sh('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], dir);

  await fetch(`${mock}/__reset`);
  // The mock answers 202 by default and does not parse multipart, so the contract's answers are scripted.
  await control('/__respond', [
    { endpoint: '/v1/sourcemaps/check', status: 200, body: { stored: [] } },
    { endpoint: '/v1/sourcemaps', status: 201, body: { stored: 2, artifacts: [] } },
  ]);
  const release = `e2e-${name}-${Date.now()}`;
  sh('npm', ['run', 'build', '--silent'], dir, { TASALIO_HOST: mock, TASALIO_CLI_KEY: 'tsl_sk_cli_e2e', TASALIO_RELEASE: release });

  const dist = join(dir, 'dist');
  const chunks = files(dist).filter((file) => file.endsWith('.js'));
  assert.ok(chunks.length >= 2, `${name}: expected a split build, got ${chunks}`);
  assert.deepEqual(files(dist).filter((file) => file.endsWith('.map')), [], `${name}: maps were not deleted after the upload`);

  const uploads = (await requests()).filter((r) => r.method === 'POST' && r.path === '/v1/sourcemaps');
  assert.equal(uploads.length, 1, `${name}: expected one upload, got ${uploads.length}`);
  const [upload] = uploads;
  assert.equal(upload.headers['x-tasalio-key'], 'tsl_sk_cli_e2e');
  assert.match(upload.headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.match(upload.body, new RegExp(`name="release"\\r\\n\\r\\n${release}\\r\\n`));
  for (const chunk of chunks) {
    const code = readFileSync(join(dist, chunk), 'utf8');
    const id = /\/\/# debugId=([0-9a-f-]{36})/.exec(code)?.[1];
    assert.ok(id, `${name}: ${chunk} has no debug id`);
    assert.ok(code.includes(`_tasalioDebugIdIdentifier="tasalio-dbid-${id}"`), `${name}: ${chunk} does not register its id`);
    assert.ok(upload.body.includes(`name="debug_ids[]"\r\n\r\n${id}\r\n`), `${name}: ${chunk}'s map went up without its id`);
    assert.ok(upload.body.includes(`${chunk.split('/').pop()}.map"`), `${name}: ${chunk}.map was not uploaded`);
  }
  console.log(`ok  ${name}: ${chunks.length} chunks stamped, maps uploaded and deleted`);

  return dir;
}

async function cron(dir) {
  const bin = join(dir, 'node_modules', '.bin', 'tasalio');
  assert.equal(sh(bin, ['--version'], dir).trim(), JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
  assert.deepEqual(JSON.parse(sh(bin, ['release', '--json'], dir, { TASALIO_RELEASE: 'web@1' })), { type: 'release', release: 'web@1', source: 'TASALIO_RELEASE' });

  await fetch(`${mock}/__reset`);
  sh(bin, ['cron', 'run', 'e2e-token', '--host', mock, '--', process.execPath, '-e', 'console.log("nightly sync ok")'], dir);
  const pings = (await requests()).filter((r) => r.path.startsWith('/v1/check-ins/'));
  assert.deepEqual(pings.map((r) => r.path), ['/v1/check-ins/e2e-token/start', '/v1/check-ins/e2e-token/0']);
  assert.ok(pings[0].query.rid && pings[0].query.rid === pings[1].query.rid, 'cron run: one run id for both pings');
  assert.match(pings[1].body, /nightly sync ok/);

  let failed = 0;
  try {
    sh(bin, ['cron', 'run', 'e2e-token', '--host', mock, '--', process.execPath, '-e', 'console.error("disk full"); process.exit(3)'], dir);
  } catch (error) {
    failed = error.status;
  }
  assert.equal(failed, 3, 'cron run keeps the job exit code');
  const last = (await requests()).at(-1);
  assert.equal(last.path, '/v1/check-ins/e2e-token/3');
  assert.match(last.body, /disk full/);
  console.log('ok  cron run: start and exit code pings with one run id and the output tail');
}

try {
  const apps = only.length > 0 ? only : ['vite', 'webpack'];
  let last;
  for (const name of apps) last = await app(name);
  await cron(last);
} finally {
  server.kill();
  rmSync(join(root, 'e2e', 'tasalio-cli.tgz'), { force: true });
}
