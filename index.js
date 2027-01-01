/**
 * dsh-window — host half.
 *
 * One job, two levers, both session-scoped and memory-only:
 *
 *  1. **Window** — `llm.prepareCall` / `llm.resolveModelInfo` are wrapped so the
 *     active session's `context.contextWindow` is the override, with `maxTokens`
 *     clamped to fit it. The frozen prepared call stays internally consistent
 *     because `maxTokens` is changed through the supported `configure` callback.
 *  2. **Compaction threshold** — `compaction-basic` prices pressure from the
 *     routed window with its own defaults (0.9 × window, capped by
 *     `window - headroom`). Those are tuned for the catalog window, so an
 *     override also swaps the policy object it reads: ratio 1 with the smallest
 *     headroom that still leaves a summary request minSummaryTokens of output,
 *     so the threshold sits just under the selected window itself. Sessions
 *     without an override keep the shipped policy object untouched.
 *
 * `Session#requestHeader` is clamped while an override is live so the request
 * envelope never reserves more output than the smaller window can hold.
 *
 * Attribution of an `llm` call to its session runs through `AsyncLocalStorage`
 * inside compaction runs (concurrent compactions cannot cross-attribute), with
 * `agents.currentInitiator()` as the fallback for ordinary calls.
 *
 * Every seam is prototype-patched and restored on unload. Nothing is written to
 * the Profile or to the session log; a new session starts at the catalog value.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const API_PREFIX = '/dsh-window/api';
const MAX_REQUEST_BODY = 64 * 1024;
const MAX_TRACKED_SESSIONS = 512;
const MAX_CATALOG_CACHE = 64;
const CATALOG_TTL_MS = 60 * 1000;
const CATALOG_TIMEOUT_MS = 3 * 1000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,200}$/;
/** compaction-basic's shipped pressure ratio and headroom (DSH 0.4.0); report-only. */
const OFFICIAL_THRESHOLD_RATIO = 0.9;
const OFFICIAL_HEADROOM_TOKENS = 32768;
const DEFAULT_SETTINGS = {
  presets: [307200],
  completionRatio: 0.25,
  headroomTokens: 65536,
  minimumWindow: 131072,
  // Local patch: when > 0, every session without an explicit override uses
  // this window (min'ed with the model's catalog window) instead of following
  // the model default. 0 keeps stock behaviour.
  defaultWindow: 0,
};

export const name = 'dsh-window';

/** The LLM registry/stream service and the Agent registry (for session attribution). */
export const inject = ['llm', 'agents'];

/**
 * Compaction calls carry their session explicitly; concurrent compactions each
 * run in their own async scope, so interleaved engine runs cannot
 * cross-attribute their `llm` calls.
 */
const compactionScope = new AsyncLocalStorage();

