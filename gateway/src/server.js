import http from 'node:http';
import { createDeviceService } from './devices.js';
import { createTraceService, describeSession } from './trace.js';
import { createArtifactService, artifactInstructions } from './artifacts.js';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { audit, setAuditSink } from './audit.js';
import { bridgeFailures, canPlayOwnerExplainer, login, logout, originOk, readSession, requestLoginLink, safeEqual } from './auth.js';
import { BRIDGE_HOST, BridgeHub } from './bridgeHub.js';
import { ensureSimple, normalizeCanvas } from './canvas.js';
import { createCanvasBus } from './canvasBus.js';
import { createCanvasSession, createIllustrator } from './illustrator.js';
import { handleChat } from './chat.js';
import { handleClaudeApi } from './claudeApi.js';
import { cfg } from './config.js';
import { handleExplainer, handleOwnerExplainerAsk } from './explainer.js';
import { handleHandoff, handleHandoffDiscard } from './handoff.js';
import { handleClaudeProposal, handleClaudeProposalDiscard } from './claudeProposal.js';
import { attachKnowledge } from './knowledge.js';
import { clientIp, openSse, readJson, sendJson } from './http.js';
import { limits } from './limits.js';
import { TEXT } from './messages.js';
import { snapshot as providerSnapshot } from './providerHealth.js';
import { startProviderProbes } from './providerProbe.js';
import { short, warmRedact } from './redact.js';
import { warmWebRead } from './webRead.js';
import { serveStatic } from './static.js';
import { TOOL_DEFS, runTool } from './tools.js';
import { loadPageContext } from './page.js';
import { handleTranscribe } from './transcribe.js';
import { createActivityViz } from './viz.js';
import { handleVoiceUpgrade } from './voice/index.js';
import { voiceCatalog } from './voice/voices.js';
import { createResearchManager, withResearchAttach } from './research/manager.js';
import { completeChat } from './llm.js';
import { createCardOpeningAudio } from './cardOpeningAudio.js';

const EXPLAINER_ROUTE = /^\/api\/explainer\/([^/]+)\/([^/]+|end-frames\/\d{3}\.(?:png|webp)|fonts\/InterVariable\.woff2)$/;
const EXPLAINER_PREFIX = '/api/explainer/';
const EXPLAINER_LOG_PATH = '/api/explainer/*';

function securityHeaders() {
  const wsOrigin = cfg.deskOrigin().replace(/^http/, 'ws');
  return {
    'content-security-policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' ${wsOrigin}; frame-src 'self'; frame-ancestors 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'`,
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow',
    'x-content-type-options': 'nosniff',
    'strict-transport-security': 'max-age=31536000',
    'permissions-policy': 'microphone=(self), camera=(), geolocation=()',
  };
}

