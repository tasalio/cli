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

Each plugin stamps a debug id into every chunk and its map, uploads the maps when the build ends, then deletes them from the output. It reads `TASALIO_CLI_KEY` (a key with the `cli` scope) and the release from `TASALIO_RELEASE` or the CI commit. Turn on source maps in the bundler; `hidden` maps are best. A failed upload warns and never fails the build unless you pass `strict: true`. Watch, dev-server and `NODE_ENV=development` builds are stamped but never uploaded.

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

### Next.js

```js
// next.config.js
const { withTasalio } = require('@tasalio/cli/next');
module.exports = withTasalio({ /* your config */ });
```

It turns on `productionBrowserSourceMaps` (and deletes those maps after upload, unless you had turned them on yourself), sets `turbopack.debugIds` on Next 16 so Turbopack stamps its own ids, adds the webpack plugin to `next build --webpack`, and uploads from `compiler.runAfterProductionCompile` after your own hook. It never edits a chunk that already has an id, and with `experimental.sri` it edits no chunk at all. Server maps are uploaded and kept. Next 16's Turbopack ids are registered in `globalThis._debugIds`.

### React Native and Expo

```js
// metro.config.js
const { getDefaultConfig } = require('expo/metro-config'); // or @react-native/metro-config
const { withTasalioMetro } = require('@tasalio/cli/metro');
module.exports = withTasalioMetro(getDefaultConfig(__dirname));
```

Expo (`expo prebuild` and EAS Build): add `"plugins": ["@tasalio/cli"]` to `app.json`. Release builds then upload the bundle's map on iOS and Android, as release `<version>+<build>` (`TASALIO_RELEASE` overrides it). Put `TASALIO_CLI_KEY` in EAS secrets, or in `ios/.xcode.env.local` and the Gradle environment for local builds.

React Native without Expo:
- iOS, in the "Bundle React Native code and images" build phase: `/bin/sh -c "$WITH_ENVIRONMENT \"/bin/sh ../node_modules/@tasalio/cli/react-native/tasalio-xcode.sh $REACT_NATIVE_XCODE\""`
- Android, at the end of `android/app/build.gradle`: `apply from: "../../node_modules/@tasalio/cli/react-native/tasalio.gradle"`

Hermes bytecode keeps the id in its strings, so the composed Hermes map is filed under the same id with no extra step. For `expo export` or a custom pipeline: `npx @tasalio/cli sourcemaps upload --bundle <bundle> --bundle-sourcemap <map> --release <version>+<build>`.

### Plugin options

| Option | Default | |
|---|---|---|
| `key` | `TASALIO_CLI_KEY` | A key with the `cli` scope. |
| `host` | `TASALIO_HOST`, else `https://in.tasalio.com` | |
| `release` | `TASALIO_RELEASE`, the CI commit, then `git rev-parse HEAD` | Must match what the SDK reports. |
| `dist` | none | |
| `urlPrefix` | `~/` (Vite: `base`; Next: `~/_next/static`) | |
| `strict` | `TASALIO_STRICT` | Fail the build when the upload fails or a map cannot be deleted. |
| `errorHandler` | none | Gets the upload error instead of the warning. |
| `injectDebugIds` | `true` | |
| `uploadSourcemaps` | `true` | |
| `deleteSourcemapsAfterUpload` | `true` while uploading | Only maps that were stored are deleted. |
| `ignore` | none | Globs, relative to the output, not to upload. |
| `rewriteSources` | `true` | Drops `webpack://`, `_N_E/` and `[project]/` from `sources`. |
| `headers` | none | Extra request headers. |
| `debug` | `TASALIO_DEBUG` | Logs each retry, skip and the limits the server sent. |
| `silent` | `false` | No narration. Warnings are always printed. |
| `disable` | `TASALIO_DISABLE` | |
| `timeoutMs`, `maxRetries`, `concurrency`, `deadlineMs` | 30 s, 3, the server's, 300 s plus 1 s per 128 KiB | Also `TASALIO_HTTP_TIMEOUT`, `TASALIO_HTTP_MAX_RETRIES`, `TASALIO_UPLOAD_CONCURRENCY`, `TASALIO_UPLOAD_DEADLINE` (seconds). |

