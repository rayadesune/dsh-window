#!/usr/bin/env node
/**
 * Compatibility-gate regression.
 *
 * dsh refuses to load a plugin whose `engines.dsh` (or dsh peerDependencies)
 * range does not satisfy the running runtime
 * (`@deepseek-ai/dsh-app-boot`'s `evaluatePluginCompatibility`). This script
 * reproduces that gate with the runtime's OWN code — it installs app-boot into
 * a scratch directory, extracts the `lib/types/plugin-compatibility.js` region
 * verbatim, and evaluates this package's manifest against a runtime matrix.
 *
 * Usage: node scripts/compat-gate.mjs
 *   (network access needed once per run to fetch app-boot)
 *
 * Exit code 1 when any matrix expectation is violated. The 0.0.1 DENY row is a
 * wiring self-check: it proves the gate actually evaluates instead of vacuously
 * passing.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_BOOT_VERSION = '0.3.0-rc.2';
const MATRIX = [
  { runtime: '0.4.0-rc.2', expect: 'ALLOW' },
  { runtime: '0.4.0', expect: 'ALLOW' },
  { runtime: '0.3.0-rc.2', expect: 'DENY' },
  { runtime: '0.0.1', expect: 'DENY' },
];

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifestPath = join(root, 'package.json');
const work = mkdtempSync(join(tmpdir(), 'dsh-window-compat-'));

try {
  process.stderr.write(`compat-gate: installing @deepseek-ai/dsh-app-boot@${APP_BOOT_VERSION}\n`);
  execFileSync(
    'npm',
    ['install', '--no-save', '--no-audit', '--no-fund', '--prefix', work, `@deepseek-ai/dsh-app-boot@${APP_BOOT_VERSION}`],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );

  const bootLib = join(work, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib');
  const source = readFileSync(join(bootLib, 'index.js'), 'utf8');
  const region = source.match(/\/\/#region lib\/types\/plugin-compatibility\.js[\s\S]*?\/\/#endregion/);
  if (region === null) {
    console.error('compat-gate: plugin-compatibility region not found in app-boot — the runtime layout changed');
    process.exit(1);
  }
  // Prepend the three imports the region expects; it must live in the original
  // `lib/` directory so `getDshRuntimeVersion()` can read the package version.
  writeFileSync(
    join(bootLib, 'plugin-compat.mjs'),
    'import * as fs from "node:fs";\nimport { fileURLToPath } from "node:url";\nimport semver from "semver";\n' +
      region[0] +
      '\nexport { evaluatePluginCompatibility };\n',
    'utf8',
  );

  const runner = join(work, 'run.mjs');
  writeFileSync(
    runner,
    `import { readFileSync } from "node:fs";
import { evaluatePluginCompatibility } from ${JSON.stringify(join(bootLib, 'plugin-compat.mjs'))};
const manifest = JSON.parse(readFileSync(${JSON.stringify(manifestPath)}, "utf8"));
for (const entry of JSON.parse(process.argv[2])) {
  const issue = evaluatePluginCompatibility(manifest, {}, entry.runtime);
  console.log((issue ? "DENY" : "ALLOW") + " " + entry.runtime + (issue ? " " + JSON.stringify(issue.requirements) : ""));
}
`,
    'utf8',
  );

  const out = execFileSync('node', [runner, JSON.stringify(MATRIX)], { encoding: 'utf8' });
  const rows = out.trim().split('\n');
  let failed = false;
  rows.forEach((row, index) => {
    const [verdict, runtime] = row.split(' ');
    const expected = MATRIX[index].expect;
    const ok = verdict === expected;
    if (!ok) failed = true;
    console.log(`${ok ? 'ok  ' : 'FAIL'}  engines.dsh @ ${runtime}: ${verdict} (expected ${expected})${ok ? '' : '  ' + row.slice(verdict.length + runtime.length + 2)}`);
  });
  console.log(`compat-gate: manifest engines.dsh = ${JSON.stringify(JSON.parse(readFileSync(manifestPath, 'utf8')).engines?.dsh)}`);
  process.exit(failed ? 1 : 0);
} finally {
  rmSync(work, { recursive: true, force: true });
}
