import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { CliError } from '../errors.js';
import type { Out } from '../out.js';

interface Agent {
  readonly id: string;
  readonly label: string;
  detect(env: Env): boolean;
  readonly steps: (url: string, home: string) => Step[];
}

type Step = { run: string[]; again?: boolean } | { file: string; key: 'url' | 'serverUrl' };

interface Env {
  readonly home: string;
  readonly path: string;
}

const MARKETPLACE = 'tasalio/agent';

export const AGENTS: Agent[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    detect: (env) => onPath('claude', env),
    steps: () => [
      { run: ['claude', 'plugin', 'marketplace', 'add', MARKETPLACE], again: true },
      { run: ['claude', 'plugin', 'install', 'tasalio@tasalio'] },
    ],
  },
  {
    id: 'codex',
    label: 'Codex',
    detect: (env) => onPath('codex', env),
    steps: () => [
      { run: ['codex', 'plugin', 'marketplace', 'add', MARKETPLACE], again: true },
      { run: ['codex', 'plugin', 'add', 'tasalio@tasalio'] },
    ],
  },
  {
    id: 'cursor',
    label: 'Cursor',
    detect: (env) => existsSync(join(env.home, '.cursor')) || onPath('cursor', env),
    steps: (_, home) => [{ file: join(home, '.cursor', 'mcp.json'), key: 'url' }],
  },
  {
    id: 'vscode',
    label: 'VS Code (Copilot)',
    detect: (env) => onPath('code', env),
    steps: (url) => [{ run: ['code', '--add-mcp', JSON.stringify({ name: 'tasalio', type: 'http', url })] }],
  },
  {
    id: 'copilot',
    label: 'Copilot CLI',
    detect: (env) => onPath('copilot', env),
    steps: (url) => [{ run: ['copilot', 'mcp', 'add', '--transport', 'http', 'tasalio', url] }],
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    detect: (env) => existsSync(join(env.home, '.codeium', 'windsurf')),
    steps: (_, home) => [{ file: join(home, '.codeium', 'windsurf', 'mcp_config.json'), key: 'serverUrl' }],
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    detect: (env) => existsSync(join(env.home, '.gemini')) || onPath('agy', env),
    steps: (_, home) => [{ file: join(home, '.gemini', 'config', 'mcp_config.json'), key: 'serverUrl' }],
  },
];

function onPath(command: string, env: Env): boolean {
  const names = process.platform === 'win32' ? [`${command}.cmd`, `${command}.exe`] : [command];

  return env.path.split(delimiter).some((dir) => dir !== '' && names.some((name) => existsSync(join(dir, name))));
}

async function addServer(file: string, key: 'url' | 'serverUrl', url: string): Promise<void> {
  let config: { mcpServers?: Record<string, unknown> } = {};
  try {
    config = JSON.parse(await readFile(file, 'utf8')) as typeof config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new CliError(`${file} is not JSON; add Tasalio by hand.`);
  }
  config.mcpServers = { ...config.mcpServers, tasalio: { [key]: url } };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
}

const MANIFESTS = ['package.json', 'composer.json', 'requirements.txt', 'pyproject.toml', 'Gemfile', 'go.mod', 'Cargo.toml', 'pubspec.yaml'];

export async function setupPrompt(dir: string): Promise<string> {
  const texts = await Promise.all(MANIFESTS.map((name) => readFile(join(dir, name), 'utf8').catch(() => '')));

  return texts.some((text) => /sentry/i.test(text))
    ? 'Move this project from Sentry to Tasalio: keep the Sentry SDK, point its DSN at Tasalio, then check the first error arrives.'
    : 'Set up Tasalio in this project, then check the first event and error arrive.';
}

export async function installAgents(
  names: readonly string[],
  options: { url: string; dryRun: boolean; out: Out; env: NodeJS.ProcessEnv },
): Promise<number> {
  const env: Env = { home: options.env.HOME ?? homedir(), path: options.env.PATH ?? '' };
  const unknown = names.filter((name) => !AGENTS.some((agent) => agent.id === name));
  if (unknown.length > 0) throw new CliError(`Unknown agent ${unknown.join(', ')}. Known: ${AGENTS.map((a) => a.id).join(', ')}.`, 'usage');

  const chosen = names.length > 0 ? AGENTS.filter((agent) => names.includes(agent.id)) : AGENTS.filter((agent) => agent.detect(env));
  if (chosen.length === 0) {
    options.out.emit({ type: 'agent', id: null, installed: false });
    options.out.say('Found no coding agent on this machine. Any MCP client can add the server:');
    options.out.say(`  npx add-mcp "${options.url}" -g`);

    return 0;
  }

  let failed = 0;
  for (const agent of chosen) {
    const done: string[] = [];
    let error: string | null = null;
    for (const step of agent.steps(options.url, env.home)) {
      const what = 'run' in step ? step.run.join(' ') : `add tasalio to ${step.file}`;
      done.push(what);
      if (options.dryRun) continue;
      if ('file' in step) {
        await addServer(step.file, step.key, options.url).catch((e: unknown) => (error = e instanceof Error ? e.message : String(e)));
      } else {
        const result = spawnSync(step.run[0]!, step.run.slice(1), { encoding: 'utf8', env: options.env });
        // A marketplace that is already added fails the add; the install after it still works.
        if (result.status !== 0 && step.again !== true) error = `${what} failed: ${(result.stderr || result.error?.message || '').trim().split('\n').at(-1)}`;
      }
      if (error !== null) break;
    }
    if (error !== null) failed += 1;
    options.out.emit({ type: 'agent', id: agent.id, installed: error === null && !options.dryRun, dryRun: options.dryRun, steps: done, error });
    options.out.say(`${agent.label.padEnd(18)} ${error ?? (options.dryRun ? `would ${done.join('; ')}` : 'installed')}`);
  }
  if (!options.dryRun && failed < chosen.length) {
    const prompt = await setupPrompt(process.cwd());
    const cli = chosen.find((agent) => agent.id === 'claude-code' || agent.id === 'codex');
    options.out.say('');
    options.out.say(
      cli
        ? `Start ${cli.label} here and sign in to Tasalio when it asks:\n  ${cli.id === 'codex' ? 'codex' : 'claude'} "${prompt}"`
        : `Restart the agent, sign in to Tasalio when it asks, then ask it: "${prompt}"`,
    );
  }

  return failed === 0 ? 0 : 1;
}
