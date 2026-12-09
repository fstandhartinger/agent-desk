import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { DESK_ORIGIN, fakeServer, login, setEnv, startGateway } from './helpers/env.js';

const SLUG = 'private-fixture-eee1234';
const UNMARKED = 'private-fixture-unmarked';
const TOKEN = randomBytes(32).toString('hex');
const BODY = { pointId: 'chosen', question: 'Welche Stichprobe und welche Auflage gelten?' };
const LATE_DETAIL = 'x'.repeat(1100) + '\nStichprobe: 4.231 Fälle. Auflage: Abgleich nach Finalisierung.';
const POINTS = {
  page: { context: 'Other page content' },
  points: {
    chosen: { title: 'Auswahl', short: 'Beispielinhalt', sources: ['Internal reference'] },
    companion: { title: 'Nachtrag', short: 'Ergänzende Zahl', more: 'Bedingung' },
    ...Object.fromEntries(Array.from({ length: 11 }, (_, i) =>
      [`earlier-${i}`, { title: `Früherer Abschnitt ${i}`, more: 'y'.repeat(2200) }])),
    relevant: { title: 'Späterer Abschnitt', more: LATE_DETAIL },
  },
};
const AUDIO = '0123456789';
const FONT = 'fonts/InterVariable.woff2';
let desk, upstream, model, cookie;
let modelStatus = 200;

before(async () => {
  upstream = await fakeServer((req, res) => {
    const [, , slug, ...assetPath] = req.url.split('/');
    const file = assetPath.join('/');
    if (slug === UNMARKED) {
      return req.headers.authorization === `Bearer ${TOKEN}`
        ? res.writeHead(200).end('unmarked owner response')
        : res.writeHead(404).end();
    }
    if (slug !== SLUG) return res.writeHead(200).end(JSON.stringify(POINTS));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(404).end();
    const headers = { 'x-explainer-owner-only': '1', 'cache-control': 'no-store' };
    if (file === 'points.json') return res.writeHead(200, headers).end(JSON.stringify(POINTS));
    if (file === 'stage.html') return res.writeHead(200, headers).end('<section>Beispiel</section>');
    if (file === FONT) return res.writeHead(200, headers).end('fixture-font');
    if (file === 'audio.mp3' && req.headers.range === 'bytes=2-4') {
      return res.writeHead(206, { ...headers, 'content-length': 3, 'content-range': 'bytes 2-4/10' }).end(AUDIO.slice(2, 5));
    }
    return res.writeHead(404).end();
  });
  model = await fakeServer((_req, res) => {
    res.writeHead(modelStatus, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: 'Antwort aus dem Erklärpunkt.' } }], usage: { cost: 0.001 },
    }));
  });
  setEnv({
    EXPLAINER_ORIGIN: upstream.url, EXPLAINER_OWNER_ASSET_TOKEN: TOKEN,
    DESK_OWNER_EXPLAINER_ASK_MODEL: 'provider/synthetic', OPENROUTER_BASE_URL: model.url,
    DESK_OWNER_EXPLAINER_ASK_DIGESTS: createHash('sha256').update(SLUG).digest('hex'),
  });
  desk = await startGateway();
  cookie = (await login(desk.base)).cookie;
});

after(() => {
  desk.close();
  upstream.close();
  model.close();
});

