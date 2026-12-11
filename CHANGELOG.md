# Changelog

## Unreleased

- esbuild: the plugin cannot tell `ctx.watch()` or `ctx.serve()` from a build, so their first build is uploaded unless `uploadSourcemaps: false` is passed, as the README now shows. A context that rebuilds now warns that its first build was handled as a release build.

## 0.8.0

Implements SDK spec 1.6.0.

### Fixes

- An upload of more than 100 maps is split by the `maxFilesPerRequest` the server reports (100 when it reports none), and an upload fails when the server keeps fewer files than were sent, or answers a 2xx that is not ingest's reply. Pre-flight hashes go in requests of 5,000.
- The Vite plugin turns source maps on only for a build whose maps it will delete: with uploading off, in watch mode or under `NODE_ENV=development` it no longer leaves maps in the output.
- A chunk's debug id is read from its trailing `//# debugId=` comment only, so a stamped library bundled into the chunk no longer gives the chunk its id. `sourcemaps inject` leaves a chunk that is not valid UTF-8 alone, and replaces each chunk and map whole.
- A relative directory finds maps a chunk names in `sourceMappingURL`. A `file:///` source keeps its leading `/`.
- `Retry-After` is read as seconds or an HTTP date, and a `408` or `503` without one waits 10 s.
- Agents: a credentials file that cannot be read is no longer replaced with an empty one; two processes refreshing one session no longer revoke it; a sign-in redirect with another state is refused without ending the sign-in; device sign-in keeps polling through a network failure; `keys create --to netlify` no longer passes the key in the command line.
- Next.js: `basePath` prefixes the browser maps' URLs, not the server maps'. Rollup and Vite: two outputs of one build no longer swap ids. webpack: the map webpack names for a chunk (`sourceMapFilename`) is stamped, and webpack 4 gets a warning instead of a crash. esbuild: output paths resolve against `absWorkingDir`, and the plugin turns `metafile` on itself. Metro: a serializer that returns a string keeps the debug-id line in the map.
- React Native: the Gradle script reads the variant's version and never fails the build when `node` cannot run; both scripts fall back to `EXPO_PUBLIC_TASALIO_RELEASE`.

## 0.7.0

### Behaviour

- New: `tasalio monitors list` and `tasalio monitors apply <file>` keep a project's monitors in a JSON file, by handle, with the CLI key. `apply` prints what it would create and update, field by field, and the monitors the file does not name; it changes nothing without `--yes`, and deletes those others only with `--prune`. A field the file leaves out keeps its value. Header values may come from `${NAME}` in the environment and are never printed.
- New: `tasalio maintenance start --title <title> --for <duration> | --ends <time>` opens a maintenance window and prints its id; `--starts`, `--body`, `--monitor <handle>` and `--no-notify` as the API takes them. `tasalio maintenance end <id>` ends it.
- New: `tasalio symbols upload <dir or files>` sends the `.symbols` files of a Dart or Flutter build, gzipped, 4 a request within the limits `/v1/sourcemaps/check` reports, and prints each file's build id and whether it was stored or already there.
- A field the server refuses shows its name and the server's message, and a `429` from these calls, `deploys new` and `test-error` is waited out as `Retry-After` says.
- `test-error` sends `sent_at`, as every request to `/v1/errors` does from spec 1.5.0.
- `TASALIO_HEARTBEATS=all` no longer turns `tasalio heartbeat` off: the handle it is given is checked in, and in development nothing is sent unless `TASALIO_HEARTBEATS=true`.
- The release is read from `KAMAL_VERSION` after `SOURCE_VERSION`, and a `TASALIO_RELEASE` or platform variable left as `$NAME` or `${NAME}` by a template is skipped, as spec section 23 says.

## 0.6.0

Implements SDK spec 1.5.0.

### Behaviour

- New: `tasalio heartbeat <handle> -- <command>` runs a job as a heartbeat by its handle, with the secret key (`TASALIO_KEY`). `--schedule` or `--interval`, `--timezone`, `--grace` and `--name` create the heartbeat or update it. The job never waits for a check-in, and its exit code is the CLI's.
- Breaking: the `checkIn`, `withHeartbeat` and `cronRun` exports take a handle or a 32-hex token, and their `body` option is called `output`. `cron run` and `cron ping` are as they were, `--body` included.
- A check-in is retried on a network error, a timeout, a 408 or a 5xx: 3 attempts within 10 s. After a 404 nothing more is sent for that heartbeat. Nothing is sent from `development`, `dev`, `local`, `test` or `testing` unless `TASALIO_HEARTBEATS=true`.
- Once the job is over, the check-ins still to send share 2 s, so an outage never holds the exit longer.
- A job's output passes the specification's value patterns before it is sent, by `cron run` too: private keys, passwords in URLs, secrets in a query string or assigned to a name, JWTs, API keys of well-known formats, `Authorization` values, card numbers and IBANs become `[Filtered]`.
- An exit code outside 0 to 255 is sent as `fail`, never clamped to 255. The output tail is the last 10,000 UTF-8 bytes and starts on a character.
- `withHeartbeat` reports what was thrown as `Type: message`.