Uploads retry 408, 429, 500, 502, 503, 504 and dropped connections with backoff. A batch answered 413 is halved down to one map; a map that still does not fit, one that is not JSON, or one over 100 MB is skipped by name and the rest still go up.

Builds already stamped by Sentry's tooling (`_sentryDebugIds`) keep their ids.

## Commands

| | |
|---|---|
| `login [--wait]` | Sign in. In a terminal it opens the browser. Elsewhere it prints a link and a code and exits 3; `login --wait` finishes once a person approves. It also makes a `cli` key for this machine. |
| `logout`, `whoami`, `auth status` | Sign out, see what the sign-in reaches, check sign-in state offline. |
| `keys create [cli\|otlp\|write] --to gh\|vercel\|netlify\|fly\|env-file` | Make a key and put it straight into that secret store. The key is never printed. |
| `init`, `agent install [id …]` | Find Claude Code, Codex, Cursor, VS Code, Copilot CLI, Windsurf and Antigravity, and add Tasalio to each. `--dry-run` shows the steps. |
| `tools`, `call <tool> k=v`, `status`, `changes`, `sql "<q>"`, `agents-md --write` | Tasalio for agents that cannot use MCP. |
| `sourcemaps upload <dir> [--delete-after] [--soft]` | Stamp, then upload. With `--delete-after` the maps are removed only after they are stored. `--bundle <file> --bundle-sourcemap <map>` uploads one React Native bundle's map instead. |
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

A failed command exits with the code of its cause, in CI too. `sourcemaps upload --soft` turns a failed upload into a WARNING and exit 0, so a Tasalio outage cannot block a deploy. `--strict` also exits 1 for warnings from an upload that worked.

## Environment

`TASALIO_CLI_KEY`, `TASALIO_RELEASE`, `TASALIO_HOST`, `TASALIO_STRICT`, `TASALIO_DEBUG`, `TASALIO_DISABLE`, `TASALIO_TOKEN` (a bearer for agent commands, instead of `login`), `TASALIO_MCP_URL`, `TASALIO_CREDENTIALS` (default `~/.config/tasalio/credentials.json`, mode 0600).

Proxies and certificates: `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` are honoured (HTTPS goes through a CONNECT tunnel). For a TLS-inspecting proxy or a private CA, set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`, or `NODE_USE_SYSTEM_CA=1` to use the system store. In a Docker build where git refuses the checkout ("dubious ownership"), run `git config --global --add safe.directory "$PWD"` or set `TASALIO_RELEASE`.

## Overhead

Measured with `node bench/bench.mjs` on an Apple M-series laptop, Node 24:
- A 1,000-chunk Rollup build: 592 ms without the plugin, 727 ms with it.
- `sourcemaps upload` of 100 maps, 500 MB in all, to a local server: 3.7 s, peak RSS 424 MB. Maps are read one batch at a time; the rest is garbage the collector has not yet reclaimed.

## Support and stability

- Node versions in upstream support from 22 on; CI runs 22, 24 and 26 on Linux and Windows.
- Bundlers: Vite 5 and later, Rollup 3 and later, webpack 5, rspack 1, esbuild 0.19 and later, Next.js 15 and 16, Metro 0.80 and later. CI builds real projects with the current major of each, plus Vite 7 and 8.
- Semver. The public surface is the `tasalio` command and its flags, exit codes and `--json` output, the plugin options above, and the exports of each entry point. Before 1.0 a minor may change it, listed in the changelog. From 1.0 a removal comes only in a major, after one minor of deprecation warnings.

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
