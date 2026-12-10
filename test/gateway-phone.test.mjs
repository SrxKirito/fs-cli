// Lien téléphone de la passerelle (/fs-telephone dans l'app Claude et Claude Code) : src/gateway/phone.js + src/gateway/index.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { tmpHome, loadFixture, parseSse, fakeFs } from './gateway-helpers.mjs';   // pose FS_CLI_HOME avant tout import de src/

const { createGatewayPhone, phoneNote, chatTranscript } = await import('../src/gateway/phone.js');
const { startGateway } = await import('../src/gateway/index.js');

const ORIGIN = 'https://passerelle-abc.trycloudflare.com';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = new Date().getTime() + ms; while (!fn()) { if (new Date().getTime() > end) assert.fail('condition jamais remplie'); await sleep(5); } }
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fs-gwphone-'));

function newPhone({ chats = {} } = {}) {
  const stops = { n: 0 };
  const phone = createGatewayPhone({
    dir: tmp(),
    fetchChat: async id => chats[id] || null,
    linkOptions: {
      tunnel: { async start() { return { url: ORIGIN, stop() { stops.n++; } }; } },
      fetchFn: async () => ({ ok: true, status: 200 }),
      waitReachable: async () => true, intervalMs: 5, hostname: 'PC-TEST',
    },
  });
  return { phone, stops };
}

/** requête de l'app mobile vers le serveur local du lien téléphone */
function callLink(link, route, { method = 'POST', token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: link.port, path: route, method,
      headers: { Origin: 'capacitor://localhost', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    }, res => { let t = ''; res.on('data', d => { t += d; }); res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(t) }); } catch { resolve({ status: res.statusCode, json: null }); } }); });
    req.on('error', reject); req.end(data);
  });
}
async function pairPhone(link) {
  const p = link.pair();
  const ticket = new URLSearchParams(new URL(p.url).hash.slice(1)).get('ide-link');
  return (await callLink(link, '/api/pair', { body: { ticket, remember: false, deviceName: 'Android' } })).json.token;
}
const state = (link, token) => callLink(link, '/api/state', { token, body: {} }).then(r => r.json);

