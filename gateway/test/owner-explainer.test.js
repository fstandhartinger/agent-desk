import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, it } from 'node:test';
import { DESK_ORIGIN, fakeServer, login, setEnv, startGateway } from './helpers/env.js';

const SLUG = 'private-fixture-eee1234';
const TOKEN = randomBytes(32).toString('hex');
const BODY = { pointId: 'chosen', question: 'Wie ist dieser Punkt gemeint?' };
const POINTS = { page: { context: 'Other page content' }, points: { chosen: { title: 'Auswahl', short: 'Beispielinhalt' } } };
const AUDIO = '0123456789';
let desk, upstream, model, cookie;
let modelStatus = 200;

before(async () => {
  upstream = await fakeServer((req, res) => {
    const [, , slug, file] = req.url.split('/');
    if (slug !== SLUG) return res.writeHead(200).end(JSON.stringify(POINTS));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(404).end();
    const headers = { 'x-explainer-owner-only': '1', 'cache-control': 'no-store' };
    if (file === 'points.json') return res.writeHead(200, headers).end(JSON.stringify(POINTS));
    if (file === 'stage.html') return res.writeHead(200, headers).end('<section>Beispiel</section>');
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
    for (const file of ['points.json', 'stage.html', 'audio.mp3']) {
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
  for (const file of ['points.json', 'stage.html', 'points.json']) {
    const r = await asset(file, { headers: { cookie, authorization: 'Bearer from-browser' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('x-explainer-owner-only'), '1');
    assert.equal(r.headers.get('authorization'), null);
    await r.text();
    assert.equal(upstream.seen.at(-1).headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(upstream.seen.at(-1).headers.cookie, undefined);
  }
  assert.equal(upstream.seen.filter((r) => r.url.endsWith('/points.json')).length, 2);
  assert.equal(await fetchExplainerFile(SLUG, 'points.json'), null);
  assert.equal(upstream.seen.at(-1).headers.authorization, undefined);
  const range = await asset('audio.mp3', { headers: { cookie, range: 'bytes=2-4' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('cache-control'), 'no-store');
  assert.equal(range.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await range.text(), '234');
});

it('answers only about the chosen owner point, using a single configured ZDR model', async () => {
  assert.equal((await ask(cookie, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await ask(cookie, { slug: 'public-fixture' })).status, 404);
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
  assert.deepEqual(JSON.parse(call.messages[1].content), { point: 'Auswahl\nBeispielinhalt', question: BODY.question });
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
  const loggedOut = await fetch(desk.base + '/api/auth/logout', { method: 'POST', headers: { origin: DESK_ORIGIN, cookie } });
  assert.equal(loggedOut.status, 200);
  const count = upstream.seen.length;
  assert.equal((await asset('points.json', { headers: { cookie } })).status, 401);
  assert.equal((await ask(cookie)).status, 401);
  assert.equal(upstream.seen.length, count);
  assert.equal(model.seen.length, 2);
});
