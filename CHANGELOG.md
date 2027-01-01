# Changelog

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/); versions: [SemVer](https://semver.org/).

## [0.4.6] - 2027-01-01

Compatibility with DSH 0.4.0-rc.2 (no release since 0.4.5):

- `engines.dsh` is now `^0.4.0-rc.2`.
- DSH 0.4.0 no longer deducts the request output cap from the compaction
  pressure trigger, and validates that the trigger leaves `minSummaryTokens`
  of summary output. The override policy view now uses ratio 1 with the
  minimal valid headroom (`ceil(minSummaryTokens * 4 / 3)` = 21846 for the
  default 16384) instead of headroom 0. The read-only default report follows
  the 0.4.0 shipped defaults (ratio 0.9, headroom 32768).
- Adds an optional `defaultWindow` setting (0 by default, which keeps the
  stock behaviour) so sessions without an explicit pick can use one
  configured window.
- Updates `scripts/compat-gate.mjs` to the DSH 0.4.x matrix.

## [0.4.5] - 2026-12-16

Audit hardening (robustness / performance / contract alignment):

- **Attribution**: compaction runs now bind their session through
  `AsyncLocalStorage`; concurrent compactions and sibling sessions can no
  longer inherit another session's window override.
- **Trust fence**: aligned with the platform's `isTrustedApiRequest` — full
  `host:port` authority comparison for `Origin` and `trustedHosts`, loopback
  tightened to `localhost`/`[::1]`/`127.x.x.x` (the unspecified addresses
  `0.0.0.0`/`::` are no longer trusted), and a loopback `Host` from a remote
  socket is rejected.
- **Catalog lookups**: cached per `provider:model` (60 s TTL, bounded) and
  abortable (3 s timeout), so a hanging adapter can no longer freeze the HTTP
  route or the UI; client fetches now carry a 5 s timeout.
- **Compaction policy**: the "threshold = window" flip now only applies while
  the override actually shrinks the routed window; non-overridden sessions
  keep the shipped policy and their real completion reservation even during
  compaction.
- **Contract fixes**: a `configure` callback returning `void` no longer
  collapses the call controls; `requestHeader`/`prepareCall` wrappers forward
  all arguments; rebuilt host objects preserve prototypes and property
  descriptors.
- **API semantics**: invalid session ids return 400 (previously a silent
  "no session"); oversized bodies return 413 with `connection: close`;
  internal error details are no longer echoed to clients; models whose own
  window is below `minimumWindow` are settable again (dead zone removed).
- **Diagnostics**: `/dsh-window/api/health` now reports seam status
  (`llm` / `requestHeader` / `compaction` / `webRoutes`), policy-view hit
  counts and the last internal error; silent early-returns log a warning.
- **Client**: session switches reset the stale window immediately; write
  failures show "切换失败" (`panel.failed`) and stay retryable; double submits
  are guarded synchronously; only the current model publishes its catalog
  pair; API paths resolve to the page origin root (sub-path deployments work);
  the module loader is optional so the file can be imported outside a browser.
- **Engineering**: 28 unit/lifecycle tests (`npm test`, zero dependencies via
  `node --test`), the dsh compatibility-gate regression (`npm run compat`),
  a CI workflow, and `SECURITY.md` / `CONTRIBUTING.md`.

## [0.4.4] - 2026-12-15

- `engines.dsh` widened to `>=0.2.1-rc.2 <0.4.0-0` so the plugin loads on the
  0.3.0 release line (0.3.0-rc.x previously fell outside `<0.3.0-0`).

## [0.4.3] - 2026-11-10

- Keep only the 300K preset; register the client module factory under the
  package name; bundle patch module specifier fix.
