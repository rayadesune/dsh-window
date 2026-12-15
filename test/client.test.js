/**
 * Client-half tests: the bundle must stay loadable as a classic script, and its
 * pure helpers must format/fill predictably. `node --test test/`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

function loadClient({ withLoader = true } = {}) {
  let captured = null;
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    fetch: async () => {
      throw new Error('no network in tests');
    },
    document: {
      baseURI: 'http://127.0.0.1:8080/app/index.html',
      createElement: () => ({ dataset: {} }),
      head: { appendChild() {} },
    },
  };
  if (withLoader) {
    sandbox.window = {
      __ModuleLoader__: {
        load(spec) {
          captured = spec;
        },
      },
    };
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  if (captured === null) return { spec: null, plugin: null };
  const require = (id) => {
    if (id === 'react') return { createElement: () => null };
    return { Menu: () => null };
  };
  return { spec: captured, plugin: captured.factory(require) };
}

test('client.js loads as a classic script and registers under the package name', () => {
  const { spec, plugin } = loadClient();
  assert.equal(spec.id, '@rayadesu/dsh-window');
  // Spread into a host-realm array: vm-realm arrays fail deepStrictEqual on
  // prototype identity even when the contents match.
  assert.deepEqual([...plugin.inject], ['slots', 'locale']);
  assert.equal(typeof plugin.apply, 'function');
});

test('client.js survives without the module loader (Node import / missing window)', () => {
  assert.doesNotThrow(() => loadClient({ withLoader: false }));
});

test('formatTokens renders the shipped sizes', () => {
  const { plugin } = loadClient();
  const { formatTokens } = plugin.__test;
  assert.equal(formatTokens(307200), '300K');
  assert.equal(formatTokens(1048576), '1M');
  assert.equal(formatTokens(3145728), '3M');
  assert.equal(formatTokens(1536), '1.5K');
  assert.equal(formatTokens(512), '512');
  assert.equal(formatTokens(0), '');
  assert.equal(formatTokens(-5), '');
  assert.equal(formatTokens(Number.NaN), '');
  assert.equal(formatTokens('300'), '');
});

test('fill substitutes known variables and keeps unknown placeholders', () => {
  const { plugin } = loadClient();
  const { fill } = plugin.__test;
  assert.equal(fill('a {x} {y}', { x: 1 }), 'a 1 {y}');
  assert.equal(fill('none', { x: 1 }), 'none');
  assert.equal(fill('{x}{x}', { x: 'ok' }), 'okok');
});
