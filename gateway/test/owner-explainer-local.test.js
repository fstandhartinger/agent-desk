import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, it } from 'node:test';
import { askLocal } from '../../bridge/src/pointAsk.js';
import { connectFakeBridge, DESK_ORIGIN, fakeServer, login, setEnv, startGateway } from './helpers/env.js';

const slug = 'synthetic-briefing-local-ask';
const digest = createHash('sha256').update(slug).digest('hex');
const token = randomBytes(32).toString('hex');
const points = {
  status: { title: 'Wochenbilanz', short: 'Diese Woche waren es 23 Testkonten. Davon verlängerten 7.' },
  costs: { title: 'Kosten je Pilot', short: 'Pro Pilot wurden 380 Euro ausgegeben. Die Gesamtausgaben lagen bei 1.140 Euro.' },
  review: { title: 'Freigabe', short: 'Zuerst gleicht Mira die Abrechnung ab. Erst danach gibt Jan den Bericht frei.' },
};
const testRealModel = process.env.DESK_TEST_LIVE_LOCAL === '1';
let desk, publisher, remote, cookie;

before(async () => {
  publisher = await fakeServer((req, res) => {
    if (req.url !== `/p/${slug}/points.json` || req.headers.authorization !== `Bearer ${token}`) {
      return res.writeHead(404).end();
    }
    return res.writeHead(200, {
      'x-explainer-owner-only': '1',
      'cache-control': 'no-store',
    }).end(JSON.stringify({ points }));
  });
  remote = await fakeServer((_req, res) => res.writeHead(500).end());
  setEnv({
    EXPLAINER_ORIGIN: publisher.url, EXPLAINER_OWNER_ASSET_TOKEN: token,
    DESK_OWNER_EXPLAINER_LOCAL_ASK_DIGESTS: digest,
    DESK_OWNER_EXPLAINER_ASK_DIGESTS: digest,
    DESK_OWNER_EXPLAINER_ASK_MODEL: 'provider/synthetic',
    OPENROUTER_BASE_URL: remote.url,
  });
  desk = await startGateway();
  cookie = (await login(desk.base)).cookie;
});

after(() => {
  desk?.close();
  publisher?.close();
  remote?.close();
});

function ask(question, { session = cookie, edition = slug } = {}) {
  return fetch(`${desk.base}/api/explainer/${edition}/ask`, {
    method: 'POST',
    headers: { ...(session ? { cookie: session } : {}), origin: DESK_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ pointId: 'status', question }),
  });
}

it('keeps a local edition off the remote provider even if the bridge is absent or fails', async (t) => {
  assert.equal((await ask('Wie viele Konten?', { session: null })).status, 401);
  assert.equal((await ask('Wie viele Konten?')).status, 503);
  assert.equal(publisher.seen.length, 0);

  const sandy = await connectFakeBridge(desk.port, { 'explainer.askLocal': () => assert.fail() }, { host: 'sandy' });
  t.after(() => sandy.ws.terminate());
  assert.equal((await ask('Wie viele Konten?')).status, 503);
  const bridge = await connectFakeBridge(desk.port, {
    'explainer.askLocal': () => { throw new Error('test failure'); },
  });
  t.after(() => bridge.ws.terminate());

  const failure = await ask('Wie viele Konten?');
  assert.equal(failure.status, 502);
  assert.equal(failure.headers.get('cache-control'), 'no-store');
  assert.equal((await ask('Wie viele Konten?', { edition: 'other-edition' })).status, 503);
  assert.equal(bridge.requests.filter(({ method }) => method === 'explainer.askLocal').length, 1);
  assert.equal(sandy.requests.filter(({ method }) => method === 'explainer.askLocal').length, 0);
  assert.equal(remote.seen.length, 0);
});

it('answers the synthetic briefing through the local model and validates citations', { skip: !testRealModel }, async (t) => {
  const bridge = await connectFakeBridge(desk.port, { 'explainer.askLocal': askLocal });
  t.after(() => bridge.ws.terminate());
  const examples = [
    { question: 'Wie viele Testkonten hatten wir diese Woche und wie viele verlängerten?', terms: [/23/, /7/], sources: /Wochenbilanz/ },
    { question: 'Wie viel wurde pro Pilot ausgegeben und wie hoch waren die Gesamtausgaben?', terms: [/380/, /1[. ]?140/], sources: /Kosten je Pilot/ },
    { question: 'Wer gibt den Bericht frei und was muss vorher geschehen?', terms: [/Mira/, /Abrechnung/, /Jan/], sources: /Freigabe/ },
    { question: 'Wie viele Testkonten gab es letzte Woche?', terms: [/nicht|fehl|unbekannt/i], sources: /Wochenbilanz/ },
  ];
  for (const [index, example] of examples.entries()) {
    const start = performance.now();
    const response = await ask(example.question);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { answer } = await response.json();
    const [text, sources] = answer.split('\n\nQuellen im Video: ');
    for (const term of example.terms) assert.match(text, term);
    assert.match(sources, example.sources);
    t.diagnostic(`Synthetic question ${index + 1}: ${((performance.now() - start) / 1000).toFixed(2)} s`);
  }
  const logout = await fetch(desk.base + '/api/auth/logout', { method: 'POST', headers: { origin: DESK_ORIGIN, cookie } });
  assert.equal(logout.status, 200);
  assert.equal((await ask('Wie viele Konten?')).status, 401);
  assert.equal(bridge.requests.filter(({ method }) => method === 'explainer.askLocal').length, 4);
  assert.equal(remote.seen.length, 0);
  t.diagnostic('OpenRouter calls: 0');
});
