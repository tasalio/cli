# Changelog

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
