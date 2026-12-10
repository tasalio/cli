# Changelog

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