const asset = (file, options) => fetch(`${desk.base}/api/explainer/${SLUG}/${file}`, options);
const ask = (cookie, { origin = DESK_ORIGIN, slug = SLUG, body = BODY } = {}) => fetch(`${desk.base}/api/explainer/${slug}/ask`, {
  method: 'POST', headers: { ...(cookie ? { cookie } : {}), origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

it('denies logged-out and expired requests before contacting the publisher or model', async () => {
  const { issueCookie } = await import('../src/auth.js');
  const expired = issueCookie(Date.now() - 31 * 86400_000).split(';')[0];
  for (const inactive of [undefined, expired]) {
    const headers = inactive ? { cookie: inactive } : {};
    for (const file of ['points.json', 'stage.html', 'audio.mp3', FONT]) {
      const r = await asset(file, { headers: { ...headers, range: 'bytes=2-4' } });
      assert.equal(r.status, 401);
      assert.equal(r.headers.get('cache-control'), 'no-store');
    }
    assert.equal((await ask(inactive)).status, 401);
  }
  assert.equal(upstream.seen.length, 0);
  assert.equal(model.seen.length, 0);
});

it('serves native assets and audio Range to owner without extending the general explainer cache', async () => {
  const { fetchExplainerFile } = await import('../src/explainer.js');
  for (const file of ['points.json', 'stage.html', 'points.json', FONT]) {
    const r = await asset(file, { headers: { cookie, authorization: 'Bearer from-browser' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('x-explainer-owner-only'), '1');
    assert.equal(r.headers.get('authorization'), null);
    const body = await r.text();
    if (file === FONT) {
      assert.equal(r.headers.get('content-type'), 'font/woff2');
      assert.equal(body, 'fixture-font');
    }
    assert.equal(upstream.seen.at(-1).headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(upstream.seen.at(-1).headers.cookie, undefined);
  }
  assert.equal(upstream.seen.filter((r) => r.url.endsWith('/points.json') && r.headers.authorization === `Bearer ${TOKEN}`).length, 2);
  assert.equal(await fetchExplainerFile(SLUG, 'points.json'), null);
  assert.equal(upstream.seen.at(-1).headers.authorization, undefined);
  const range = await asset('audio.mp3', { headers: { cookie, range: 'bytes=2-4' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('cache-control'), 'no-store');
  assert.equal(range.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await range.text(), '234');
});

it('rejects unmarked credentialed assets and keeps public asset loads uncredentialed', async () => {
  for (const file of ['points.json', 'audio.mp3']) {
    const r = await fetch(`${desk.base}/api/explainer/${UNMARKED}/${file}`, { headers: { cookie } });
    assert.equal(r.status, 404);
    assert.ok(!(await r.text()).includes('unmarked owner response'));
    assert.equal(upstream.seen.at(-1).headers.authorization, `Bearer ${TOKEN}`);
  }
  const start = upstream.seen.length;
  const publicAsset = `${desk.base}/api/explainer/public-cache-fixture/points.json`;
  for (let i = 0; i < 2; i++) {
    const r = await fetch(publicAsset, { headers: { cookie } });
    assert.equal(r.status, 200);
    await r.json();
  }
  assert.equal(upstream.seen.length - start, 1);
  assert.equal(upstream.seen.at(-1).headers.authorization, undefined);
});

it('answers using the selected point and supporting points from the same authorized page', async () => {
  assert.equal((await ask(cookie, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await ask(cookie, { slug: 'public-fixture' })).status, 503);
  assert.equal((await ask(cookie, { body: { ...BODY, pointId: 'constructor' } })).status, 404);
  assert.equal(model.seen.length, 0);
  const r = await ask(cookie);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await r.json(), { answer: 'Antwort aus dem Erklärpunkt.' });
  assert.equal(model.seen.length, 1);
  const call = model.seen[0].body;
  assert.deepEqual(call.provider, { zdr: true, data_collection: 'deny' });
  assert.equal(call.model, 'provider/synthetic');
  assert.deepEqual(call.reasoning, { enabled: false });
  const evidence = JSON.parse(call.messages[1].content);
  assert.equal(evidence.point, 'Auswahl\nBeispielinhalt');
  assert.equal(evidence.question, BODY.question);
  assert.equal(evidence.supportingPoints[0], `Späterer Abschnitt\n${LATE_DETAIL}`);
  assert.equal(evidence.supportingPoints[1], 'Nachtrag\nErgänzende Zahl\nBedingung');
  assert.ok(evidence.supportingPoints.every((excerpt) => excerpt.length <= 2000));
  assert.ok(evidence.supportingPoints.join('').length <= 20_000);
  const { limits } = await import('../src/limits.js');
  assert.equal(limits.costToday(), 0.001);

  modelStatus = 404;
  assert.equal((await ask(cookie)).status, 502);
  assert.equal(model.seen.length, 2);
  modelStatus = 200;
});

it('requires explicit Ask configuration and rejects a revoked owner even after an asset was requested', async () => {
  const configuredModel = process.env.DESK_OWNER_EXPLAINER_ASK_MODEL;
  try {
    for (const model of ['', 'provider/synthetic:online', 'provider/first,provider/second']) {
      process.env.DESK_OWNER_EXPLAINER_ASK_MODEL = model;
      assert.equal((await ask(cookie)).status, 503);
    }
  } finally {
    process.env.DESK_OWNER_EXPLAINER_ASK_MODEL = configuredModel;
  }
  const configuredDigests = process.env.DESK_OWNER_EXPLAINER_ASK_DIGESTS;
  try {
    process.env.DESK_OWNER_EXPLAINER_ASK_DIGESTS = '0'.repeat(64);
    assert.equal((await ask(cookie)).status, 503);
  } finally {
    process.env.DESK_OWNER_EXPLAINER_ASK_DIGESTS = configuredDigests;
  }
  const loggedOut = await fetch(desk.base + '/api/auth/logout', { method: 'POST', headers: { origin: DESK_ORIGIN, cookie } });
  assert.equal(loggedOut.status, 200);
  const count = upstream.seen.length;
  assert.equal((await asset('points.json', { headers: { cookie } })).status, 401);
  assert.equal((await ask(cookie)).status, 401);
  assert.equal(upstream.seen.length, count);
  assert.equal(model.seen.length, 2);
});

it('denies prior protected sessions on replacement and redacts asset paths in the production access logger', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-playback-replacement-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  async function startInstance(instance) {
    const child = spawn(process.execPath, ['-r', '../logkit/logkit-preload.cjs', '--input-type=module', '-e', `
      import { createApp } from './src/server.js';
      const { server } = createApp();
      server.listen(0, '127.0.0.1', () => process.send(server.address().port));
      process.once('message', () => server.close(() => process.stdout.write('', () => process.exit(0))));
    `], {
      cwd: new URL('../', import.meta.url),
      env: {
        NODE_ENV: 'test', LOG_APP: 'desk-owner-fixture', LOG_IP: '0', LOG_UA: '0',
        LOG_CONSOLE: '1', LOG_LEVEL: 'info', LOG_SKIP: '/healthz',
        DESK_ACCESS_CODE: process.env.DESK_ACCESS_CODE, DESK_SESSION_SECRET: process.env.DESK_SESSION_SECRET, DESK_ORIGIN,
        EXPLAINER_ORIGIN: upstream.url, EXPLAINER_OWNER_ASSET_TOKEN: TOKEN,
        DESK_OWNER_EXPLAINER_ASK_MODEL: 'provider/synthetic', OPENROUTER_BASE_URL: model.url, OPENROUTER_API_KEY: 'synthetic',
        DESK_RESEARCH: 'off',
        DESK_REVOKED_FILE: path.join(stateDir, `revoked-${instance}.json`),
        DESK_SESSIONS_FILE: path.join(stateDir, `sessions-${instance}.json`),
        DESK_DEVICES_FILE: path.join(stateDir, `devices-${instance}.json`),
        DESK_LINK_USES_FILE: path.join(stateDir, `links-${instance}.json`),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const closed = once(child, 'close');
    let logs = '';
    child.stdout.on('data', (data) => { logs += data; });
    child.stderr.on('data', (data) => { logs += data; });
    let stopping;
    const stop = () => stopping ??= (async () => {
      if (child.connected) child.send('stop');
      const deadline = setTimeout(() => child.kill(), 3000);
      try {
        await closed;
        return logs;
      } finally {
        clearTimeout(deadline);
      }
    })();
    t.after(stop);
    const [port] = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
    return { base: `http://127.0.0.1:${port}`, stop };
  }
  const request = (instance, file, cookie, extra) => fetch(
    `${instance.base}/api/explainer/${SLUG}/${file}`, { ...extra, headers: { ...extra?.headers, cookie } },
  );
  const first = await startInstance(1);
  const prior = (await login(first.base)).cookie;
  const revoked = (await login(first.base)).cookie;
  assert.equal((await request(first, 'stage.html', revoked)).status, 200);
  assert.equal((await fetch(first.base + '/api/auth/logout', { method: 'POST', headers: { cookie: revoked } })).status, 200);
  assert.equal((await request(first, 'stage.html', revoked)).status, 401);
  const firstLogs = await first.stop();

  const replacement = await startInstance(2);
  const modelCalls = model.seen.length;
  for (const stale of [prior, revoked]) {
    const upstreamStart = upstream.seen.length;
    const stage = await request(replacement, 'stage.html', stale);
    assert.equal(stage.status, 404);
    assert.equal(stage.headers.get('x-desk-owner-session-stale'), '1');
    assert.ok(!(await stage.text()).includes(SLUG));
    assert.equal((await request(replacement, 'audio.mp3', stale, { headers: { range: 'bytes=2-4' } })).status, 404);
    assert.equal((await request(replacement, 'audio.mp3', stale, { method: 'HEAD' })).status, 404);
    assert.equal((await request(replacement, 'ask', stale, { method: 'POST', headers: { origin: DESK_ORIGIN } })).status, 404);
    assert.equal(upstream.seen.length - upstreamStart, 3);
    assert.ok(upstream.seen.slice(upstreamStart).every((hit) => !hit.headers.authorization));
  }
  assert.equal(model.seen.length, modelCalls);
  assert.equal((await fetch(replacement.base + '/api/auth/me', { headers: { cookie: prior } })).status, 200);
  assert.equal((await fetch(replacement.base + '/api/explainer/public-fixture/points.json', { headers: { cookie: prior } })).status, 200);
  const fresh = (await login(replacement.base)).cookie;
  assert.equal((await request(replacement, 'stage.html', fresh)).status, 200);
  assert.equal((await request(replacement, 'audio.mp3', fresh, { headers: { range: 'bytes=2-4' } })).status, 206);
  const replacementLogs = await replacement.stop();
  for (const logs of [firstLogs, replacementLogs]) {
    assert.ok(!logs.includes(SLUG), 'the production logger omitted the fixture path');
    assert.ok(!logs.includes(TOKEN), 'the production logger omitted the fixture credential');
    const entries = logs.trim().split('\n').map((line) => JSON.parse(line));
    const access = entries.filter((entry) => entry.msg === 'http.request' && entry.path === '/api/explainer/*');
    assert.ok(access.some((entry) => entry.status === 200));
    assert.ok(access.some((entry) => entry.status >= 400));
    const audits = entries.map((entry) => entry.msg?.startsWith('{') ? JSON.parse(entry.msg) : entry);
    assert.ok(audits.some((entry) => entry.action === 'http.error' && JSON.parse(entry.detail).path === '/api/explainer/*'),
      'the gateway failure audit retained a generic explainer route');
  }
});
