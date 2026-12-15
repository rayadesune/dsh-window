# Contributing

Thanks for helping maintain `@rayadesu/dsh-window`.

## Ground rules

- **No build step.** `index.js` (ESM, Node host) and `client.js` (classic
  script, browser) ship as-is. `client.js` must never use `import`/`export`
  syntax — the dsh module loader evaluates it as a classic script.
- **No runtime dependencies.** React and every `@deepseek-ai/*` module are
  provided by the host. Tests use `node --test` with zero dev dependencies.
- Keep the "one job" scope: session-scoped context-window switching. Changes
  that widen the plugin's capability surface need a discussion first.

## Before you push

```bash
node --check index.js && node --check client.js
node --test test/
node scripts/compat-gate.mjs   # needs network; reproduces dsh's load gate
```

CI runs the same four steps. `scripts/compat-gate.mjs` evaluates the
`engines.dsh` range with the runtime's own `evaluatePluginCompatibility`, so a
range typo (the class of bug that once disabled the plugin wholesale) fails CI
instead of failing at install time on users' machines.

## Style

- Match the surrounding code: small named functions, defensive guards at
  boundaries, comments that explain *why* a seam exists (the host exposes no
  official API for per-session windows — say so where it matters).
- Every prototype patch needs an identity-guarded restore in the same
  `ctx.effect` and a `test/plugin-lifecycle.test.js` case proving it.
- User-visible strings go in both `zh` and `en` dictionaries in `client.js`.
- Update `README.md` when behavior changes (it is the contract with users),
  and add a `CHANGELOG.md` entry under `[Unreleased]`.
