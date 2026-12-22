# Release Notes

cfr. [keepachangelog.com](https://keepachangelog.com/en/1.1.0/)

- `Added` for new features.
- `Changed` for changes in existing functionality.
- `Deprecated` for soon-to-be removed features.
- `Removed` for now removed features.
- `Fixed` for any bug fixes.
- `Security` in case of vulnerabilities.

## [Unreleased]

For sri4node `experiment/openapi` (Bun, Hono, Bun.sql) only: it does not work with sri4node 2.3.x anymore.

### Added

### Changed

- LISTEN on `versionsQueueinserted` with `db.listen` of sri4node instead of a direct pg-promise connection (`js/dblistener.js` is removed); sri4node reconnects by itself, so the process no longer exits after 20 failed reconnects
- after a reconnect the versions inserted while the connection was down are picked up from `"versionsQueue"` (before, they were only sent after a restart)
- at startup the plugin listens before it reads `"versionsQueue"`, so a version inserted in between is not missed
- a version is never queued twice, and a job that was already handled is skipped instead of logged as an error
- the tests run on Bun, the integration test runs sri4node on Hono

### Deprecated

### Removed

### Fixed

## [v2.3.14] - 2026-12-7

### Changed

- the delay between 2 retries (when the /versions api is unreachable or returns a 5xx status code) is now capped at 60 seconds. Before, the delay kept doubling, so after a long outage it could take hours or even days before a version was sent again.
- sri4node `^2.3.50` is now a peer dependency: the plugin logs errors as one object (`{ msg, error }`), which needs the `sri4node.error` of recent versions to log the error with its stack and cause (and as structured json when `logdebug.json` is enabled).

### Fixed

- when retrying a failed PUT to the /versions api, the response body is now awaited before logging it (instead of logging `[object Promise]`)
- reading a response body from the /versions api can no longer hang forever (timeout of 10s), and logged response bodies are truncated
- a JSON response from the /versions api is now recognized regardless of the exact content-type header (e.g. `application/json` without charset), so a 'same.version' error is no longer missed
- an unexpected `errors` property in an error response from the /versions api (not an array, or containing null) no longer causes a TypeError (which was logged as 'Could not connect to the /versions Api!')
- when the /versions api answered with an error, the response body was never visible in the logs: it was passed as a second argument to `sri4node.error`, which only logs its first argument. The body (or `<empty body>`) is now part of the logged message.
- when fetch followed a redirect (for example of an oauth valve to its login page, when the request was not authenticated), the logged status code seemed to belong to the /versions api itself. The log now says to which url (without query string) the request was redirected.
- any other failure while sending a version was logged as 'Could not connect to the /versions Api!', which was misleading. It is now logged as 'failed to send version with key <key> to the /versions Api'. When the version was sent, but removing it from the versionsQueue failed, this is now logged as such (instead of as a failure to send it).
- when handling a job from the versionsQueue failed, only `error.message` was logged (so `undefined` for anything that is not an Error, and never the stack).
- caught errors are now passed to `sri4node.error` as one object (`{ msg, error }`), so sri4node logs them with their stack and cause (for example the `ECONNRESET` behind `TypeError: fetch failed`), and as structured json when `logdebug.json` is enabled.

## [v2.3.13] - 2026-11-12

### Changed

- use new global fetch provided by nodejs and remove basic auth (the api needs to provide a fetch interceptor on it to add authentication)
- added extra logging
- delete js/index.d.ts

### Fixed

- update all deps to fix all vulnerabilities reported by npm audit

## [v2.3.10] - 2024-09-26

### Changed

- Improved logging: now the url is logged when rertry is attempted

## [v2.3.9] - 2024-05-17

### Fixed

- Fixed logging of status code when put to version api fails

### Security

## [v2.3.8] - 2024-05-13

### Fixed

- Fixed the prepare script in package.json, so it will work when installed as a dependency,
  and when installed locally for developement (in which case the git-hooks will be installed)

## [v2.3.7] - 2024-03-28

### Added

- A test suite
- Added prettier and lint-staged to the repo, so all staged files will be prettified on every commit
- RELEASENOTES.md
- added a close() method to the plugin, to do the cleanup (close db listener).
  When using sri4node > v2.3.34, the close function on the plugin will be closed automatically when the server is closed.

### Changed

- `const auditBroadcastSri4NodePluginFactory = require('sri4node-audit-broadcast');` has to be changed to `const { sri4NodeAuditBroadcastPluginFactory } = require('sri4node-audit-broadcast');`
- omitProperties have been improved

  - uses regex notation for matching the path now, so you can do a lot more than before.
    For simple property names, probably nothing will change

    But beware that there will be certain characters that you'll have to escape now, to avoid them being interpreted as regex special characters. (for example '\$', can best be written as '[$]' now)

  - also filters again before sending to /versions api (to fix dirty versions that have been added to the versionsQueue table earlier)

- updated dependencies
