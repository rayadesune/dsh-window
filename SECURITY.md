# Security Policy

## What this plugin can and cannot do

`@rayadesu/dsh-window` is session-scoped and memory-only. Its whole capability
surface is three local HTTP routes:

| Route | Method | Capability |
| --- | --- | --- |
| `/dsh-window/api/state` | GET | read one session's base window / override / presets |
| `/dsh-window/api/set` | POST | set or clear **one session's** context-window override |
| `/dsh-window/api/health` | GET | plugin diagnostics and settings |

It cannot read prompts, session logs or credentials, cannot touch the Profile,
and writes nothing to disk. The worst an attacker can do with these routes is
change when a session compacts (drop context early, or plan against a larger
window) — the actual model window is never enlarged beyond the catalog value.

## Trust model

Requests pass three layers:

1. **Platform route auth** — `webServer.register` routes default to
   `auth: 'required'`; requests without an authenticated Peer receive 503
   before any plugin code runs.
2. **Request fence** (in `index.js`, aligned with the platform's own
   `isTrustedApiRequest` in `@deepseek-ai/dsh-client-connection`):
   - the `Host` authority must be loopback (`localhost`, `[::1]`,
     `127.x.x.x` with valid octets — **not** `0.0.0.0`/`::`) or an exact
     `host[:port]` entry of `webRuntime.trustedHosts`;
   - a loopback `Host` arriving from a **remote socket** is rejected as a
     spoofed header (unknown carriers are not failed);
   - `sec-fetch-site: cross-site` is rejected;
   - `Origin`, when present, must be `dsh-app://app` (Electron) or an
     http(s) origin whose full `host:port` authority equals the request `Host`.
3. **Input validation** — session ids match a strict pattern, request bodies
   are capped at 64 KB and must be JSON objects, windows must be positive
   integers within `[floor, model default]`.

Note for LAN deployments (`webServer` bound to a non-loopback address): add the
exact `host[:port]` of every legitimate client to `webRuntime.trustedHosts`.
Userinfo or path forms in that list are ignored, not widened.

## Reporting

Please open a GitHub issue on [rayadesune/dsh-window](https://github.com/rayadesune/dsh-window)
or contact the maintainer directly. Do not publish exploit details before a fix
ships.