/** GET /api/session-lookup?q=<a#id|hex|slug|last>[&full=1]: the registry's session lookup for humans; full=1 adds diagnosis + timeline. */
async function sessionLookup(res, url, traces) {
  const q = (url.searchParams.get('q') ?? '').trim();
  if (!q || q.length > 80 || !/^[\w#:. -]+$/.test(q)) return sendJson(res, 400, { error: 'Ungültige Suche.' });
  if (!traces.configured()) return sendJson(res, 503, { error: 'Registry ist nicht eingerichtet.' });
  try {
    const found = await traces.lookup(q);
    if (url.searchParams.get('full') === '1' && found?.id) return sendJson(res, 200, { ...found, summary: await describeSession({ which: `a#${String(found.id).replace(/^a#/, '')}`, service: traces }) });
    return sendJson(res, 200, found);
  } catch (err) {
    return sendJson(res, err.status === 404 ? 404 : 502, { error: err.status === 404 ? TEXT.notFound : 'Registry ist nicht erreichbar.' });
  }
}

/** SSE of the canvas bus: replay of the ring after Last-Event-ID (or ?since=), then live. */
function streamCanvas(req, res, url, bus, audience) {
  let last = Number(req.headers['last-event-id'] ?? url.searchParams.get('since') ?? 0);
  if (!Number.isFinite(last) || last < 0) last = 0;
  const sse = openSse(res);
  const deliver = (event, seq) => {
    if (seq <= last || !bus.visible(event, audience)) return;
    last = seq;
    sse.send(event, seq);
  };
  const unsubscribe = bus.subscribe(deliver);
  for (const { event, seq } of bus.replay(last)) deliver(event, seq);
  res.on('close', unsubscribe);
}

export function createApp({ deviceOptions = {}, traceOptions = {} } = {}) {
  let activeClients = 0;
  const researchRunning = () => [...(research?.runs.values() ?? [])].filter((run) => run.status === 'running').length;
  const hub = new BridgeHub({ clientsBusy: () => activeClients > 0 || researchRunning() > 0 });

  async function trackClientWork(work) {
    activeClients += 1;
    try {
      return await work();
    } finally {
      activeClients -= 1;
    }
  }
  const artifacts = createArtifactService({ hub });
  const openingAudio = createCardOpeningAudio({ hub });
  if (process.env.NODE_ENV === 'production' || process.env.DESK_OPENING_PRERENDER === 'on') openingAudio.start();
  const traces = createTraceService(traceOptions);
  const devices = createDeviceService({ artifacts, traces, hub, ...deviceOptions });
  // background research agent (discovery job): one manager per gateway; voice sessions reach it through the computer attach (no session.js change)
  const research = cfg.research() ? createResearchManager({ runTool, toolDefs: TOOL_DEFS, complete: (args) => completeChat({ ...args, zdrOnly: true }), model: cfg.researchModel(), subModel: cfg.researchSubModel(), finalModel: cfg.researchFinalModel(), log: (m) => console.log(`${new Date().toISOString()} ${short(m, 200)}`) }) : null;
  attachKnowledge(hub);
  setAuditSink((line) => hub.call('audit.append', line).catch(() => /* ignored */ {}));
  const canvasBus = createCanvasBus();
  const cardMaps = new Map();

  function mountCardMap(audience, spec, select) {
    const publish = (spec) => canvasBus.publish({ phase: 'ready', id: spec.id, kind: spec.kind, spec, by: 'voice' }, { owner: spec.id, audience });
    const entry = { audience, select, publish };
    cardMaps.set(spec.id, entry);
    publish(spec);
    return () => cardMaps.delete(spec.id);
  }
  const illustrator = createIllustrator({ bus: canvasBus, hub });
  // A Claude Code session drew something (```desk-canvas block -> bridge event {kind:"canvas", spec}): validate and publish.
  hub.on('evt', ({ topic, data }) => {
    if (typeof topic !== 'string' || !topic.startsWith('claude:') || data?.kind !== 'canvas') return;
    const result = normalizeCanvas(data.spec);
    if (!result.ok) return audit({ action: 'canvas.claude.invalid', actor: 'claude', detail: result.error });
    const { spec } = ensureSimple(result.spec); // upgrades 28 Oct (§5): simple by default, the full version as detail
    canvasBus.publish({ phase: 'ready', id: spec.id, kind: spec.kind, title: spec.title, spec, by: 'claude' }, { owner: topic }); // round 12: each Claude session owns its ids
    audit({ action: 'canvas.claude', actor: 'claude', detail: `${spec.id} ${spec.kind}` });
  });
  const voiceWss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  const bridgeWss = new WebSocketServer({ noServer: true, maxPayload: 8 << 20 });

  async function route(req, res) {
    const url = new URL(req.url, 'http://desk.local');
    const { pathname } = url;
    if (pathname.startsWith(EXPLAINER_PREFIX) || req.url.startsWith(EXPLAINER_PREFIX)) {
      req.logFields = { ...req.logFields, path: EXPLAINER_LOG_PATH };
    }
    const ip = clientIp(req);

    if (pathname === '/healthz') return sendJson(res, 200, { ok: true, bridges: hub.status().map((b) => b.host) });
    if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);

    if (await devices.route(req, res, url)) return;

    if (req.method === 'POST' && req.headers.origin && !originOk(req)) return sendJson(res, 403, { error: TEXT.badOrigin });
    if (pathname === '/api/auth/login' && req.method === 'POST') return login(req, res);
    if (pathname === '/api/auth/logout' && req.method === 'POST') return logout(req, res);
    if (pathname === '/api/auth/request-link' && req.method === 'POST') return requestLoginLink(req, res, { hub });

    const session = readSession(req);
    if (!session || !await devices.authorizeSession(session)) return sendJson(res, 401, { error: TEXT.loginRequired });
    const { sid } = session;

    if (pathname === '/api/auth/me') return sendJson(res, 200, { ok: true, sid });
    if (pathname === '/api/voices' && req.method === 'GET') return sendJson(res, 200, voiceCatalog());
    if (await artifacts.route(req, res, url, sid)) return;
    if (pathname === '/api/status') {
      return sendJson(res, 200, { ok: true, bridges: hub.statusAll(), bridgeMaintenance: hub.maintenance, bridgeMaintenanceDeadline: hub.maintenanceDeadline, bridgeMaintenanceBusy: { interactiveWork: activeClients, researchRuns: researchRunning() }, providers: providerSnapshot(), models: { text: cfg.textModel(), viz: cfg.vizModel() }, ...limits.snapshot() });
    }
    if (pathname === '/api/session-lookup' && req.method === 'GET') return sessionLookup(res, url, traces);
    if (pathname === '/api/canvas' && req.method === 'GET') return sendJson(res, 200, { canvases: canvasBus.latest(session.deviceHash) });
    if (pathname === '/api/canvas/events' && req.method === 'GET') return streamCanvas(req, res, url, canvasBus, session.deviceHash);
    if (pathname === '/api/canvas/card-branch' && req.method === 'POST') {
      if (!session.deviceHash || !originOk(req)) return sendJson(res, 403, { error: TEXT.badOrigin });
      const { id, branch } = await readJson(req, 512) ?? {};
      const map = cardMaps.get(id);
      if (!map || map.audience !== session.deviceHash || typeof branch !== 'string') return sendJson(res, 404, { error: 'Die Kartensitzung ist nicht aktiv.' });
      const spec = map.select(branch);
      if (spec === 'busy') return sendJson(res, 409, { error: 'Die Sprachsitzung ist gerade beschäftigt.' });
      if (!spec) return sendJson(res, 404, { error: 'Dieser Zweig ist nicht verfügbar.' });
      map.publish(spec);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/chat' && req.method === 'POST') {
      if (hub.maintenanceFenced) return sendJson(res, 503, { error: TEXT.bridgeMaintenance }, { 'retry-after': '5' });
      return trackClientWork(() => handleChat(req, res, { sid, ip, hub, limits, canvasBus, illustrator, artifacts, vision: devices.vision, briefing: devices.briefing, traces, research }));
    }
    if (pathname === '/api/handoff') return handleHandoff(req, res, { sid, ip, hub });
    if (pathname === '/api/handoff/discard') return handleHandoffDiscard(req, res, { sid, ip });
    if (pathname === '/api/claude/proposal/discard') return handleClaudeProposalDiscard(req, res, { sid, ip });
    if (pathname === '/api/claude/proposal') return handleClaudeProposal(req, res, { sid, ip, hub, limits });
    if (pathname === '/api/transcribe' && req.method === 'POST') return handleTranscribe(req, res, { sid, ip, limits });
    const explainer = EXPLAINER_ROUTE.exec(pathname);
    if (explainer) {
      const [, slug, file] = explainer;
      const owner = canPlayOwnerExplainer(session);
      if (file === 'ask') {
        if (req.method === 'POST' && (!req.headers.origin || !originOk(req))) return sendJson(res, 403, { error: TEXT.badOrigin });
        if (!owner) return sendJson(res, 404, { error: TEXT.notFound });
        return handleOwnerExplainerAsk(req, res, slug, { sid, limits, hub });
      }
      return handleExplainer(req, res, slug, file, { owner });
    }
    if (await handleClaudeApi(req, res, url, { sid, ip, hub, limits })) return undefined;
    return sendJson(res, 404, { error: TEXT.notFound });
  }

  // Central failure log: every HTTP answer >= 400 (the German TEXT table, thrown errors, handler replies) leaves http.error {path,status,ms,bytes}.
  // /api/device/ has its own richer device.error (devices.js); a missing static file and the logged-out probe of /api/auth/me are routine.
  const logHttpError = (req, res, t0) => {
    if (res.statusCode < 400) return;
    const path = (req.url ?? '').split('?')[0];
    if (path.startsWith('/api/device/') || (res.statusCode === 404 && !path.startsWith('/api/')) || (res.statusCode === 401 && path === '/api/auth/me')) return;
    let ip; try { ip = clientIp(req); } catch { /* socket already gone */ }
    const explainer = req.logFields?.path === EXPLAINER_LOG_PATH;
    audit({ action: 'http.error', ip, detail: JSON.stringify({ path: explainer ? EXPLAINER_LOG_PATH : path, method: req.method, status: res.statusCode, ...(!explainer && res.errorMessage ? { message: res.errorMessage } : {}), ms: Date.now() - t0, bytes: Number(req.headers['content-length']) || 0 }) });
  };
  const server = http.createServer((req, res) => {
    const t0 = Date.now();
    res.on('finish', () => logHttpError(req, res, t0));
    for (const [name, value] of Object.entries(securityHeaders())) res.setHeader(name, value);
    route(req, res).catch((err) => {
      res.errorMessage = short(String(err?.message ?? err), 120);
      if (!err.status) console.error(req.logFields?.path === EXPLAINER_LOG_PATH
        ? 'unhandled: explainer request failed'
        : `unhandled: ${short(err.stack || err.message, 500)}`);
      if (res.headersSent) return res.end();
      return sendJson(res, err.status || 500, { error: err.status ? short(err.message, 160) : TEXT.internal }, err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {});
    });
  });

  const reject = (socket, status, text) => {
    audit({ action: 'ws.reject', detail: `${status} ${text}` });
    socket.write(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\n\r\n`);
    socket.destroy();
  };

  function upgradeBridge(req, socket, head, url) {
    const ip = clientIp(req);
    if (bridgeFailures.retryAfter(ip)) return reject(socket, 429, 'Too Many Requests');
    const given = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] ?? '';
    if (!cfg.bridgeToken() || !safeEqual(given, cfg.bridgeToken())) {
      bridgeFailures.fail(ip);
      audit({ action: 'bridge.auth_fail', ip, actor: 'anonymous' });
      return reject(socket, 401, 'Unauthorized');
    }
    const host = url.searchParams.get('host') ?? 'lechonk';
    if (!BRIDGE_HOST.test(host)) return reject(socket, 400, 'Bad Request');
    bridgeWss.handleUpgrade(req, socket, head, (ws) => {
      hub.attach(ws, host);
      audit({ action: 'bridge.connect', detail: host, actor: 'bridge' });
    });
  }

  async function upgradeVoice(req, socket, head) {
    const ip = clientIp(req);
    const session = readSession(req);
    if (!session || !originOk(req) || !await devices.authorizeSession(session)) return reject(socket, 401, 'Unauthorized');
    const { sid } = session;
    if (hub.maintenanceFenced) return reject(socket, 503, 'Service Unavailable');
    const gate = limits.check(sid, 'voice');
    const spend = limits.check(sid, 'spend');
    if (!gate.ok || !spend.ok) return reject(socket, 429, 'Too Many Requests');
    const startedAt = Date.now();
    limits.voiceOpen(sid);
    activeClients += 1;
    socket.once('close', () => {
      activeClients -= 1;
      limits.voiceClose(sid, (Date.now() - startedAt) / 1000);
    });
    let currentTrace = null;
    handleVoiceUpgrade(req, socket, head, {
      wss: voiceWss,
      toolDefs: TOOL_DEFS,
      loadPage: loadPageContext,
      runTool: (...args) => trackClientWork(() => runTool(...args)),
      artifactInstructions: () => artifactInstructions(artifacts.get(sid)),
      ...(session.deviceHash ? { loadStartupCard: artifacts.startupCard, openingAudio, mountCardMap: (spec, select) => mountCardMap(session.deviceHash, spec, select) } : {}),
      vision: devices.vision,
      briefing: devices.briefing,
      computer: withResearchAttach(devices.computer, research),
      registerText: (send) => artifacts.registerVoice(sid, send),
      // the sound of the session, 30 days on LeChonk (Florian 15 Nov, card 19712); only when the LeChonk bridge has the method
      audioSink: { available: () => hub.hostsFor('audio.append').includes('lechonk'), append: (p) => hub.call('audio.append', p, { host: 'lechonk' }), finish: (p) => hub.call('audio.finish', p, { host: 'lechonk' }) },
      waitForRecording: (settled) => void trackClientWork(() => settled).catch(() => {}),
      openTrace: ({ provider }) => (currentTrace = traces.open({ provider, kind: 'voice', sid })),
      makeCtx: (page) => ({ artifacts, vision: devices.vision, briefing: devices.briefing, computer: devices.computer, research, hub, page, limits, sid, ip, maxChars: 2500, trace: () => currentTrace, traces, audit: (entry) => audit({ ip, ...entry }) }),
      limits,
      audit: (entry) => audit({ ip, ...entry }),
      createViz: (emit) => createActivityViz({ emit, model: cfg.vizModel() }),
      createCanvas: ({ emit, page, provider, onFacts, onSkip, focusedId }) => createCanvasSession({ bus: canvasBus, illustrator, by: 'voice', provider, emit, page, onFacts, onSkip, focusedId, ctx: { sid, ip, limits } }),
      sid,
      prewarm: true, // warm the bridge's ledger cache at session start (round 10)
    });
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://desk.local');
    socket.on('error', () => socket.destroy());
    if (url.pathname === '/bridge') return upgradeBridge(req, socket, head, url);
    if (url.pathname === '/api/voice') return upgradeVoice(req, socket, head).catch(() => reject(socket, 503, 'Service Unavailable'));
    return reject(socket, 404, 'Not Found');
  });

  return { server, hub, canvasBus, illustrator, artifacts, devices, traces };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  for (const name of ['DESK_ACCESS_CODE', 'DESK_SESSION_SECRET', 'BRIDGE_TOKEN', 'OPENROUTER_API_KEY']) {
    if (!process.env[name]) console.warn(`warning: ${name} is not set`);
  }
  const { server, traces } = createApp();
  startProviderProbes();
  warmRedact(); // critic r7: the redact / page workers start now, not on the first big tool result (~40-70 ms)
  warmWebRead();
  server.listen(cfg.port(), () => console.log(`agent-desk gateway listening on :${cfg.port()}`));
  process.on('unhandledRejection', (err) => console.error(`unhandledRejection: ${short(String(err?.stack || err), 500)}`));
  process.on('SIGTERM', () => {
    server.close();
    traces.flushAll(5000).finally(() => process.exit(0)); // a redeploy must not lose open traces; open sockets no longer hold the exit
  });
}
