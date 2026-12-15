/**
 * Pure-function tests for the host half's helpers. `node --test test/`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSettings,
  resolveWindow,
  completionLimit,
  withFields,
  authorityOf,
  canonicalTrustedAuthority,
  hostnameOfAuthority,
  isLoopbackHostname,
  isLoopbackAddress,
  isSameAuthorityOrigin,
  isTrustedRequest,
} from '../index.js';

const settings = normalizeSettings({});

test('normalizeSettings clamps, dedupes, sorts and caps presets', () => {
  const s = normalizeSettings({
    presets: [307200, 307200, 131072, 0, -5, 1.5, 'x'],
    completionRatio: 5,
    headroomTokens: -1,
    minimumWindow: 1,
  });
  assert.deepEqual(s.presets, [131072, 307200]);
  assert.equal(s.completionRatio, 0.9);
  assert.equal(s.headroomTokens, 0);
  assert.equal(s.minimumWindow, 8192);

  const many = normalizeSettings({ presets: Array.from({ length: 100 }, (_, i) => i + 1) });
  assert.equal(many.presets.length, 32);
});

test('normalizeSettings falls back to defaults for garbage', () => {
  const s = normalizeSettings(null);
  assert.deepEqual(s.presets, [307200]);
  assert.equal(s.completionRatio, 0.25);
  assert.equal(s.headroomTokens, 65536);
  assert.equal(s.minimumWindow, 131072);
});

test('resolveWindow shrinks to the override and reports whether it changed', () => {
  assert.deepEqual(resolveWindow(1_000_000, 307200), { effective: 307200, changed: true });
  assert.deepEqual(resolveWindow(200_000, 307200), { effective: 200_000, changed: false });
  assert.deepEqual(resolveWindow(307200, 307200), { effective: 307200, changed: false });
  assert.deepEqual(resolveWindow(undefined, 307200), { effective: 307200, changed: true });
  assert.deepEqual(resolveWindow(0, 307200), { effective: 307200, changed: true });
});

test('completionLimit keeps the budget inside the window, even for tiny windows', () => {
  const limit = completionLimit(settings, 307200, undefined);
  assert.equal(limit, Math.floor(307200 * 0.25));
  for (const window of [1, 2, 300, 511, 512, 1024, 8192, 307200]) {
    const value = completionLimit(settings, window, undefined);
    assert.ok(value >= 1, `window ${window} -> ${value}`);
    assert.ok(value <= window - 1 || window === 1, `window ${window} budget ${value} must fit`);
  }
  // An explicit smaller request is honoured; a larger one is clamped.
  assert.equal(completionLimit(settings, 307200, 100), 100);
  assert.equal(completionLimit(settings, 307200, 10_000_000), limit);
  assert.equal(completionLimit(settings, 307200, 0), limit);
});

test('withFields preserves prototype and descriptors while replacing fields', () => {
  class Header {
    get doubled() {
      return 2;
    }
  }
  const hidden = Object.defineProperty({ config: { maxTokens: 5 } }, 'secret', { value: 42, enumerable: false });
  Object.setPrototypeOf(hidden, Header.prototype);
  const copy = withFields(hidden, { config: { maxTokens: 9 } });
  assert.equal(copy.config.maxTokens, 9);
  assert.equal(copy.secret, 42);
  assert.equal(Object.keys(copy).includes('secret'), false);
  assert.equal(copy.doubled, 2);
  assert.ok(Object.isFrozen(copy));
});

test('authorityOf normalizes Host headers', () => {
  assert.equal(authorityOf('Example.COM'), 'example.com');
  assert.equal(authorityOf('example.com:80'), 'example.com');
  assert.equal(authorityOf('127.0.0.1:8080'), '127.0.0.1:8080');
  assert.equal(authorityOf('[::1]:1234'), '[::1]:1234');
  assert.equal(authorityOf(''), undefined);
  assert.equal(authorityOf(undefined), undefined);
});

test('canonicalTrustedAuthority rejects userinfo and path forms', () => {
  assert.equal(canonicalTrustedAuthority('trusted.example:8443'), 'trusted.example:8443');
  assert.equal(canonicalTrustedAuthority('TRUSTED.example'), 'trusted.example');
  assert.equal(canonicalTrustedAuthority('user@trusted.example'), undefined);
  assert.equal(canonicalTrustedAuthority('trusted.example/path'), undefined);
  assert.equal(canonicalTrustedAuthority(''), undefined);
});

test('hostnameOfAuthority splits host and port, keeping IPv6 brackets', () => {
  assert.equal(hostnameOfAuthority('example.com:8080'), 'example.com');
  assert.equal(hostnameOfAuthority('[::1]:8080'), '[::1]');
  assert.equal(hostnameOfAuthority('[::1]'), '[::1]');
  assert.equal(hostnameOfAuthority('example.com'), 'example.com');
});

test('isLoopbackHostname follows the platform rule', () => {
  assert.equal(isLoopbackHostname('localhost'), true);
  assert.equal(isLoopbackHostname('LOCALHOST'), true);
  assert.equal(isLoopbackHostname('[::1]'), true);
  assert.equal(isLoopbackHostname('::1'), true);
  assert.equal(isLoopbackHostname('127.0.0.1'), true);
  assert.equal(isLoopbackHostname('127.1.2.3'), true);
  // The unspecified addresses are NOT loopback (the old implementation lied).
  assert.equal(isLoopbackHostname('0.0.0.0'), false);
  assert.equal(isLoopbackHostname('::'), false);
  assert.equal(isLoopbackHostname('127.1.2.999'), false);
  assert.equal(isLoopbackHostname('128.0.0.1'), false);
  assert.equal(isLoopbackHostname('example.com'), false);
});

test('isLoopbackAddress tolerates unknown carriers but checks real addresses', () => {
  assert.equal(isLoopbackAddress(undefined), true);
  assert.equal(isLoopbackAddress(''), true);
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('192.168.1.7'), false);
});

test('isSameAuthorityOrigin compares full authority and requires http(s)', () => {
  assert.equal(isSameAuthorityOrigin('http://example.com:8080', 'example.com:8080'), true);
  assert.equal(isSameAuthorityOrigin('https://example.com:8443', 'example.com:8443'), true);
  assert.equal(isSameAuthorityOrigin('http://example.com:9999', 'example.com:8080'), false);
  assert.equal(isSameAuthorityOrigin('file://example.com:8080', 'example.com:8080'), false);
  assert.equal(isSameAuthorityOrigin('not a url', 'example.com:8080'), false);
});

function req({ host, origin, site, remote = '127.0.0.1' }) {
  const headers = { host };
  if (origin !== undefined) headers.origin = origin;
  if (site !== undefined) headers['sec-fetch-site'] = site;
  return { headers, socket: { remoteAddress: remote } };
}

test('isTrustedRequest: loopback access', () => {
  assert.equal(isTrustedRequest(req({ host: '127.0.0.1:8080' }), undefined), true);
  assert.equal(isTrustedRequest(req({ host: 'localhost:8080' }), undefined), true);
  // Spoofed loopback Host from a remote socket is rejected.
  assert.equal(isTrustedRequest(req({ host: '127.0.0.1:8080', remote: '192.168.1.7' }), undefined), false);
  // The unspecified addresses no longer pass as "loopback".
  assert.equal(isTrustedRequest(req({ host: '0.0.0.0:8080' }), undefined), false);
  assert.equal(isTrustedRequest(req({ host: ':::8080' }), undefined), false);
});

test('isTrustedRequest: trusted hosts match by full authority', () => {
  const hosts = ['trusted.example:8443'];
  assert.equal(isTrustedRequest(req({ host: 'trusted.example:8443', remote: '10.0.0.5' }), hosts), true);
  // A different port is a different authority.
  assert.equal(isTrustedRequest(req({ host: 'trusted.example:9999', remote: '10.0.0.5' }), hosts), false);
  // Unknown Host header forms fail closed.
  assert.equal(isTrustedRequest(req({ host: 'trusted.example:8443', remote: '10.0.0.5' }), ['user@trusted.example:8443']), false);
});

test('isTrustedRequest: origin and fetch-site fences', () => {
  const loop = req({ host: '127.0.0.1:8080' });
  assert.equal(isTrustedRequest({ ...loop, headers: { ...loop.headers, origin: 'dsh-app://app' } }, undefined), true);
  assert.equal(isTrustedRequest({ ...loop, headers: { ...loop.headers, origin: 'http://127.0.0.1:8080' } }, undefined), true);
  assert.equal(isTrustedRequest({ ...loop, headers: { ...loop.headers, origin: 'http://127.0.0.1:9999' } }, undefined), false);
  assert.equal(isTrustedRequest({ ...loop, headers: { ...loop.headers, origin: 'http://evil.example' } }, undefined), false);
  assert.equal(isTrustedRequest({ ...loop, headers: { ...loop.headers, origin: 'file://127.0.0.1:8080' } }, undefined), false);
  assert.equal(isTrustedRequest({ ...loop, headers: { ...loop.headers, 'sec-fetch-site': 'cross-site' } }, undefined), false);
  assert.equal(isTrustedRequest({ headers: {} }, undefined), false);
});