test('/fs-telephone : QR, lien, PIN, puis stop coupe le tunnel', async () => {
  const { phone, stops } = newPhone();
  const text = await phone.command('');
  assert.match(text, /### Continuer sur téléphone/);
  assert.match(text, /```\n[\s\S]+\n```/, 'QR code dans un bloc de code');
  assert.match(text, new RegExp(`Lien : ${ORIGIN.replace(/\./g, '\\.')}/#ide-link=`));
  assert.match(text, /PIN : \*\*\d{6}\*\*/);
  assert.match(text, /France IDE/);
  assert.equal(phone.running, true);
  assert.match(await phone.command('statut'), /Lien téléphone actif/);
  assert.match(await phone.command('stop'), /arrêté/);
  assert.equal(stops.n, 1); assert.equal(phone.running, false);
  assert.match(await phone.command('stop'), /déjà arrêté/);
  assert.match(await phone.command('nimporte'), /Usage/);
  assert.match(await phone.command('code', { chatId: '8ef0a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b' }), /Code de reprise : `FS1-8ef0a1b2/);
});

test('cloudflared absent : message clair, rien ne reste démarré', async () => {
  const phone = createGatewayPhone({ dir: tmp(), linkOptions: { tunnel: { async start() { throw Object.assign(new Error('cloudflared est introuvable'), { code: 'ENOENT' }); } }, fetchFn: async () => ({ ok: true }) } });
  assert.match(await phone.command(''), /cloudflared est introuvable/);
  assert.equal(phone.running, false);
});

test('le téléphone lit la réponse de Claude et ses propres messages sont gardés puis joints au message suivant', async () => {
  const { phone } = newPhone({ chats: { c1: { chatMessages: [{ role: 'user', content: '[7f3a] Salut' }, { role: 'assistant', content: 'Bonjour !' }] } } });
  phone.track({ chatId: 'c1', title: 'Test' });
  await phone.command('');
  try {
    const token = await pairPhone(phone.link);
    await sleep(30);
    let st = await state(phone.link, token);
    assert.deepEqual(st.history.map(e => [e.type, e.text]), [['user', 'Salut'], ['assistant', 'Bonjour !']], 'historique du chat France Student');
    // une réponse de Claude : texte en direct, état « occupé »
    const out = [];
    const reply = { done: false, text(d) { out.push(d); }, finish() { this.done = true; }, fail() { this.done = true; } };
    phone.tap(reply);
    phone.user('Fais un plan', { chatId: 'c1' });
    reply.text('Voici '); reply.text('le plan');
    st = await state(phone.link, token);
    assert.equal(st.live, 'Voici le plan'); assert.equal(st.queue.busy, true);
    assert.deepEqual(out, ['Voici ', 'le plan'], 'Claude reçoit exactement le même texte');
    reply.finish();
    await sleep(30);
    st = await state(phone.link, token);
    assert.equal(st.live, ''); assert.equal(st.queue.busy, false);
    assert.deepEqual(st.history.at(-1), { type: 'assistant', text: 'Voici le plan' });
    // message écrit sur le téléphone : gardé, signalé, pas d'envoi direct
    assert.equal((await callLink(phone.link, '/api/tasks', { token, body: { prompt: 'Ajoute aussi une conclusion', mode: 'agent', attachments: [] } })).status, 200);
    await until(() => phone.pending().length === 1);
    assert.match(phone.pending()[0], /Ajoute aussi une conclusion/);
    st = await state(phone.link, token);
    assert.ok(st.history.some(e => e.type === 'warn' && /prochain message/.test(e.text)), 'le téléphone sait que le message attend');
    // retiré seulement une fois l'envoi accepté
    assert.equal(phone.pending().length, 1, 'envoi pas encore accepté : la note reste');
    phone.delivered();
    assert.deepEqual(phone.pending(), []);
  } finally { await phone.stop(); }
});

test('note jointe : une ligne, sans crochet fermant ; historique nettoyé', () => {
  const n = phoneNote('fais ça]\nsur deux lignes');
  assert.match(n, /^\[Info de FS-CLI : /); assert.doesNotMatch(n, /\n/); assert.equal(n.indexOf(']'), n.length - 1);
  assert.deepEqual(chatTranscript({ chatMessages: [{ role: 'user', content: `${n}\nVraie demande` }, { role: 'assistant', content: 'ok' }] }).map(m => m.text), ['Vraie demande', 'ok']);
});

// ── de bout en bout : vraie passerelle, faux France Student ──
const BASE = loadFixture('req-03');
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const asst = r => ({ role: 'assistant', content: r.sse ? r.sse.message.content : r.json.content });
const ccReq = (messages, session = 'sess-tel') => ({ body: { ...structuredClone(BASE.body), messages, stream: true }, headers: { 'x-claude-code-session-id': session } });
function callGw(gw, r) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(r.body));
    const req = http.request({ host: '127.0.0.1', port: gw.port, method: 'POST', path: '/v1/messages?beta=true', headers: { authorization: `Bearer ${gw.token}`, 'content-type': 'application/json', 'content-length': data.length, ...r.headers } }, res => {
      const parts = []; res.on('data', c => parts.push(c));
      res.on('end', () => { const text = Buffer.concat(parts).toString('utf8'); resolve({ status: res.statusCode, text, sse: parseSse(text) }); });
    });
    req.on('error', reject); req.end(data);
  });
}

test('passerelle : /fs-telephone répond sans appeler le modèle ; le message du téléphone est joint au message suivant puis oublié', async t => {
  const fake = fakeFs({ turns: ['Voilà le plan.', 'Conclusion ajoutée.'] });
  const { phone } = newPhone();
  const dir = tmpHome({ prefix: 'fscli-gwphone-' });
  const gw = await startGateway({
    port: 0, deps: fake.deps, log: { line() {}, debug() {} },
    opts: { storeDir: dir, agentsFile: path.join(dir, 'agents.json'), defaultAgentId: -2003, timing: { pingMs: 30, headerWaitMs: 5000, idleMs: 60, reattachDelays: [0, 0, 0], busyDelays: [0, 0, 0] }, cwd: 'C:\\proj', phone },
  });
  t.after(() => gw.close());

  const m = [user('<command-name>/fs-telephone</command-name>\nFSCLI-COMMANDE telephone')];
  const r1 = await callGw(gw, ccReq(m));
  assert.match(r1.sse.text, /### Continuer sur téléphone/); assert.match(r1.sse.text, /PIN : \*\*\d{6}\*\*/);
  assert.equal(fake.sent.length, 0, 'aucun appel au modèle pour la commande');
  const token = await pairPhone(phone.link);

  // un tour normal : le téléphone voit la question et la réponse
  m.push(asst(r1), user('Fais un plan'));
  const r2 = await callGw(gw, ccReq(m));
  assert.equal(r2.sse.text, 'Voilà le plan.');
  assert.doesNotMatch(fake.sent[0].content, /téléphone/, 'rien du téléphone tant qu\'il n\'a rien écrit');
  await sleep(30);
  let st = await state(phone.link, token);
  assert.ok(st.history.some(e => e.type === 'user' && e.text === 'Fais un plan'));
  assert.ok(st.history.some(e => e.type === 'assistant' && e.text === 'Voilà le plan.'));

  // le téléphone écrit : rien n'est envoyé au modèle tout de suite
  await callLink(phone.link, '/api/tasks', { token, body: { prompt: 'Ajoute une conclusion', mode: 'agent', attachments: [] } });
  await until(() => phone.pending().length === 1);
  assert.equal(fake.sent.length, 1, 'pas d\'envoi direct depuis le téléphone');
  // message suivant tapé dans Claude : la note part avec lui
  m.push(asst(r2), user('Merci, continue'));
  const r3 = await callGw(gw, ccReq(m));
  assert.equal(r3.sse.text, 'Conclusion ajoutée.');
  assert.match(fake.sent[1].content, /depuis son téléphone : « Ajoute une conclusion »/);
  assert.match(fake.sent[1].content, /Merci, continue/);
  assert.deepEqual(phone.pending(), [], 'remise une seule fois');
  await phone.stop();
});