export function apply(ctx, config) {
  const settings = normalizeSettings(config);
  /** Headroom of the override policy view, learned from the engine config. */
  let overrideHeadroom = summaryHeadroom(undefined);
  /** sessionId -> requested context window */
  const overrides = new Map();
  /** sessionId -> output reservation derived from the last resolution */
  const reservations = new Map();
  /** sessions whose override currently *shrinks* the routed window */
  const effectiveOverrides = new Set();
  const diagnostics = {
    prepareCalls: 0,
    resolveCalls: 0,
    applied: 0,
    lastSessionId: null,
    lastWindow: null,
    policyViewHits: 0,
    headerPatchMisses: 0,
    lastError: null,
    seams: { llm: 'pending', requestHeader: 'pending', compaction: 'pending', webRoutes: 'pending' },
  };

  function warn(message) {
    try {
      const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-window') : ctx.logger;
      logger?.warn?.(message);
    } catch {
      /* logging is best effort */
    }
  }

  const llm = ctx.llm;
  const llmPrototype = prototypeOf(llm);
  if (llmPrototype === undefined) {
    diagnostics.seams.llm = 'skipped: llm service has no usable prototype';
    warn(diagnostics.seams.llm);
    return;
  }
  const shippedPrepareCall = llmPrototype.prepareCall;
  const shippedResolveModelInfo = llmPrototype.resolveModelInfo;
  if (typeof shippedPrepareCall !== 'function' || typeof shippedResolveModelInfo !== 'function') {
    diagnostics.seams.llm = 'skipped: prepareCall/resolveModelInfo missing on the llm prototype';
    warn(diagnostics.seams.llm);
    return;
  }
  diagnostics.seams.llm = 'active';

  // ------------------------------------------------------------- attribution

  function initiatorSessionId() {
    try {
      const sessionId = ctx.agents.currentInitiator()?.session?.id;
      return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined;
    } catch {
      /* no initiator boundary, or the registry is shutting down */
      return undefined;
    }
  }

  /** The session an `llm` call belongs to: the compaction scope wins. */
  function activeSessionId() {
    return compactionScope.getStore()?.sessionId ?? initiatorSessionId();
  }

  function requestedWindow() {
    const sessionId = activeSessionId();
    if (sessionId === undefined) return undefined;
    const explicit = overrides.get(sessionId);
    const requested = explicit === undefined
      ? (settings.defaultWindow > 0 ? settings.defaultWindow : undefined)
      : explicit;
    return requested === undefined ? undefined : { sessionId, requested };
  }

  /** Override value the UI/status should report for a session. */
  function requestedFor(sessionId) {
    const explicit = overrides.get(sessionId);
    if (explicit !== undefined) return explicit;
    return settings.defaultWindow > 0 ? settings.defaultWindow : undefined;
  }

  /** Record whether the override actually shrank the window in the last resolution. */
  function markEffective(sessionId, effective) {
    if (effective === true) {
      effectiveOverrides.delete(sessionId);
      effectiveOverrides.add(sessionId);
    } else {
      effectiveOverrides.delete(sessionId);
    }
  }

  /**
   * Remember the output reservation for one session. `authoritative` (a real
   * prepared request) overwrites; a resolve-only default fills the gap without
   * clobbering the budget an actual request already established.
   */
  function remember(sessionId, maxTokens, authoritative) {
    if (authoritative !== true && reservations.has(sessionId)) return;
    reservations.delete(sessionId);
    reservations.set(sessionId, maxTokens);
    while (reservations.size > MAX_TRACKED_SESSIONS) {
      const oldest = reservations.keys().next();
      if (oldest.done === true) break;
      reservations.delete(oldest.value);
    }
    diagnostics.applied += 1;
    diagnostics.lastSessionId = sessionId;
    diagnostics.lastWindow = maxTokens;
  }

  /** sessionId -> timer; one slot per session so concurrent runs cannot stomp. */
  const zeroReservations = new Map();

  function forget(sessionId) {
    overrides.delete(sessionId);
    reservations.delete(sessionId);
    effectiveOverrides.delete(sessionId);
    const timer = zeroReservations.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      zeroReservations.delete(sessionId);
    }
  }

  // ------------------------------------------------------- window arithmetic

  // -------------------------------------------------------------- llm seams

  function patchedPrepareCall(...args) {
    diagnostics.prepareCalls += 1;
    const configure = args[2];
    const active = requestedWindow();
    if (active === undefined) return shippedPrepareCall.apply(this, args);
    let resolution;
    const configureCall = (controls, modelInfo) => {
      resolution = resolveWindow(modelInfo?.context?.contextWindow, active.requested);
      diagnostics.lastWindow = resolution.effective;
      // The shipped contract replaces the whole controls object with the
      // callback's return ({...configure(...), provider, model}); a void return
      // would collapse every control. Fall back to the untouched controls.
      const produced = typeof configure === 'function' ? configure(controls, modelInfo) : controls;
      const seeded = produced !== null && typeof produced === 'object' ? produced : controls;
      if (resolution.changed !== true) return seeded;
      return {
        ...seeded,
        maxTokens: completionLimit(settings, resolution.effective, seeded?.maxTokens ?? modelInfo?.defaultMaxTokens),
      };
    };
    const forward = [...args];
    forward[2] = configureCall;
    return Promise.resolve(shippedPrepareCall.apply(this, forward)).then((prepared) => {
      if (resolution !== undefined) markEffective(active.sessionId, resolution.changed);
      if (resolution === undefined || resolution.changed !== true) return prepared;
      remember(active.sessionId, completionLimit(settings, resolution.effective, prepared?.config?.maxTokens), true);
      if (prepared?.context === undefined || prepared.context === null) return prepared;
      return withFields(prepared, {
        context: withFields(prepared.context, { contextWindow: resolution.effective }),
      });
    });
  }

  function patchedResolveModelInfo(...args) {
    diagnostics.resolveCalls += 1;
    const active = requestedWindow();
    if (active === undefined) return shippedResolveModelInfo.apply(this, args);
    return Promise.resolve(shippedResolveModelInfo.apply(this, args)).then((info) => {
      const resolution = resolveWindow(info?.context?.contextWindow, active.requested);
      markEffective(active.sessionId, resolution.changed);
      if (resolution.changed !== true) return info;
      // compaction-basic reads the completion reservation from
      // `session.requestHeader().config.maxTokens` inside this same async span.
      // In DSH 0.4.0 it no longer enters the pressure threshold; zero it for the
      // override span all the same.
      if (compactionScope.getStore()?.sessionId === active.sessionId) armZeroReservation(active.sessionId);
      const defaultMaxTokens = completionLimit(settings, resolution.effective, info?.defaultMaxTokens);
      remember(active.sessionId, defaultMaxTokens, false);
      return withFields(info, {
        context: withFields(info?.context ?? {}, { contextWindow: resolution.effective }),
        defaultMaxTokens,
      });
    });
  }

  ctx.effect(() => {
    llmPrototype.prepareCall = patchedPrepareCall;
    llmPrototype.resolveModelInfo = patchedResolveModelInfo;
    return () => {
      if (llmPrototype.prepareCall === patchedPrepareCall) llmPrototype.prepareCall = shippedPrepareCall;
      if (llmPrototype.resolveModelInfo === patchedResolveModelInfo) {
        llmPrototype.resolveModelInfo = shippedResolveModelInfo;
      }
    };
  }, 'dsh-window: llm seams');

  // ------------------------------------------------------- request envelope

  function armZeroReservation(sessionId) {
    const existing = zeroReservations.get(sessionId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      zeroReservations.delete(sessionId);
    }, 0);
    zeroReservations.set(sessionId, timer);
  }

  ctx.effect(
    () => () => {
      for (const timer of zeroReservations.values()) clearTimeout(timer);
      zeroReservations.clear();
    },
    'dsh-window: zero-reservation timers',
  );

  function clampHeader(header, sessionId) {
    if (header === null || header === undefined || sessionId === undefined) return header;
    const config = header.config;
    if (config === null || config === undefined) return header;
    // Zero the completion reservation only for a session whose override is
    // actually in effect: compaction scopes of *ordinary* sessions must keep
    // the real reservation ("默认会话完全不会被改写").
    const inScope = compactionScope.getStore()?.sessionId === sessionId || zeroReservations.has(sessionId);
    const zeroed = inScope && effectiveOverrides.has(sessionId);
    const reservation = reservations.get(sessionId);
    if (!zeroed && reservation === undefined) return header;
    const current = config.maxTokens;
    const next = zeroed ? 0 : Number.isFinite(current) ? Math.min(current, reservation) : reservation;
    if (next === current) return header;
    return withFields(header, { config: withFields(config, { maxTokens: next }) });
  }

  const headerPatches = new Map();

  function patchSession(session) {
    if (session === null || typeof session !== 'object') return;
    const proto = prototypeOf(session);
    if (proto === undefined || headerPatches.has(proto)) return;
    const original = proto.requestHeader;
    if (typeof original !== 'function') return;
    const wrapper = function requestHeaderWithWindowOverride(...args) {
      const sessionId = typeof this?.id === 'string' ? this.id : undefined;
      if (sessionId === undefined) diagnostics.headerPatchMisses += 1;
      return clampHeader(original.apply(this, args), sessionId);
    };
    headerPatches.set(proto, { original, wrapper });
    proto.requestHeader = wrapper;
    diagnostics.seams.requestHeader = `active (${headerPatches.size} prototype(s))`;
  }

  ctx.effect(() => {
    const stop = ctx.on('agent/created', (payload) => {
      try {
        patchSession(payload?.agent?.session);
      } catch {
        /* the Agent may be disposed while we look at it */
      }
    });
    try {
      for (const agent of ctx.agents.list()) patchSession(agent?.session);
    } catch {
      diagnostics.seams.requestHeader = 'skipped: agent registry not readable yet';
    }
    return () => {
      if (typeof stop === 'function') stop();
      for (const [proto, entry] of headerPatches) {
        if (proto.requestHeader === entry.wrapper) proto.requestHeader = entry.original;
      }
      headerPatches.clear();
    };
  }, 'dsh-window: request envelope');

  ctx.on('agent/disposed', (payload) => {
    const sessionId = payload?.agent?.session?.id;
    if (typeof sessionId === 'string') forget(sessionId);
  });

  // --------------------------------------------------- compaction threshold

  /**
   * Smallest headroom that satisfies compaction-basic 0.4.0's config check at
   * thresholdRatio 1: a summary request must still get minSummaryTokens of
   * output out of the room above the trigger (fittedOutputCap).
   */
  function summaryHeadroom(shipped) {
    const maxTokens = Number.isInteger(shipped?.maxTokens) && shipped.maxTokens > 0 ? shipped.maxTokens : 65536;
    const minSummary = Number.isInteger(shipped?.minSummaryTokens) && shipped.minSummaryTokens > 0
      ? shipped.minSummaryTokens
      : Math.min(16384, maxTokens);
    return minSummary <= 32768 * 3 ? Math.ceil((minSummary * 4) / 3) : minSummary + 32768;
  }

  /**
   * The policy object `compaction-basic` reads. Getters keep the shipped values
   * for every ordinary session and report ratio 1 with the minimal valid
   * headroom only while an *effective* overriding session is being priced. The
   * hit counter proves the engine reads this view at pricing time:
   * compaction-basic resolves its own frozen config copy in the constructor, so
   * the swap must land on `engine.config` and be read per pricing step.
   */
  function policyView(shipped) {
    const overriding = () => {
      const bound = compactionScope.getStore()?.sessionId;
      return bound !== undefined && effectiveOverrides.has(bound);
    };
    const view = {};
    for (const key of Object.keys(shipped)) {
      if (key === 'thresholdRatio' || key === 'headroomTokens') continue;
      Object.defineProperty(view, key, { enumerable: true, get: () => shipped[key] });
    }
    Object.defineProperty(view, 'thresholdRatio', {
      enumerable: true,
      get: () => {
        diagnostics.policyViewHits += 1;
        return overriding() ? 1 : shipped.thresholdRatio;
      },
    });
    Object.defineProperty(view, 'headroomTokens', {
      enumerable: true,
      get: () => (overriding() ? summaryHeadroom(shipped) : shipped.headroomTokens),
    });
    return view;
  }

  /** Run one engine call with its session bound; the scope unwinds with the call. */
  function bindSession(original) {
    return function compactionWithWindowOverride(agent, ...rest) {
      const sessionId = agent?.session?.id;
      if (typeof sessionId !== 'string' || sessionId === '') return original.apply(this, [agent, ...rest]);
      if (compactionScope.getStore() !== undefined) return original.apply(this, [agent, ...rest]);
      return compactionScope.run({ sessionId }, () => original.apply(this, [agent, ...rest]));
    };
  }

  ctx.inject(['compaction'], (scope) => {
    const engine = scope.compaction;
    const proto = engine === null || typeof engine !== 'object' ? undefined : prototypeOf(engine);
    const shipped = engine?.config;
    if (proto === undefined || shipped === null || typeof shipped !== 'object') {
      diagnostics.seams.compaction = 'skipped: compaction service shape unexpected';
      warn(diagnostics.seams.compaction);
      return;
    }
    const shippedIfNeeded = proto.compactIfNeeded;
    const shippedNow = proto.compactNow;
    if (typeof shippedIfNeeded !== 'function' || typeof shippedNow !== 'function') {
      diagnostics.seams.compaction = 'skipped: compactIfNeeded/compactNow missing';
      warn(diagnostics.seams.compaction);
      return;
    }
    const view = policyView(shipped);
    overrideHeadroom = summaryHeadroom(shipped);
    const patchedIfNeeded = bindSession(shippedIfNeeded);
    const patchedNow = bindSession(shippedNow);
    scope.effect(() => {
      engine.config = view;
      proto.compactIfNeeded = patchedIfNeeded;
      proto.compactNow = patchedNow;
      diagnostics.seams.compaction = 'active';
      return () => {
        if (engine.config === view) engine.config = shipped;
        if (proto.compactIfNeeded === patchedIfNeeded) proto.compactIfNeeded = shippedIfNeeded;
        if (proto.compactNow === patchedNow) proto.compactNow = shippedNow;
        diagnostics.seams.compaction = 'restored';
      };
    }, 'dsh-window: compaction threshold');
  });

  // ------------------------------------------------------------------- API

  /** Pressure point the engine will use; `official` is DSH 0.4.0's own rule. */
  function compactionInfo(sessionId, window, overridden) {
    if (!Number.isInteger(window) || window <= 0) return null;
    if (overridden) {
      const headroom = overrideHeadroom;
      const threshold = Math.max(0, Math.floor(Math.min(window, window - headroom)));
      return { mode: 'window', ratio: 1, headroom, reserved: 0, threshold };
    }
    const reservation = reservations.get(sessionId);
    const reserved = Number.isInteger(reservation) ? reservation : completionLimit(settings, window, undefined);
    const headroom = OFFICIAL_HEADROOM_TOKENS;
    const threshold = Math.floor(Math.min(window * OFFICIAL_THRESHOLD_RATIO, window - headroom));
    return { mode: 'official', ratio: OFFICIAL_THRESHOLD_RATIO, headroom, reserved, threshold: Math.max(0, threshold) };
  }

  function describe(sessionId, base, requested) {
    const hasBase = Number.isInteger(base) && base > 0;
    // A default window larger than a small model's catalog window is a no-op:
    // report it like "no override" so the UI and compaction stay on the
    // official path for that model.
    if (hasBase && Number.isInteger(requested) && requested > base) requested = undefined;
    const hasOverride = Number.isInteger(requested);
    // The override only *shrinks*: when the catalog is already smaller it is a
    // no-op and must not flip the compaction policy to "threshold = window".
    const shrinking = hasOverride && (!hasBase || requested < base);
    const window = hasOverride ? (hasBase ? Math.min(requested, base) : requested) : base;
    const presets = hasBase
      ? settings.presets.filter((value) => value <= base && value >= Math.min(settings.minimumWindow, base))
      : settings.presets.slice();
    return {
      ok: true,
      sessionId,
      base: hasBase ? base : null,
      override: hasOverride ? requested : null,
      effective: Number.isInteger(window) ? window : null,
      presets,
      compaction: compactionInfo(sessionId, window, shrinking),
    };
  }

  /** sessionId -> { value, expires }; bounded + TTL so slow adapters stop costing. */
  const catalogCache = new Map();

  /** Catalog window for one provider/model, bypassing our own wrapper. */
  async function catalogWindow(provider, model) {
    if (typeof provider !== 'string' || typeof model !== 'string' || provider === '' || model === '') return undefined;
    const key = `${provider}\u0000${model}`;
    const hit = catalogCache.get(key);
    if (hit !== undefined && hit.expires > Date.now()) return hit.value;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS);
    try {
      const info = await shippedResolveModelInfo.call(llm, provider, model, controller.signal);
      const value = info?.context?.contextWindow;
      const result = Number.isInteger(value) && value > 0 ? value : undefined;
      catalogCache.delete(key);
      catalogCache.set(key, { value: result, expires: Date.now() + CATALOG_TTL_MS });
      while (catalogCache.size > MAX_CATALOG_CACHE) {
        const oldest = catalogCache.keys().next();
        if (oldest.done === true) break;
        catalogCache.delete(oldest.value);
      }
      return result;
    } catch {
      // Failures stay uncached so the next call retries; a hanging adapter is
      // cut off by the abort above instead of hanging the HTTP request.
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async function handleState(req, res) {
    if (!trusted(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' });
    if (req.method !== 'GET') return writeJson(res, 405, { ok: false, error: 'method not allowed' });
    const query = new URL(req.url ?? API_PREFIX, 'http://localhost').searchParams;
    const sessionId = query.get('sessionId') ?? '';
    const base = await catalogWindow(query.get('provider') ?? '', query.get('model') ?? '');
    if (!SESSION_ID_PATTERN.test(sessionId)) return writeJson(res, 400, { ok: false, error: 'invalid session id' });
    return writeJson(res, 200, describe(sessionId, base, requestedFor(sessionId)));
  }

  async function handleSet(req, res) {
    if (!trusted(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' });
    if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method not allowed' });
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      const tooLarge = error?.code === 'BODY_TOO_LARGE';
      if (tooLarge) res.setHeader('connection', 'close');
      return writeJson(res, tooLarge ? 413 : 400, {
        ok: false,
        error: tooLarge ? 'request body too large' : 'invalid JSON body',
      });
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return writeJson(res, 400, { ok: false, error: 'invalid session id' });
    }
    const base = await catalogWindow(
      typeof body.provider === 'string' ? body.provider : '',
      typeof body.model === 'string' ? body.model : '',
    );
    const requested = body.window;
    if (requested === null || requested === undefined) {
      forget(sessionId);
      return writeJson(res, 200, describe(sessionId, base, undefined));
    }
    if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 1) {
      return writeJson(res, 400, { ok: false, error: 'window must be a positive integer or null' });
    }
    // The floor is the configured minimum — except on models whose own window
    // is smaller than it, where the guardrail would be a dead zone that rejects
    // every value (both the floor and the "must not exceed base" cap). Small
    // models may pick any positive window; the output budget still clamps.
    const smallModel = Number.isInteger(base) && base > 0 && base < settings.minimumWindow;
    const floor = smallModel ? 1 : settings.minimumWindow;
    if (requested < floor) {
      return writeJson(res, 400, { ok: false, error: `window must be at least ${floor}`, minimumWindow: floor });
    }
    if (Number.isInteger(base) && requested > base) {
      return writeJson(res, 400, { ok: false, error: 'window must not exceed the model default', base });
    }
    // Picking the catalog window clears the override instead of pinning an equal
    // value, so the session keeps following the catalog if it grows.
    if (Number.isInteger(base) && requested === base) {
      forget(sessionId);
      return writeJson(res, 200, describe(sessionId, base, undefined));
    }
    overrides.delete(sessionId);
    overrides.set(sessionId, requested);
    reservations.delete(sessionId);
    effectiveOverrides.delete(sessionId);
    while (overrides.size > MAX_TRACKED_SESSIONS) {
      const oldest = overrides.keys().next();
      if (oldest.done === true) break;
      forget(oldest.value);
    }
    return writeJson(res, 200, describe(sessionId, base, requested));
  }

  function handleHealth(req, res) {
    if (!trusted(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' });
    return writeJson(res, 200, {
      ok: true,
      plugin: name,
      sessions: overrides.size,
      reservations: reservations.size,
      effectiveOverrides: effectiveOverrides.size,
      headerPatches: headerPatches.size,
      diagnostics,
      settings,
    });
  }

  const trusted = (req) => isTrustedRequest(req, trustedHosts());

  function trustedHosts() {
    try {
      return ctx.webRuntime?.trustedHosts;
    } catch {
      return undefined;
    }
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_REQUEST_BODY) {
        const error = new Error('request body too large');
        error.code = 'BODY_TOO_LARGE';
        throw error;
      }
      chunks.push(chunk);
    }
    if (size === 0) return {};
    let parsed;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      const error = new Error('invalid JSON body');
      error.code = 'BAD_JSON';
      throw error;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const error = new Error('body must be a JSON object');
      error.code = 'BAD_JSON';
      throw error;
    }
    return parsed;
  }

  ctx.inject(['webServer'], (scope) => {
    const routes = [
      [`${API_PREFIX}/state`, handleState],
      [`${API_PREFIX}/set`, handleSet],
      [`${API_PREFIX}/health`, handleHealth],
    ];
    for (const [path, handler] of routes) {
      scope.effect(
        () => {
          const dispose = scope.webServer.register({
            kind: 'exact',
            path,
            handler: (req, res) => {
              Promise.resolve(handler(req, res)).catch((error) => {
                diagnostics.lastError = messageOf(error);
                warn(`route ${path} failed: ${diagnostics.lastError}`);
                if (res.headersSent) {
                  try {
                    res.end();
                  } catch {
                    /* response already gone */
                  }
                  return;
                }
                writeJson(res, 500, { ok: false, error: 'internal error' });
              });
            },
          });
          diagnostics.seams.webRoutes = `active (${routes.length} route(s))`;
          // `webServer.register` returns its disposer by contract; anything else
          // is best-effort cleaned so a hot reload cannot double-register.
          return typeof dispose === 'function' ? dispose : () => {};
        },
        `dsh-window: route ${path}`,
      );
    }
  });
}

// --------------------------------------------------------------------- utils

export function normalizeSettings(input) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const presets = Array.isArray(source.presets)
    ? [...new Set(source.presets.filter((value) => Number.isInteger(value) && value > 0))]
        .sort((a, b) => a - b)
        .slice(0, 32)
    : [];
  return {
    presets: presets.length === 0 ? [...DEFAULT_SETTINGS.presets] : presets,
    completionRatio: clampNumber(source.completionRatio, 0.05, 0.9, DEFAULT_SETTINGS.completionRatio),
    headroomTokens: Math.max(0, Math.floor(clampNumber(source.headroomTokens, 0, 1e7, DEFAULT_SETTINGS.headroomTokens))),
    minimumWindow: Math.max(8192, Math.floor(clampNumber(source.minimumWindow, 8192, 1e8, DEFAULT_SETTINGS.minimumWindow))),
    defaultWindow: Math.max(0, Math.floor(clampNumber(source.defaultWindow, 0, 1e8, DEFAULT_SETTINGS.defaultWindow))),
  };
}

