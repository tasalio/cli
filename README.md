<!-- tasalio:header -->
<p align="center">
  <a href="https://tasalio.com" target="_blank">
    <picture>
      <source srcset=".github/readme/logo-white.svg" media="(prefers-color-scheme: dark)" />
      <img src=".github/readme/logo.svg" alt="Tasalio" width="260" />
    </picture>
  </a>
</p>
<p align="center">Your whole product, run from your coding agent.</p>
<p align="center">
  <a href="https://github.com/tasalio/cli/actions/workflows/ci.yml"><img src="https://github.com/tasalio/cli/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0E9F5B" alt="MIT licence" /></a>
</p>

# What's Tasalio?

Tasalio is error tracking, session replay, logs, traces, product and web analytics, and uptime checks in one place, built for your coding agent to read and act on. Claude Code, Cursor or Codex connects to the [Tasalio MCP server](https://tasalio.com/docs/mcp), reads the errors, sessions, logs, traces and events of the same users, and writes the fix. After the release, Tasalio checks whether the error came back. Hosted in Helsinki, Finland.

<p align="center">
  <img src=".github/readme/errors.png" width="270" alt="An error with the line that broke" />
  <img src=".github/readme/logs.png" width="270" alt="Logs" />
  <img src=".github/readme/traces.png" width="270" alt="Traces" />
  <img src=".github/readme/web-analytics.png" width="270" alt="Web analytics" />
  <img src=".github/readme/overview.png" width="270" alt="A project at a glance" />
</p>

## Official Tasalio SDKs

<p align="center">
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/javascript.svg" height="40" alt="JavaScript" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/next-js.svg" height="40" alt="Next.js" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/node-js.svg" height="40" alt="Node.js" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/tanstack-start.svg" height="40" alt="TanStack Start" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/react-native.svg" height="40" alt="React Native" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/nuxt.svg" height="40" alt="Nuxt" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/sveltekit.svg" height="40" alt="SvelteKit" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/astro.svg" height="40" alt="Astro" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/angular.svg" height="40" alt="Angular" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/react-router.svg" height="40" alt="React Router" /></a>
  <a href="https://github.com/tasalio/php"><img src=".github/readme/sdk-pills/php.svg" height="40" alt="PHP" /></a>
  <a href="https://github.com/tasalio/php"><img src=".github/readme/sdk-pills/laravel.svg" height="40" alt="Laravel" /></a>
  <a href="https://github.com/tasalio/php"><img src=".github/readme/sdk-pills/symfony.svg" height="40" alt="Symfony" /></a>
  <a href="https://github.com/tasalio/python"><img src=".github/readme/sdk-pills/python.svg" height="40" alt="Python" /></a>
  <a href="https://github.com/tasalio/python"><img src=".github/readme/sdk-pills/django.svg" height="40" alt="Django" /></a>
  <a href="https://github.com/tasalio/python"><img src=".github/readme/sdk-pills/fastapi.svg" height="40" alt="FastAPI" /></a>
  <a href="https://github.com/tasalio/ruby"><img src=".github/readme/sdk-pills/ruby.svg" height="40" alt="Ruby" /></a>
  <a href="https://github.com/tasalio/ruby"><img src=".github/readme/sdk-pills/rails.svg" height="40" alt="Rails" /></a>
  <a href="https://github.com/tasalio/go"><img src=".github/readme/sdk-pills/go.svg" height="40" alt="Go" /></a>
  <a href="https://github.com/tasalio/rust"><img src=".github/readme/sdk-pills/rust.svg" height="40" alt="Rust" /></a>
  <a href="https://github.com/tasalio/flutter"><img src=".github/readme/sdk-pills/flutter.svg" height="40" alt="Flutter" /></a>
  <a href="https://github.com/tasalio/cli"><img src=".github/readme/sdk-pills/cli.svg" height="40" alt="CLI" /></a>
  <a href="https://github.com/tasalio/agent"><img src=".github/readme/sdk-pills/coding-agents.svg" height="40" alt="Coding agents" /></a>
</p>

# Tasalio CLI and bundler plugins
<!-- /tasalio:header -->

The `tasalio` command and the bundler plugins: source maps with debug ids, releases, deploy markers, cron heartbeats, and Tasalio for coding agents. MIT, no runtime dependencies, no telemetry. Node 22 or later.

```sh
npm i -D @tasalio/cli      # or run it once: npx @tasalio/cli <command>
```

## Source maps from your bundler

Each plugin stamps a debug id into every chunk and its map, uploads the maps when the build ends, then deletes them from the output. It reads `TASALIO_CLI_KEY` (a key with the `cli` scope) and the release from `TASALIO_RELEASE` or the CI commit. Turn on source maps in the bundler; `hidden` maps are best. A failed upload never fails the build unless you pass `strict: true`.

```js
// vite.config.js
import { tasalio } from '@tasalio/cli/vite';
export default { build: { sourcemap: 'hidden' }, plugins: [tasalio()] };

// rollup.config.js
import { tasalioRollup } from '@tasalio/cli/rollup';

// webpack.config.js (rspack: TasalioRspackPlugin from '@tasalio/cli/rspack')
const { TasalioWebpackPlugin } = require('@tasalio/cli/webpack');
module.exports = { devtool: 'hidden-source-map', plugins: [new TasalioWebpackPlugin()] };

// esbuild
import { tasalioEsbuild } from '@tasalio/cli/esbuild';
await esbuild.build({ sourcemap: true, metafile: true, plugins: [tasalioEsbuild()] });
```

Next.js, with Turbopack or webpack, through the post-compile hook:

```js
// next.config.js
const { tasalioNext } = require('@tasalio/cli/next');
module.exports = { productionBrowserSourceMaps: true, compiler: { runAfterProductionCompile: tasalioNext() } };
```

Options for every plugin: `release`, `dist`, `urlPrefix`, `key`, `host`, `strict`, `disable`, `injectDebugIds`, `uploadSourcemaps`, `deleteSourcemapsAfterUpload`, `silent`, `errorHandler`.

Builds already stamped by Sentry's tooling (`_sentryDebugIds`) keep their ids.

## Commands

| | |
|---|---|
| `login [--wait]` | Sign in. In a terminal it opens the browser. Elsewhere it prints a link and a code and exits 3; `login --wait` finishes once a person approves. It also makes a `cli` key for this machine. |
| `logout`, `whoami`, `auth status` | Sign out, see what the sign-in reaches, check sign-in state offline. |
| `keys create [cli\|otlp\|write] --to gh\|vercel\|netlify\|fly\|env-file` | Make a key and put it straight into that secret store. The key is never printed. |
| `init`, `agent install [id …]` | Find Claude Code, Codex, Cursor, VS Code, Copilot CLI, Windsurf and Antigravity, and add Tasalio to each. `--dry-run` shows the steps. |
| `tools`, `call <tool> k=v`, `status`, `changes`, `sql "<q>"`, `agents-md --write` | Tasalio for agents that cannot use MCP. |
| `sourcemaps upload <dir> [--delete-after]` | Stamp, then upload. With `--delete-after` the maps are removed only after they are stored. |
| `sourcemaps inject <dir>`, `check <dir>`, `resolve <map>`, `explain <issue>` | Stamp only; see what the server holds; resolve a position; see why an issue's frames did not resolve. |
| `release` | Print the release the SDK and uploads will use. No network. |
| `deploys new --env production` | Record a deploy of the release. |
| `cron run <token> -- <cmd …>` | Run a job as a heartbeat: a start ping, then its exit code with the last 10 KB of output, under one run id. The job's exit code is the command's. |
| `cron ping <token> start\|ok\|fail\|<code>` | Send one ping. |
| `test-error` | Send a tagged error and wait until it shows up as an issue. |
| `doctor [--dir dist] [--json]` | Check the host, the key, the sign-in and a build. |

`--json` turns every command into NDJSON on stdout, one object with a `type` per result, errors included. Narration goes nowhere and warnings go to stderr.

## Exit codes

`0` fine, `1` failed, `2` usage, `3` a person must act, `4` not signed in or key refused, `5` not allowed (scope or role), `6` rate limited, `7` network.

In CI (`CI` is set) a failed `sourcemaps upload` prints a WARNING and exits 0, so a Tasalio outage never blocks a deploy. Outside CI, under `--json`, or with `--strict`, it exits with the code of the cause.

## Environment

`TASALIO_CLI_KEY`, `TASALIO_RELEASE`, `TASALIO_HOST`, `TASALIO_STRICT`, `TASALIO_TOKEN` (a bearer for agent commands, instead of `login`), `TASALIO_MCP_URL`, `TASALIO_CREDENTIALS` (default `~/.config/tasalio/credentials.json`, mode 0600). Behind a TLS-inspecting proxy, set `NODE_EXTRA_CA_CERTS`.

## CI

GitHub Actions:

```yaml
- run: npx @tasalio/cli sourcemaps upload ./dist
  env:
    TASALIO_CLI_KEY: ${{ secrets.TASALIO_CLI_KEY }}
- run: npx @tasalio/cli deploys new --env production
  env:
    TASALIO_CLI_KEY: ${{ secrets.TASALIO_CLI_KEY }}
```

GitLab CI:

```yaml
upload_sourcemaps:
  stage: deploy
  script:
    - npx @tasalio/cli sourcemaps upload ./dist
    - npx @tasalio/cli deploys new --env "$CI_ENVIRONMENT_NAME"
```

CircleCI:

```yaml
- run:
    name: Upload source maps
    command: npx @tasalio/cli sourcemaps upload ./dist
```

Put the key in the CI's secrets with `npx @tasalio/cli keys create cli --to gh` (or `--to env-file` and copy it in).

A cron job:

```sh
0 3 * * * npx @tasalio/cli cron run nightly-sync -- ./sync.sh
```

## AGENTS.md

`npx @tasalio/cli agents-md --write` adds a block between `<!-- tasalio:begin -->` and `<!-- tasalio:end -->` that tells the next agent Tasalio is set up and how to reach it. Running it again replaces only that block.

<!-- tasalio:footer -->
# Resources

- [Documentation](https://tasalio.com/docs)
- [Connect your coding agent](https://tasalio.com/docs/mcp)
- [The wire format](https://tasalio.com/api.md)
- [How every Tasalio SDK behaves](https://github.com/tasalio/spec)
- [Bug tracker](https://github.com/tasalio/cli/issues)
<!-- /tasalio:footer -->
