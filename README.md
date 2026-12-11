<!-- tasalio:header -->
<p align="center">
  <a href="https://tasalio.com" target="_blank">
    <picture>
      <source srcset="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/logo-white.svg" media="(prefers-color-scheme: dark)" />
      <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/logo.svg" alt="Tasalio" width="260" />
    </picture>
  </a>
</p>
<p align="center">Your whole product, run from your coding agent.</p>
<p align="center">
  <a href="https://github.com/tasalio/cli/actions/workflows/ci.yml"><img src="https://github.com/tasalio/cli/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/tasalio/cli/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-0E9F5B" alt="MIT licence" /></a>
</p>

# What's Tasalio?

Tasalio is error tracking, session replay, logs, traces, product and web analytics, and uptime checks in one place, built for your coding agent to read and act on. Claude Code, Cursor or Codex connects to the [Tasalio MCP server](https://tasalio.com/docs/mcp), reads the errors, sessions, logs, traces and events of the same users, and writes the fix. After the release, Tasalio checks whether the error came back. Hosted in Gravelines, France.

<p align="center">
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/errors.png" width="270" alt="An error with the line that broke" />
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/logs.png" width="270" alt="Logs" />
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/traces.png" width="270" alt="Traces" />
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/web-analytics.png" width="270" alt="Web analytics" />
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/overview.png" width="270" alt="A project at a glance" />
</p>

## Official Tasalio SDKs

- [JavaScript](https://github.com/tasalio/js): browser, React, Vue, Angular, Node.js, Next.js, Nuxt, SvelteKit, Astro, TanStack Start, React Router, Bun, Deno, Cloudflare Workers
- [React Native and Expo](https://github.com/tasalio/js/tree/main/packages/react-native): iOS, Android and the web
- [PHP](https://github.com/tasalio/php): Laravel, Symfony, plain PHP
- [Python](https://github.com/tasalio/python): Django, FastAPI, Flask, Celery
- [Ruby](https://github.com/tasalio/ruby): Rails, Sidekiq, Sinatra
- [Go](https://github.com/tasalio/go): net/http, Chi, Gin, Echo, Fiber
- [Rust](https://github.com/tasalio/rust): Axum, Actix, tower, tracing
- [Flutter](https://github.com/tasalio/flutter): iOS, Android, web and desktop
- [CLI and bundler plugins](https://github.com/tasalio/cli): Vite, webpack, Rollup, esbuild, Rspack, Turbopack, Metro
- [Coding agents](https://github.com/tasalio/agent): Claude Code, Cursor, Codex

# Tasalio CLI and bundler plugins
<!-- /tasalio:header -->

The `tasalio` command and the bundler plugins: source maps with debug ids, releases, deploy markers, cron heartbeats, and Tasalio for coding agents. MIT, no runtime dependencies, no telemetry. Node 22 or later.

```sh
npm i -D @tasalio/cli      # or run it once: npx @tasalio/cli <command>
```

## Source maps from your bundler

Each plugin stamps a debug id into every chunk and its map, uploads the maps when the build ends, then deletes every map from the output, and the `sourceMappingURL` comments that named them, whatever came of the upload: stored, duplicate, empty or failed. It reads `TASALIO_CLI_KEY` (the CLI key, scope `cli`) and the release from `TASALIO_RELEASE` or the CI commit. Turn on source maps in the bundler; `hidden` maps are best. A failed upload warns and never fails the build unless you pass `strict: true`. Watch, dev-server and `NODE_ENV=development` builds are stamped but never uploaded.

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
// ctx.watch() and ctx.serve(): esbuild gives a plugin no sign of them, so say so
const ctx = await esbuild.context({ sourcemap: true, plugins: [tasalioEsbuild({ uploadSourcemaps: false })] });
```

The Vite plugin also gives the bundle `import.meta.env.TASALIO_HOST`, `TASALIO_ENVIRONMENT` and `TASALIO_RELEASE`, read from the environment and the `.env` files (the release as the upload uses it), so `init({ key: import.meta.env.VITE_TASALIO_KEY, release: import.meta.env.TASALIO_RELEASE })` needs no `VITE_` copies of those. The browser's public key is `VITE_TASALIO_KEY`, and the build fails if it holds a secret key (`tsl_sk_`). `TASALIO_KEY`, the server's secret key, and `TASALIO_CLI_KEY` never reach the bundle.

### Next.js

```js
// next.config.js
const { withTasalio } = require('@tasalio/cli/next');
module.exports = withTasalio({ /* your config */ });
```

It turns on `productionBrowserSourceMaps`, sets `turbopack.debugIds` on Next 16 so Turbopack stamps its own ids, adds the webpack plugin to `next build --webpack`, and uploads from `compiler.runAfterProductionCompile` after your own hook. Next has that hook from 15.4; on an older Next `withTasalio` says so and leaves the config as it is. The maps it turned on are made for the upload and nothing else: every one is deleted once the upload was tried, whether they were stored, the key was rejected or the network failed, so none is served. Maps you turned on yourself, or keep with `deleteSourcemapsAfterUpload: false`, are left in place. It never edits a chunk that already has an id, and with `experimental.sri` it edits no chunk at all. Server maps are uploaded and kept. Next 16's Turbopack ids are registered in `globalThis._debugIds`.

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
| `key` | `TASALIO_CLI_KEY` | The CLI key (scope `cli`). |
| `host` | `TASALIO_HOST`, else `https://in.tasalio.com` | |
| `release` | `TASALIO_RELEASE`, the CI commit, then `git rev-parse HEAD` | Must match what the SDK reports. |
| `dist` | none | |
| `urlPrefix` | `~/` (Vite: `base`; Next: `~/_next/static`) | |
| `strict` | `TASALIO_STRICT` | Fail the build when the upload fails or a map cannot be deleted. |
| `errorHandler` | none | Gets the upload error instead of the warning. |
| `injectDebugIds` | `true` | |
| `uploadSourcemaps` | `true` | |
| `deleteSourcemapsAfterUpload` | `true` while uploading | Every map is deleted, whatever came of the upload. |
| `ignore` | none | Globs, relative to the output, not to upload. |
| `rewriteSources` | `true` | Drops `webpack://`, `_N_E/` and `[project]/` from `sources`. |
| `headers` | none | Extra request headers. |
| `debug` | `TASALIO_DEBUG` | Logs each retry, skip and the limits the server sent. |
| `silent` | `false` | No narration. Warnings are always printed. |
| `disable` | `TASALIO_DISABLE` | |
| `timeoutMs`, `maxRetries`, `concurrency`, `deadlineMs` | 30 s, 3, the server's, 300 s plus 1 s per 128 KiB | Also `TASALIO_HTTP_TIMEOUT`, `TASALIO_HTTP_MAX_RETRIES`, `TASALIO_UPLOAD_CONCURRENCY`, `TASALIO_UPLOAD_DEADLINE` (seconds). |

Uploads retry 408, 429, 500, 502, 503, 504 and dropped connections with backoff. A batch answered 413 is halved down to one map; a map that still does not fit, one that is not JSON, or one over 100 MB is skipped by name and the rest still go up.

Builds already stamped with a `_sentryDebugIds` registry keep their ids.

## Commands

| | |
|---|---|
| `login [--wait]` | Sign in. In a terminal it opens the browser. Elsewhere it prints a link and a code and exits 3; `login --wait` finishes once a person approves. It also makes a CLI key for this machine. |
| `logout`, `whoami`, `auth status` | Sign out, see what the sign-in reaches, check sign-in state offline. |
| `keys create [cli\|otlp\|write] --to gh\|vercel\|netlify\|fly\|env-file` | Make a CLI key (`cli`, the default), a secret key (`otlp`) or a public key (`write`) and put it straight into that secret store, as `TASALIO_CLI_KEY` or `TASALIO_KEY`. The key is never printed. |
| `init`, `agent install [id …]` | Find Claude Code, Codex, Cursor, VS Code, Copilot CLI, Windsurf and Antigravity, and add Tasalio to each. `--dry-run` shows the steps. |
| `tools`, `call <tool> k=v`, `status`, `changes`, `sql "<q>"`, `agents-md --write` | Tasalio for agents that cannot use MCP. |
| `sourcemaps upload <dir> [--delete-after] [--soft]` | Stamp, then upload. With `--delete-after` every map is removed afterwards, whatever came of the upload; a failed upload still exits non-zero. `--bundle <file> --bundle-sourcemap <map>` uploads one React Native bundle's map instead. |
| `sourcemaps inject <dir>`, `check <dir>`, `resolve <map>`, `explain <issue>` | Stamp only; see what the server holds; resolve a position; see why an issue's frames did not resolve. |
| `symbols upload <dir or files …> --release <release> [--dist <dist>]` | Upload the `.symbols` files of a Dart or Flutter build (`flutter build … --split-debug-info=<dir>`, `dart compile exe --save-debugging-info=<file>`), so the address frames of compiled code resolve. A directory is searched for `*.symbols`. Files go up gzipped, 4 a request, within the limits the server reports, with the CLI key, retries and release of `sourcemaps upload`. Prints each file's debug id (its build id) and `stored` or `duplicate`. |
| `release` | Print the release the SDK and uploads will use. No network. |
| `deploys new --env production` | Record a deploy of the release. |
| `heartbeat <handle> -- <cmd …>` | Run a job as a heartbeat, by its handle and the secret key (`TASALIO_KEY`): a start check-in, then `ok` or `fail` with the duration, the exit code and the last 10,000 bytes of output, under one run id. See [Heartbeats](#heartbeats). |
| `cron run <token> -- <cmd …>` | The same by a heartbeat's 32-hex token, with no key: a start ping, then the exit code with the output. |
| `cron ping <token> start\|ok\|fail\|<code>` | Send one ping. |
| `test-error` | Send a tagged error with the public key (`TASALIO_KEY`, else the sign-in's project key); when signed in, wait until it shows up as an issue. |
| `monitors list`, `monitors apply <file> [--yes] [--prune]` | Keep the project's monitors in a file, by handle. See [Monitors and maintenance](#monitors-and-maintenance). |
| `maintenance start --title <t> --for 30m`, `maintenance end <id>` | Open a maintenance window around a deploy, and end it. |
| `doctor [--dir dist] [--json]` | Check the host, the key, the sign-in and a build. |

`--json` turns every command into NDJSON on stdout, one object with a `type` per result, errors included. Narration goes nowhere and warnings go to stderr.

### Heartbeats

```sh
export TASALIO_KEY=tsl_sk_...   # the secret key (keys create otlp); the CLI key cannot check in
npx @tasalio/cli heartbeat nightly-sync --schedule "0 3 * * *" --timezone Europe/Paris --grace 10 -- ./sync.sh
```

The job starts at once and never waits for Tasalio. Its output is filtered before it is sent: private keys, passwords in URLs, assigned secrets, tokens, API keys of well-known formats, card numbers and IBANs become `[Filtered]`, for `cron run` too. Its exit code is the command's exit code, whatever came of the check-ins: 127 when it could not start, 128 plus the signal's number when a signal killed it. A job that exits 0 is `ok`; 1 to 255 is `fail` with that code; a signal or any other code is `fail` with none.

| Flag | |
|---|---|
| `--schedule "<cron>"` or `--interval <seconds>` | When a run is expected. Either one, sent with the start check-in, creates the heartbeat when the handle is new and updates it otherwise. |
| `--timezone <IANA name>`, `--grace <minutes>`, `--name <name>` | The schedule's timezone, how late a run may be, and the name shown in Tasalio. Sent the same way. |
| `--env <environment>` | Which environment's state the run moves. `TASALIO_ENVIRONMENT`, else `production`. |
| `--release <name>`, `--rid <run id>`, `--key <secret key>` | The release shown on the run (as `tasalio release` prints it), your own run id, and the key in place of `TASALIO_KEY`. |

Without those flags the heartbeat has to exist already: a handle Tasalio does not know answers 404, and nothing more is sent for that run. A config the server cannot apply is a warning, and the check-in still counts. A check-in that meets a network error, a timeout, a 408 or a 5xx is tried 3 times, 1 s then 2 s apart, within 10 s in all. Once the job is over, what is still to be sent gets 2 s in all, so a Tasalio outage never holds the exit longer than that. Nothing is sent when the environment is `development`, `dev`, `local`, `test` or `testing`, unless `TASALIO_HEARTBEATS=true`; `TASALIO_HEARTBEATS=all` is for SDK scheduler hooks and changes nothing here, since the CLI checks in only the handle it is given. With `--json` the job's stdout goes to stderr and stdout carries one `{"type":"heartbeat","runId":…,"exitCode":…}`.

A value of 32 lowercase hex characters in place of the handle is a heartbeat's token, pinged as `cron run` does.

### Monitors and maintenance

Both take the CLI key (`TASALIO_CLI_KEY`) and act on its project; what they make is recorded as made by the CLI.

```json
{
  "monitors": {
    "api": { "target": "https://api.example.com/health", "intervalSeconds": 60,
             "headers": [{ "name": "Authorization", "value": "Bearer ${PROBE_TOKEN}" }] },
    "nightly-sync": { "kind": "heartbeat", "schedule": "0 3 * * *", "timezone": "Europe/Paris", "graceMinutes": 10 }
  }
}
```

`tasalio monitors apply tasalio.monitors.json` compares the file with the project and prints, per handle, `create`, `update` with each field's old and new value, `unchanged`, or `not in file` for a monitor the file does not name. It changes nothing until you add `--yes`. The fields are the ones `GET /v1/monitors` lists (`kind`, `name`, `target`, `method`, `headers`, `body`, `expectStatus`, `keyword`, `keywordAbsent`, `intervalSeconds`, `timeoutSeconds`, `schedule`, `timezone`, `graceMinutes`, `maxRuntimeMinutes`, `paused`, `public`, `publicName`, `publicGroup`, `publicPosition`); a misspelt one is refused by the server.

- **A field the file leaves out keeps the value it has.** Removing a line from the file changes nothing; to reset a field, set it to its default (`"keyword": ""`). So a file can name only the fields you care about.
- **`--prune`** deletes, with `--yes`, the monitors the file does not name. Without it they are listed and kept.
- **Header values** may hold `${NAME}`, filled from the environment when the file is sent. They are never printed, and the server never returns them, so a monitor that declares header values is sent again on every `--yes`. A name that is not set stops `--yes` before anything is sent.
- A monitor the server refuses stops the run with its handle, the field and the server's message, and exits 1. The CLI key may make 60 calls a minute; a `429` is waited out as its `Retry-After` says.

`monitors list` prints each monitor's handle, kind and target or schedule; with `--json`, one object per monitor in the shape the file takes.

```sh
id=$(npx @tasalio/cli maintenance start --title "Database upgrade" --for 30m --monitor api --no-notify)
./migrate.sh
npx @tasalio/cli maintenance end "$id"
```

`maintenance start` takes `--title` and either `--for` (`90s`, `30m`, `2h`, `1h30m`) or `--ends` (ISO 8601), and optionally `--starts` for a later window, `--body` for the first status-page update, `--monitor <handle>` once per monitor whose failures should not alert, and `--no-notify` to leave the status page's subscribers unmailed. It prints the window's id, or with `--json` the window. A refused window exits 1 with the field and the server's message. A window also ends by itself at its end time.

## Exit codes

`0` fine, `1` failed, `2` usage, `3` a person must act, `4` not signed in or key refused, `5` not allowed (scope or role), `6` rate limited, `7` network.

A failed command exits with the code of its cause, in CI too. `sourcemaps upload --soft` turns a failed upload into a WARNING and exit 0, so a Tasalio outage cannot block a deploy. `--strict` also exits 1 for warnings from an upload that worked.

## Environment

`TASALIO_CLI_KEY`, `TASALIO_KEY` (the secret key, for `heartbeat`; the public key for `test-error`), `TASALIO_ENVIRONMENT`, `TASALIO_HEARTBEATS`, `TASALIO_RELEASE`, `TASALIO_HOST`, `TASALIO_STRICT`, `TASALIO_DEBUG`, `TASALIO_DISABLE`, `TASALIO_TOKEN` (a bearer for agent commands, instead of `login`), `TASALIO_MCP_URL`, `TASALIO_CREDENTIALS` (default `~/.config/tasalio/credentials.json`, mode 0600).

Proxies and certificates: `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` are honoured (HTTPS goes through a CONNECT tunnel). For a TLS-inspecting proxy or a private CA, set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`, or `NODE_USE_SYSTEM_CA=1` to use the system store. In a Docker build where git refuses the checkout ("dubious ownership"), run `git config --global --add safe.directory "$PWD"` or set `TASALIO_RELEASE`.

## Overhead

Measured with `node bench/bench.mjs` on an Apple M-series laptop, Node 24:
- A 1,000-chunk Rollup build: 592 ms without the plugin, 727 ms with it.
- `sourcemaps upload` of 100 maps, 500 MB in all, to a local server: 3.7 s, peak RSS 424 MB. Maps are read one batch at a time; the rest is garbage the collector has not yet reclaimed.

## Support and stability

- Node versions in upstream support from 22 on; CI runs 22, 24 and 26 on Linux and Windows.
- Bundlers: Vite 5 and later, Rollup 3 and later, webpack 5, rspack 1, esbuild 0.19 and later, Next.js 15.4 and later, Metro 0.80 and later. CI builds real projects with Vite 7 and 8, Rollup 4, webpack 5, rspack 1 and esbuild 0.28.
- Semver. The public surface is the `tasalio` command and its flags, exit codes and `--json` output, the plugin options above, and the exports of each entry point. Before 1.0 a minor may change it, listed in the [release notes](https://github.com/tasalio/cli/releases). From 1.0 a removal comes only in a major, after one minor of deprecation warnings.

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
TASALIO_KEY=tsl_sk_...
0 3 * * * npx @tasalio/cli heartbeat nightly-sync --schedule "0 3 * * *" -- ./sync.sh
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
