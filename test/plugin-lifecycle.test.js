/**
 * Lifecycle tests for the host half: seam patch/restore, per-session window
 * attribution under interleaved compactions, the request-header clamp and the
 * local HTTP API (trust fence included). `node --test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, completionLimit, normalizeSettings } from '../index.js';

const BASE_WINDOW = 1_000_000;

class FakeSession {
  constructor(id) {
    this.id = id;
    this.header = { config: { maxTokens: 100_000, provider: 'p', model: 'm' } };
    this.requestHeaderCalls = [];
  }
  requestHeader(...args) {
    this.requestHeaderCalls.push(args);
    return this.header;
  }
}

class FakeLlm {
  constructor() {
    this.baseWindow = BASE_WINDOW;
    this.onResolve = null;
  }
  async prepareCall(config, signal, configure) {
    const controls = { temperature: 0.3, maxTokens: 100_000 };
    const modelInfo = { context: { contextWindow: this.baseWindow }, defaultMaxTokens: 8192 };
    // The shipped contract REPLACES the controls with the callback's return.
    const produced = typeof configure === 'function' ? configure(controls, modelInfo) : controls;
    const resolved = { ...produced, provider: 'p', model: 'm' };
    return Object.freeze({
      config: Object.freeze(resolved),
      context: Object.freeze({ contextWindow: this.baseWindow }),
      stream() {
        return 'stream';
      },
    });
  }
  async resolveModelInfo(provider, model, signal) {
    if (typeof this.onResolve === 'function') await this.onResolve(provider, model, signal);
    return { context: { contextWindow: this.baseWindow }, defaultMaxTokens: 8192 };
  }
}

class FakeEngine {
  constructor(llm) {
    this.llm = llm;
    this.config = { thresholdRatio: 0.8, headroomTokens: 65_536 };
    this.pricings = [];
    this.gates = new Map();
  }
  async compactIfNeeded(agent, trigger, signal) {
    return this.price(agent);
  }
  async compactNow(agent, signal) {
    return this.price(agent);
  }
  async price(agent) {
    const gate = this.gates.get(agent.session.id);
    if (gate !== undefined) await gate.promise;
    const info = await this.llm.resolveModelInfo('p', 'm');
    const header = agent.session.requestHeader();
    this.pricings.push({
      sessionId: agent.session.id,
      window: info.context.contextWindow,
      reserved: header?.config?.maxTokens,
      ratio: this.config.thresholdRatio,
      headroom: this.config.headroomTokens,
    });
    return null;
  }
  hold(sessionId) {
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    this.gates.set(sessionId, { promise, release });
    return release;
  }
}

const PRISTINE = {
  requestHeader: FakeSession.prototype.requestHeader,
  prepareCall: FakeLlm.prototype.prepareCall,
  resolveModelInfo: FakeLlm.prototype.resolveModelInfo,
  compactIfNeeded: FakeEngine.prototype.compactIfNeeded,
  compactNow: FakeEngine.prototype.compactNow,
};

function makeHarness() {
  const llm = new FakeLlm();
  const engine = new FakeEngine(llm);
  const routes = [];
  const listeners = [];
  const disposers = [];
  const agentsList = [];
  let currentInitiator;
  const ctx = {
    llm,
    agents: {
      currentInitiator: () => currentInitiator,
      list: () => agentsList,
    },
    logger: { warn() {} },
    webRuntime: { trustedHosts: ['trusted.example:8443'] },
    effect(fn, label) {
      disposers.push({ d: fn(), label });
    },
    on(event, cb) {
      listeners.push({ event, cb });
      return () => {};
    },
    inject(deps, cb) {
      const scope = {
        effect(fn, label) {
          disposers.push({ d: fn(), label });
        },
      };
      if (deps[0] === 'compaction') scope.compaction = engine;
      if (deps[0] === 'webServer') {
        scope.webServer = {
          register(route) {
            routes.push(route);
            return () => {
              route.disposed = true;
            };
          },
        };
      }
      cb(scope);
    },
  };
  return {
    ctx,
    llm,
    engine,
    routes,
    listeners,
    agentsList,
    setInitiator(agent) {
      currentInitiator = agent;
    },
    disposeAll() {
      for (const entry of disposers) if (typeof entry.d === 'function') entry.d();
    },
  };
}

function call(routes, { method = 'GET', url, body, headers = {}, remote = '127.0.0.1' } = {}) {
  const path = url.split('?')[0];
  const route = routes.find((r) => r.path === path);
  assert.ok(route, `route ${path} not registered`);
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:8080', ...headers },
    socket: { remoteAddress: remote },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    },
  };
  const out = { headers: {} };
  const done = new Promise((resolve) => {
    route.handler(req, {
      statusCode: 0,
      headersSent: false,
      setHeader(key, value) {
        out.headers[key.toLowerCase()] = value;
      },
      end(text) {
        out.status = this.statusCode;
        out.body = text === undefined ? null : JSON.parse(text);
        resolve(out);
      },
    });
  });
  return done;
}

function start() {
  // Tests share class prototypes across harnesses: reset to the pristine
  // methods first so a previous harness's patches can never stack on top.
  FakeSession.prototype.requestHeader = PRISTINE.requestHeader;
  FakeLlm.prototype.prepareCall = PRISTINE.prepareCall;
  FakeLlm.prototype.resolveModelInfo = PRISTINE.resolveModelInfo;
  FakeEngine.prototype.compactIfNeeded = PRISTINE.compactIfNeeded;
  FakeEngine.prototype.compactNow = PRISTINE.compactNow;
  const harness = makeHarness();
  const sessions = {};
  for (const id of ['session-a', 'session-b', 'session-c']) {
    sessions[id] = new FakeSession(id);
    harness.agentsList.push({ session: sessions[id] });
  }
  apply(harness.ctx, {});
  return { ...harness, sessions, pristine: PRISTINE };
}

test('seams are patched on apply and restored exactly on dispose', () => {
  const h = start();
  assert.notEqual(h.llm.prepareCall, h.pristine.prepareCall);
  assert.notEqual(FakeSession.prototype.requestHeader, h.pristine.requestHeader);
  assert.notEqual(FakeEngine.prototype.compactIfNeeded, h.pristine.compactIfNeeded);

  h.disposeAll();
  assert.equal(h.llm.prepareCall, h.pristine.prepareCall);
  assert.equal(h.llm.resolveModelInfo, h.pristine.resolveModelInfo);
  assert.equal(FakeSession.prototype.requestHeader, h.pristine.requestHeader);
  assert.equal(FakeEngine.prototype.compactIfNeeded, h.pristine.compactIfNeeded);
  assert.equal(FakeEngine.prototype.compactNow, h.pristine.compactNow);
  assert.equal(h.engine.config.thresholdRatio, 0.8);
});

test('override shrinks the window and clamps maxTokens; plain sessions pass through', async () => {
  const h = start();
  h.setInitiator({ session: h.sessions['session-a'] });
  await call(h.routes, {
    method: 'POST',
    url: '/dsh-window/api/set',
    body: { sessionId: 'session-a', provider: 'p', model: 'm', window: 307200 },
  });

  const preparedA = await h.llm.prepareCall({}, undefined, undefined);
  assert.equal(preparedA.context.contextWindow, 307200);
  const limit = completionLimit(normalizeSettings({}), 307200, 100_000);
  assert.equal(preparedA.config.maxTokens, limit);
  assert.equal(preparedA.config.temperature, 0.3);
  assert.ok(Object.isFrozen(preparedA));

  h.setInitiator({ session: h.sessions['session-b'] });
  const preparedB = await h.llm.prepareCall({}, undefined, undefined);
  assert.equal(preparedB.context.contextWindow, BASE_WINDOW);
  assert.equal(preparedB.config.maxTokens, 100_000);
});

test('a void configure callback does not collapse the controls', async () => {
  const h = start();
  h.setInitiator({ session: h.sessions['session-a'] });
  await call(h.routes, {
    method: 'POST',
    url: '/dsh-window/api/set',
    body: { sessionId: 'session-a', provider: 'p', model: 'm', window: 307200 },
  });
  const prepared = await h.llm.prepareCall({}, undefined, () => undefined);
  assert.equal(prepared.config.temperature, 0.3);
  assert.equal(typeof prepared.config.maxTokens, 'number');
});

test('requestHeader forwards arguments and clamps to the reservation', async () => {
  const h = start();
  h.setInitiator({ session: h.sessions['session-a'] });
  await call(h.routes, {
    method: 'POST',
    url: '/dsh-window/api/set',
    body: { sessionId: 'session-a', provider: 'p', model: 'm', window: 307200 },
  });
  await h.llm.prepareCall({}, undefined, undefined);
  const header = h.sessions['session-a'].requestHeader('tag-1');
  assert.deepEqual(h.sessions['session-a'].requestHeaderCalls[0], ['tag-1']);
  const limit = completionLimit(normalizeSettings({}), 307200, 100_000);
  assert.equal(header.config.maxTokens, limit);
  // Sessions without an override are untouched.
  assert.equal(h.sessions['session-b'].requestHeader().config.maxTokens, 100_000);
});

test('interleaved compactions never cross-attribute llm calls', async () => {
  const h = start();
  const a = { session: h.sessions['session-a'] };
  const b = { session: h.sessions['session-b'] };
  await call(h.routes, {
    method: 'POST',
    url: '/dsh-window/api/set',
    body: { sessionId: 'session-a', provider: 'p', model: 'm', window: 307200 },
  });

  const releaseA = h.engine.hold('session-a');
  const compactionA = h.engine.compactIfNeeded(a, 'pressure', undefined);

  // While A's compaction is in flight, B's ordinary call must see NO override.
  h.setInitiator(b);
  const infoB = await h.llm.resolveModelInfo('p', 'm');
  assert.equal(infoB.context.contextWindow, BASE_WINDOW, 'sibling session must not inherit the override');
  const preparedB = await h.llm.prepareCall({}, undefined, undefined);
  assert.equal(preparedB.context.contextWindow, BASE_WINDOW, 'sibling prepared call must not inherit the override');

  // A second compaction running concurrently keeps its own attribution too.
  const compactionB = h.engine.compactNow(b, undefined);
  releaseA();
  await Promise.all([compactionA, compactionB]);

  const pricingA = h.engine.pricings.find((p) => p.sessionId === 'session-a');
  const pricingB = h.engine.pricings.find((p) => p.sessionId === 'session-b');
  assert.equal(pricingA.window, 307200);
  assert.equal(pricingA.reserved, 0, 'an overriding session prices with a zero reservation');
  assert.equal(pricingA.ratio, 1);
  // DSH 0.4.0: the minimal valid headroom for the default minSummaryTokens (16384).
  assert.equal(pricingA.headroom, 21_846);
  assert.equal(pricingB.window, BASE_WINDOW);
  assert.equal(pricingB.reserved, 100_000, 'an ordinary session keeps its real reservation');
  assert.equal(pricingB.ratio, 0.8);
  assert.equal(pricingB.headroom, 65_536);
});

test('an override that no longer shrinks does not flip the compaction policy', async () => {
  const h = start();
  const a = { session: h.sessions['session-a'] };
  await call(h.routes, {
    method: 'POST',
    url: '/dsh-window/api/set',
    body: { sessionId: 'session-a', provider: 'p', model: 'm', window: 307200 },
  });
  // The model switches to one whose catalog window is BELOW the override.
  h.llm.baseWindow = 200_000;
  await h.engine.compactIfNeeded(a, 'pressure', undefined);
  const pricing = h.engine.pricings.at(-1);
  assert.equal(pricing.window, 200_000);
  assert.equal(pricing.ratio, 0.8, 'no-op overrides keep the shipped policy');
  assert.equal(pricing.headroom, 65_536);
  assert.equal(pricing.reserved, 100_000);
});

test('catalog lookups are cached per provider:model', async () => {
  const h = start();
  let resolves = 0;
  h.llm.onResolve = async () => {
    resolves += 1;
  };
  for (let i = 0; i < 3; i += 1) {
    await call(h.routes, {
      url: '/dsh-window/api/state?sessionId=session-a&provider=p&model=m-cache',
    });
  }
  assert.equal(resolves, 1, 'repeat state reads must not repeat adapter lookups');
});

test('HTTP API: trust fence and validation', async () => {
  const h = start();
  // Spoofed loopback Host from a remote socket.
  let out = await call(h.routes, {
    url: '/dsh-window/api/state?sessionId=session-a',
    remote: '192.168.1.7',
  });
  assert.equal(out.status, 403);
  // Unspecified addresses are not loopback.
  out = await call(h.routes, {
    url: '/dsh-window/api/state?sessionId=session-a',
    headers: { host: '0.0.0.0:8080' },
  });
  assert.equal(out.status, 403);
  // Cross-site fetches are refused.
  out = await call(h.routes, {
    url: '/dsh-window/api/state?sessionId=session-a',
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(out.status, 403);
  // Same-host origin on another port is refused (full-authority compare).
  out = await call(h.routes, {
    url: '/dsh-window/api/state?sessionId=session-a',
    headers: { origin: 'http://127.0.0.1:9999' },
  });
  assert.equal(out.status, 403);
  // The Electron app origin is allowed.
  out = await call(h.routes, {
    url: '/dsh-window/api/state?sessionId=session-a',
    headers: { origin: 'dsh-app://app' },
  });
  assert.equal(out.status, 200);
  // A trusted host authority is allowed from a remote socket.
  out = await call(h.routes, {
    url: '/dsh-window/api/state?sessionId=session-a',
    headers: { host: 'trusted.example:8443' },
    remote: '10.0.0.5',
  });
  assert.equal(out.status, 200);
  // Invalid session ids are a client error, not a silent "no session".
  out = await call(h.routes, { url: '/dsh-window/api/state?sessionId=%20bad%20id' });
  assert.equal(out.status, 400);
  // Unknown methods and bodies.
  out = await call(h.routes, { method: 'POST', url: '/dsh-window/api/state' });
  assert.equal(out.status, 405);
  out = await call(h.routes, { method: 'POST', url: '/dsh-window/api/set', body: '{not json' });
  assert.equal(out.status, 400);
  assert.equal(out.body.error, 'invalid JSON body');
  out = await call(h.routes, {
    method: 'POST',
    url: '/dsh-window/api/set',
    body: { sessionId: 'session-a', provider: 'p', model: 'm', window: 0 },
  });
  assert.equal(out.status, 400);
  // Small-window models stay settable (no minimumWindow dead zone).
  h.llm.baseWindow = 100_000;
  out = await call(h.routes, {
    method: 'POST',
    url: '/dsh-window/api/set',
    body: { sessionId: 'session-c', provider: 'p', model: 'm-small', window: 90_000 },
  });
  assert.equal(out.status, 200);
  assert.equal(out.body.effective, 90_000);
});

test('health reports seam status and diagnostics', async () => {
  const h = start();
  const out = await call(h.routes, { url: '/dsh-window/api/health' });
  assert.equal(out.status, 200);
  assert.equal(out.body.diagnostics.seams.llm, 'active');
  assert.match(out.body.diagnostics.seams.webRoutes, /active/);
  assert.ok(out.body.settings.presets.length >= 1);
});

test('agent disposal forgets the override and its reservation', async () => {
  const h = start();
  await call(h.routes, {
    method: 'POST',
    url: '/dsh-window/api/set',
    body: { sessionId: 'session-a', provider: 'p', model: 'm', window: 307200 },
  });
  const dispose = h.listeners.find((l) => l.event === 'agent/disposed');
  dispose.cb({ agent: { session: h.sessions['session-a'] } });
  const out = await call(h.routes, {
    url: '/dsh-window/api/state?sessionId=session-a&provider=p&model=m-disposed',
  });
  assert.equal(out.body.override, null);
});