function clampNumber(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Shrink `base` to the override; `changed` gates every further step. */
export function resolveWindow(base, requested) {
  const hasBase = Number.isInteger(base) && base > 0;
  const effective = hasBase ? Math.min(requested, base) : requested;
  return { effective, changed: hasBase ? effective < base : true };
}

/**
 * Output budget that still fits the window (≤ ratio × window, keeps headroom).
 * The budget never exceeds `window - 1`, so even tiny windows cannot reserve
 * more output than the window can hold.
 */
export function completionLimit(settings, window, requested) {
  const safe = Math.max(1, Math.floor(window));
  const headroom = Math.min(settings.headroomTokens, Math.floor(safe / 2));
  const ratioLimit = Math.max(1, Math.floor(safe * settings.completionRatio));
  const budgetLimit = Math.max(1, safe - headroom - 1);
  const limit = Math.min(ratioLimit, budgetLimit, safe > 1 ? safe - 1 : 1);
  if (!Number.isFinite(requested)) return limit;
  const value = Math.floor(requested);
  return value < 1 ? limit : Math.min(value, limit);
}

/**
 * Copy `obj` with `patch` applied, preserving the prototype and every property
 * descriptor (the host may carry getters or non-enumerable fields). The copy is
 * frozen: the shipped contract says these objects are never written afterwards.
 */
export function withFields(obj, patch) {
  const source = obj !== null && typeof obj === 'object' ? obj : {};
  const descriptors = Object.getOwnPropertyDescriptors(source);
  for (const [key, value] of Object.entries(patch)) {
    descriptors[key] = { value, enumerable: true, writable: true, configurable: true };
  }
  return Object.freeze(Object.create(Object.getPrototypeOf(source), descriptors));
}

function prototypeOf(value) {
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === null || proto === Object.prototype) return undefined;
    return proto;
  } catch {
    return undefined;
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function writeJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

// -------------------------------------------------------------- trust fence
//
// Aligned with the platform's own `isTrustedApiRequest`
// (@deepseek-ai/dsh-client-connection/lib/index.js): authorities compare with
// port, origins must be http(s) or the Electron app origin, and loopback means
// localhost / [::1] / 127.x.x.x with valid octets — never the unspecified
// addresses (0.0.0.0, ::). A loopback Host from a remote socket is rejected.

/** Normalized `host[:port]` authority of a Host header (default ports dropped). */
export function authorityOf(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader.trim() === '') return undefined;
  try {
    return new URL(`http://${hostHeader.trim()}`).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Canonical authority for a configured trusted entry; userinfo/path forms are rejected. */
export function canonicalTrustedAuthority(entry) {
  if (typeof entry !== 'string') return undefined;
  const value = entry.trim();
  if (value === '' || /[@/?#\\]/.test(value)) return undefined;
  return authorityOf(value);
}

/** hostname (no port) of an authority; keeps IPv6 brackets. */
export function hostnameOfAuthority(authority) {
  if (typeof authority !== 'string') return '';
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return end === -1 ? authority : authority.slice(0, end + 1);
  }
  const colon = authority.indexOf(':');
  return colon === -1 ? authority : authority.slice(0, colon);
}

export function stripBrackets(host) {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

export function isLoopbackHostname(hostname) {
  const host = stripBrackets(String(hostname ?? '').trim().toLowerCase());
  if (host === 'localhost' || host === '::1') return true;
  const parts = host.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** Socket remote address check; unknown carriers (undefined) are not failed. */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address.trim() === '') return true;
  let bare = stripBrackets(address.trim().toLowerCase());
  if (bare.startsWith('::ffff:')) bare = bare.slice(7);
  return isLoopbackHostname(bare);
}

export function isSameAuthorityOrigin(origin, authority) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const scheme = url.protocol === 'http:' || url.protocol === 'https:' ? url.protocol : undefined;
  if (scheme === undefined) return false;
  return url.host.toLowerCase() === authority;
}

export function isTrustedRequest(req, trustedHosts) {
  const authority = authorityOf(req?.headers?.host);
  if (authority === undefined) return false;
  const loopback = isLoopbackHostname(hostnameOfAuthority(authority));
  const trusted = Array.isArray(trustedHosts) && trustedHosts.some((entry) => canonicalTrustedAuthority(entry) === authority);
  if (!loopback && !trusted) return false;
  // A loopback Host arriving from a remote socket is a spoofed header.
  if (loopback && !isLoopbackAddress(req?.socket?.remoteAddress)) return false;
  const site = req?.headers?.['sec-fetch-site'];
  if (typeof site === 'string' && site.trim().toLowerCase() === 'cross-site') return false;
  const origin = req?.headers?.origin;
  if (typeof origin === 'string' && origin !== '') {
    if (origin === 'dsh-app://app') return true;
    return isSameAuthorityOrigin(origin, authority);
  }
  return true;
}
