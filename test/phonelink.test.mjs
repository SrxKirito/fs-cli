// Lien téléphone (/telephone) : serveur IDE Link, appairage, reconnexion automatique chiffrée, tunnel, QR code.
// Les tests jouent le rôle de l'app mobile, avec le même contrat que mobile/www/js/ide-link.js et ide-link-remembered.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const { createPhoneLink, cloudflaredTunnel, RELAY, TICKET_MS, INBOX } = await import('../src/phonelink.js');
const { qrMatrix, qrLines, layout, MAX_VERSION } = await import('../src/qr.js');
const ui = await import('../src/ui.js');

const ORIGIN = 'https://demo-abc.trycloudflare.com';
const AAD = 'frst-ide-link-discovery-v1';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fs-phone-'));
async function until(fn, ms = 3000) { const end = new Date().getTime() + ms; while (!fn()) { if (new Date().getTime() > end) assert.fail('condition jamais remplie'); await sleep(5); } }

/** PC simulé : hôte factice (fs-cli), tunnel factice, service ntfy factice qui garde les annonces publiées */
function setup({ dir = tmp(), backfill = [], tunnel } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const host = {
    busy: false, submitted: [], ended: 0, interrupted: 0, chatId: null, project: 'Mémoire', link: null,
    isBusy() { return this.busy; }, info() { return { project: this.project, chatId: this.chatId, title: '' }; },
    submit(text, files = []) { this.submitted.push(text); this.files = files; this.busy = true; this.link.recordUser(text); },   // comme main.js : handleInput met busy, la saisie est notée
    approvals() { return this.allow === true; }, interrupt() { this.interrupted++; }, turnEnded() { this.ended++; }, async backfill() { return backfill; },
  };
  const posts = [], stops = { n: 0 };
  const fetchFn = async (url, init) => { posts.push({ url, body: init?.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200 }; };
  const link = createPhoneLink({
    dir, host, fetchFn, now: () => clock.t, hostname: 'PC-TEST', waitReachable: async () => true, intervalMs: 5,
    tunnel: tunnel || { async start() { return { url: ORIGIN, stop() { stops.n++; } }; } },
  });
  host.link = link;
  return { link, host, clock, posts, dir, stops };
}

/** requête de l'app mobile vers le serveur local (Origin natif, Host = 127.0.0.1:port) */
function call(link, route, { method = 'POST', token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: link.port, path: route, method,
      headers: { Origin: 'capacitor://localhost', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    }, res => {
      let text = ''; res.on('data', d => { text += d; });
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(text) }); } catch { resolve({ status: res.statusCode, json: null, text }); } });
    });
    req.on('error', reject); req.end(data);
  });
}
const ticketOf = url => new URLSearchParams(new URL(url).hash.slice(1)).get('ide-link');
async function pairPhone(link, { remember = true } = {}) {
  const p = link.pair();
  return call(link, '/api/pair', { body: { ticket: ticketOf(p.url), remember, deviceName: 'Android' } });
}
const mac = (credential, purpose, proof) => crypto.createHmac('sha256', Buffer.from(credential, 'base64url')).update(purpose + ':' + JSON.stringify(proof)).digest('base64url');
function openAnnouncement(post, discoveryKey) {   // ce que fait le téléphone : AES-256-GCM, données = chiffré + étiquette de 16 octets
  const env = post.body, buf = Buffer.from(env.data, 'base64url');
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(discoveryKey, 'base64url'), Buffer.from(env.iv, 'base64url'));
  d.setAAD(Buffer.from(AAD)); d.setAuthTag(buf.subarray(buf.length - 16));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8'));
}
const lastAnnouncement = (posts, saved) => openAnnouncement(posts.filter(p => p.url === `${RELAY}/frst-ide-${saved.id}`).at(-1), saved.discoveryKey);
/** reconnexion du téléphone sans scan : /api/identity (preuve du PC) puis /api/resume (preuve du téléphone) */
async function resumePhone(link, saved, { badMac = false, wait = 0, clock } = {}) {
  const nonce = crypto.randomBytes(32).toString('base64url');
  const id = await call(link, '/api/identity?nonce=' + nonce, { method: 'GET' });
  if (id.status !== 200) return { id };
  const p = id.json.proof, proof = { v: 1, id: p.id, origin: p.origin, nonce: p.nonce, challenge: p.challenge, expiresAt: p.expiresAt };
  assert.equal(proof.id, saved.id); assert.equal(proof.nonce, nonce);
  assert.equal(id.json.mac, mac(saved.credential, 'server', proof), 'le PC prouve son identité');
  if (clock && wait) clock.t += wait;
  const resume = await call(link, '/api/resume', { body: { challenge: p.challenge, mac: badMac ? 'x'.repeat(43) : mac(saved.credential, 'client', proof) } });
  return { id, proof, resume };
}
const finish = async (...links) => { for (const l of links) await l.stop(); };

test('appairage par QR : ticket à usage unique, jeton de session, identité durable pour la reconnexion', async () => {
  const { link } = setup(); await link.start();
  try {
    assert.equal(link.status().running, true);
    const p = link.pair();
    assert.equal(p.origin, ORIGIN); assert.match(p.pin, /^[0-9]{6}$/);
    assert.match(p.url, /^https:\/\/demo-abc\.trycloudflare\.com\/#ide-link=[A-Za-z0-9_-]{43}$/, 'forme exigée par ideLinkAddress() du client');
    const r = await call(link, '/api/pair', { body: { ticket: ticketOf(p.url), remember: true, deviceName: 'Android' } });
    assert.equal(r.status, 200); assert.match(r.json.token, /^[A-Za-z0-9_-]{43}$/);
    const s = r.json.remembered;
    assert.equal(s.v, 1); assert.equal(s.relay, 'https://ntfy.sh'); assert.equal(s.name, 'PC-TEST');
    for (const k of ['id', 'discoveryKey', 'credential']) assert.match(s[k], /^[A-Za-z0-9_-]{43}$/, k);
    const again = await call(link, '/api/pair', { body: { ticket: ticketOf(p.url), remember: true } });
    assert.equal(again.status, 401, 'le ticket ne sert qu\'une fois');
    const no = await pairPhone(link, { remember: false });
    assert.equal(no.status, 200); assert.equal(no.json.remembered, undefined, 'sans mémorisation : pas d\'identité envoyée');
  } finally { await finish(link); }
});

test('PIN : six chiffres, cinq essais, usage unique', async () => {
  const { link } = setup(); await link.start();
  try {
    let p = link.pair();
    assert.equal((await call(link, '/api/pair', { body: { pin: p.pin === '000000' ? '111111' : '000000' } })).status, 401);
    assert.equal((await call(link, '/api/pair', { body: { pin: 'abcdef' } })).status, 401);
    const ok = await call(link, '/api/pair', { body: { pin: p.pin } });
    assert.equal(ok.status, 200); assert.match(ok.json.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await call(link, '/api/pair', { body: { pin: p.pin } })).status, 401, 'PIN déjà utilisé');
    p = link.pair();
    for (let i = 0; i < 5; i++) assert.equal((await call(link, '/api/pair', { body: { pin: '12345' + i } })).status, 401);
    const blocked = await call(link, '/api/pair', { body: { pin: p.pin } });
    assert.equal(blocked.status, 429, 'au 6e essai le PIN est invalidé, même le bon'); 
  } finally { await finish(link); }
});

test('QR et PIN expirent après 10 minutes', async () => {
  const { link, clock } = setup(); await link.start();
  try {
    const p = link.pair();
    assert.equal(p.expiresAt - clock.t, TICKET_MS); assert.equal(TICKET_MS, 600_000);
    clock.t += TICKET_MS + 1;
    assert.equal((await call(link, '/api/pair', { body: { ticket: ticketOf(p.url) } })).status, 401);
    assert.equal(link.status().pairing, null);
  } finally { await finish(link); }
});

test('adresse et origine : seul le tunnel ou localhost, seule l\'app mobile', async () => {
  const { link } = setup(); await link.start();
  try {
    const p = link.pair(), body = { ticket: ticketOf(p.url) };
    assert.equal((await call(link, '/api/pair', { body, headers: { Host: 'evil.example' } })).status, 421, 'DNS rebinding refusé');
    assert.equal((await call(link, '/api/pair', { body, headers: { Origin: 'https://evil.example' } })).status, 403, 'page web refusée');
    assert.equal((await call(link, '/api/pair', { body, headers: { Host: 'demo-abc.trycloudflare.com' } })).status, 200, 'le nom du tunnel est accepté');
    assert.equal((await call(link, '/api/ping', { method: 'GET' })).status, 200);
    assert.equal((await call(link, '/nimporte', { method: 'GET' })).status, 404);
    assert.equal((await call(link, '/api/state', { body: {} })).status, 401, 'sans jeton');
  } finally { await finish(link); }
});

test('état : fil de la conversation, texte en direct, « inchangé » avec since', async () => {
  const { link, host } = setup({ backfill: [{ role: 'user', text: 'Salut' }, { role: 'assistant', text: 'Bonjour !' }] });
  host.chatId = 'c1'; await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    await sleep(20);
    let st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.deepEqual(st.history.map(e => [e.type, e.text]), [['user', 'Salut'], ['assistant', 'Bonjour !']], 'conversation déjà commencée : le téléphone la voit');
    assert.equal(st.session.project, 'Mémoire'); assert.deepEqual(st.pending, []); assert.deepEqual(st.toolGroups, []);
    assert.equal(st.queue.enabled, true); assert.equal(st.queue.busy, false); assert.deepEqual(st.queue.tasks, []);
    const same = await call(link, '/api/state?since=' + st.revision, { token, body: {} });
    assert.deepEqual(same.json, { unchanged: true, revision: st.revision });
    link.recordUser('Fais-moi un plan'); link.onText('text', 'Voici '); link.onText('text', 'le plan');
    st = (await call(link, '/api/state?since=' + st.revision, { token, body: {} })).json;
    assert.equal(st.live, 'Voici le plan'); assert.equal(st.history.at(-1).text, 'Fais-moi un plan');
    link.onText('textEnd', '');
    st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.equal(st.live, ''); assert.deepEqual(st.history.at(-1), { type: 'assistant', text: 'Voici le plan' });
    link.recordUser('/usage'); link.recordUser('  ');
    assert.equal((await call(link, '/api/state', { token, body: {} })).json.history.length, 4, 'les commandes du PC ne sont pas montrées');
  } finally { await finish(link); }
});

test('message du téléphone : file, un seul envoi au PC, pas de doublon, fin de tour', async () => {
  const { link, host } = setup(); await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    const send = prompt => call(link, '/api/tasks', { token, body: { prompt, mode: 'agent', attachments: [] } });
    assert.equal((await send('Crée un fichier test.txt')).status, 200);
    await until(() => host.submitted.length === 1);
    assert.deepEqual(host.submitted, ['Crée un fichier test.txt']);
    let st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.equal(st.history.filter(e => e.type === 'user').length, 1, 'le message n\'apparaît qu\'une fois');
    assert.deepEqual(st.queue.tasks.map(t => t.status), ['running']); assert.equal(st.queue.busy, true);
    await send('Deuxième demande'); await sleep(60);
    assert.equal(host.submitted.length, 1, 'le PC travaille : la suite attend');
    st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.deepEqual(st.queue.tasks.map(t => t.status), ['running', 'pending']);
    host.busy = false;
    await until(() => host.ended === 1); await until(() => host.submitted.length === 2);
    assert.equal(host.submitted[1], 'Deuxième demande');
    await sleep(30);   // le tour dure un instant : le suivi le voit commencer
    host.busy = false; await until(() => host.ended === 2);
    st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.deepEqual(st.queue.tasks, [], 'file vidée à la fin'); assert.equal(st.history.filter(e => e.type === 'user').length, 2);
  } finally { await finish(link); }
});

test('ce que le téléphone ne peut pas faire : commandes, shell, pièces jointes, validations, file pleine', async () => {
  const { link, host } = setup(); host.busy = true; await link.start();   // PC occupé : rien ne part
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    const task = body => call(link, '/api/tasks', { token, body });
    for (const prompt of ['/mode bypass', '/usage', '!del *', '', '   ']) assert.equal((await task({ prompt })).status, 400, JSON.stringify(prompt));
    assert.equal((await task({ prompt: 'x'.repeat(20_001) })).status, 413);
    assert.equal((await task({ prompt: 'x', attachments: 'pas une liste' })).status, 400);
    assert.equal((await call(link, '/api/prompt', { token, body: { id: 'x', answer: 'o' } })).status, 404, 'aucune validation en attente : rien à valider');
    assert.equal((await call(link, '/api/ide', { token, body: { action: 'catalog' } })).status, 501);
    assert.equal((await call(link, '/api/queue', { token, body: { action: 'steer', id: 'x' } })).status, 400);
    for (let i = 0; i < 10; i++) assert.equal((await task({ prompt: 'demande ' + i })).status, 200);
    assert.equal((await task({ prompt: 'de trop' })).status, 409, 'file limitée à 10');
    assert.equal(host.submitted.length, 0);
  } finally { await finish(link); }
});

test('file : pause, reprise, retrait, arrêt', async () => {
  const { link, host } = setup(); await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    const act = body => call(link, '/api/queue', { token, body });
    assert.equal((await act({ action: 'pause' })).status, 200);
    await call(link, '/api/tasks', { token, body: { prompt: 'en pause' } }); await sleep(40);
    assert.equal(host.submitted.length, 0, 'file suspendue : rien ne part');
    let st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.equal(st.queue.enabled, false);
    assert.equal((await act({ action: 'remove', id: st.queue.tasks[0].id })).status, 200);
    assert.equal((await act({ action: 'remove', id: 'inconnu' })).status, 404);
    await call(link, '/api/tasks', { token, body: { prompt: 'repart' } });
    assert.equal((await act({ action: 'start' })).status, 200);
    await until(() => host.submitted.length === 1);
    assert.equal((await act({ action: 'interrupt' })).status, 200); assert.equal(host.interrupted, 1);
  } finally { await finish(link); }
});

test('validation attendue sur le PC : visible sur le téléphone, qui ne peut pas y répondre par défaut', async () => {
  const { link } = setup(); await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    const end = link.awaiting('Écrire test.txt ?');
    let st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.equal(st.history.at(-1).type, 'warn'); assert.match(st.history.at(-1).text, /Écrire test\.txt \?/);
    assert.equal(st.pending.length, 1); assert.equal(st.pending[0].kind, 'info', 'simple information : aucun bouton Autoriser');
    assert.match(st.pending[0].prefix, /Écrire test\.txt \?/);
    assert.equal((await call(link, '/api/prompt', { token, body: { id: st.pending[0].id, answer: 'o' } })).status, 400, 'pas de validation depuis le téléphone par défaut');
    end(); end();
    st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.equal(st.history.some(e => e.type === 'warn'), false); assert.deepEqual(st.pending, []);
  } finally { await finish(link); }
});

test('validation depuis le téléphone (/telephone autoriser) : autoriser ou refuser, une seule fois, jamais sans l\'accord du PC', async () => {
  const { link, host } = setup(); await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    const answers = []; const remote = { refuseIndex: 2, answer: i => { answers.push(i); return true; } };
    const state = async () => (await call(link, '/api/state', { token, body: {} })).json;
    const reply = (id, answer) => call(link, '/api/prompt', { token, body: { id, answer } });
    // PC verrouillé : la validation n'a pas de bouton, même si l'appelant propose une réponse à distance
    let end = link.awaiting('Écrire a.txt ?', remote);
    let st = await state(); assert.equal(st.pending[0].kind, 'info'); assert.equal((await reply(st.pending[0].id, 'o')).status, 400); assert.deepEqual(answers, []); end();
    // autorisé sur le PC : carte « Autoriser / Refuser »
    host.allow = true;
    end = link.awaiting('Écrire a.txt ?', remote);
    st = await state(); assert.equal(st.pending[0].kind, 'confirm'); assert.match(st.pending[0].prefix, /Écrire a\.txt/);
    assert.equal((await reply(st.pending[0].id, 'toujours')).status, 400, 'seulement o ou n : jamais « toujours »');
    assert.equal((await reply(st.pending[0].id, 'o')).status, 200); assert.deepEqual(answers, [0]);
    assert.equal((await reply(st.pending[0].id, 'o')).status, 404, 'une validation ne se répond qu\'une fois'); end();
    end = link.awaiting('Lancer npm test ?', remote);
    st = await state(); assert.equal((await reply(st.pending[0].id, 'n')).status, 200); assert.deepEqual(answers, [0, 2], 'refuser = dernière option'); end();
    // question pas encore affichée sur le PC : 409, elle reste en attente
    const notYet = { refuseIndex: 1, answer: () => false };
    end = link.awaiting('Autre ?', notYet); st = await state();
    assert.equal((await reply(st.pending[0].id, 'o')).status, 409); assert.equal((await state()).pending.length, 1); end();
    // question sans moyen de répondre à distance (ex. action dangereuse) : information seulement
    end = link.awaiting('⚠ rm -rf ?'); st = await state(); assert.equal(st.pending[0].kind, 'info'); assert.equal((await reply(st.pending[0].id, 'o')).status, 400); end();
  } finally { await finish(link); }
});

test('pièces jointes : écrites en fichiers temporaires, transmises à part au PC, effacées à la fin du tour', async () => {
  const { link, host } = setup(); await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    const dataUrl = (type, text) => `data:${type};base64,${Buffer.from(text).toString('base64')}`;
    const r = await call(link, '/api/tasks', { token, body: { prompt: 'Résume', attachments: [
      { name: 'notes.txt', kind: 'file', data: dataUrl('text/plain', 'ligne 1\nligne 2') },
      { name: '../../evil:name?.md', kind: 'file', data: dataUrl('text/markdown', '# titre') },
      { name: 'photo', kind: 'image', data: 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]).toString('base64') } ] } });
    assert.equal(r.status, 200);
    await until(() => host.submitted.length === 1);
    const paths = host.files;
    assert.equal(host.submitted[0], 'Résume', 'le texte envoyé au modèle reste celui de l\'utilisateur : aucun chemin dedans'); assert.equal(paths.length, 3);
    for (const p of paths) { assert.ok(p.startsWith(INBOX + path.sep), 'dans le dossier temporaire'); assert.ok(fs.existsSync(p)); assert.ok(!path.basename(p).match(/[\\/:*?"<>|]/), path.basename(p)); }
    assert.equal(fs.readFileSync(paths[0], 'utf8'), 'ligne 1\nligne 2');
    assert.ok(paths[2].endsWith('.png'), 'image sans extension : extension ajoutée d\'après son type');
    const st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.equal(st.history.filter(e => e.type === 'user').length, 1, 'pas de doublon');
    assert.match(st.history.at(-1).text, /📎 notes\.txt, .*photo\.png/);
    assert.ok(!st.history.at(-1).text.includes(INBOX), 'le téléphone ne voit pas les chemins du PC');
    host.busy = false; await until(() => host.ended === 1);
    assert.ok(paths.every(p => !fs.existsSync(p)), 'fichiers effacés après le tour');
  } finally { await finish(link); }
});

test('pièces jointes refusées : trop nombreuses, trop lourdes, binaires, mal formées, retrait de la file', async () => {
  const inboxCount = () => (fs.existsSync(INBOX) ? fs.readdirSync(INBOX).length : 0), before = inboxCount();
  const { link, host } = setup(); host.busy = true; await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    const txt = (name, text = 'a') => ({ name, kind: 'file', data: `data:text/plain;base64,${Buffer.from(text).toString('base64')}` });
    const send = attachments => call(link, '/api/tasks', { token, body: { prompt: 'x', attachments } });
    assert.equal((await send(Array.from({ length: 5 }, (_, i) => txt(`f${i}.txt`)))).status, 400);
    assert.equal((await send([{ name: 'gros.bin', kind: 'file', data: 'data:text/plain;base64,' + Buffer.alloc(2 * 1024 * 1024 + 1, 65).toString('base64') }])).status, 413);
    const pdf = await send([{ name: 'cv.pdf', kind: 'file', data: 'data:application/pdf;base64,' + Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]).toString('base64') }]);
    assert.equal(pdf.status, 400); assert.match(pdf.json.error, /cv\.pdf.*ni une image ni un fichier texte/);
    for (const data of ['pas-une-url', 'data:text/plain;base64,@@@', 'data:text/plain,abc', 42]) assert.equal((await send([{ name: 'a.txt', data }])).status, 400, String(data));
    assert.equal(inboxCount(), before, 'aucun fichier laissé par un envoi refusé');
    assert.equal((await send([])).status, 200);   // liste vide : message normal
    assert.equal((await call(link, '/api/tasks', { token, body: { prompt: '', attachments: [txt('seul.txt')] } })).status, 200, 'fichier sans texte : demande par défaut');
    const st = (await call(link, '/api/state', { token, body: {} })).json, withFile = st.queue.tasks.at(-1);
    assert.match(withFile.prompt, /fichiers? joints?/);
    assert.equal(inboxCount(), before + 1);
    assert.equal((await call(link, '/api/queue', { token, body: { action: 'remove', id: withFile.id } })).status, 200);
    assert.equal(inboxCount(), before, 'retirée de la file : fichiers effacés');
    await call(link, '/api/tasks', { token, body: { prompt: 'encore', attachments: [txt('b.txt')] } });
    assert.equal(inboxCount(), before + 1);
  } finally { await finish(link); }
  assert.equal(inboxCount(), before, 'arrêt : fichiers en attente effacés');
});
test('reconnexion automatique : annonce chiffrée, preuve mutuelle HMAC, nouveau jeton sans scan', async () => {
  const { link, posts, clock } = setup(); await link.start();
  try {
    const { json: { token, remembered: saved } } = await pairPhone(link);
    await until(() => posts.length >= 1);
    assert.equal(posts[0].url, `${RELAY}/frst-ide-${saved.id}`);
    const rec = lastAnnouncement(posts, saved);
    assert.deepEqual([rec.v, rec.id, rec.origin, rec.online, rec.revoked], [1, saved.id, ORIGIN, true, false]);
    assert.ok(rec.expiresAt > clock.t && rec.expiresAt <= clock.t + 46 * 60_000, 'le client refuse au-delà de 46 minutes');
    assert.ok(posts.length > 0); assert.ok(!JSON.stringify(posts).includes(saved.credential) && !JSON.stringify(posts).includes(saved.discoveryKey), 'ni clé ni secret en clair sur ntfy');
    assert.ok(!JSON.stringify(posts).includes(ORIGIN), 'adresse du tunnel chiffrée');
    assert.throws(() => openAnnouncement(posts[0], crypto.randomBytes(32).toString('base64url')), 'une autre clé ne lit rien');
    // le téléphone revient plus tard, sans scanner
    const r = await resumePhone(link, saved);
    assert.equal(r.resume.status, 200); assert.match(r.resume.json.token, /^[A-Za-z0-9_-]{43}$/); assert.notEqual(r.resume.json.token, token);
    assert.ok(r.proof.expiresAt - clock.t <= 35_000, 'preuve valable moins de 35 s (contrôle du client)');
    assert.equal((await call(link, '/api/state', { token: r.resume.json.token, body: {} })).status, 200);
  } finally { await finish(link); }
});

test('reconnexion : preuve fausse, défi rejoué ou périmé, nonce invalide → refus', async () => {
  const { link, clock } = setup(); await link.start();
  try {
    const { json: { remembered: saved } } = await pairPhone(link);
    assert.equal((await resumePhone(link, saved, { badMac: true })).resume.status, 401);
    const ok = await resumePhone(link, saved);
    assert.equal(ok.resume.status, 200);
    assert.equal((await call(link, '/api/resume', { body: { challenge: ok.proof.challenge, mac: mac(saved.credential, 'client', ok.proof) } })).status, 401, 'un défi ne sert qu\'une fois');
    assert.equal((await resumePhone(link, saved, { wait: 30_000, clock })).resume.status, 401, 'défi périmé');
    assert.equal((await call(link, '/api/identity?nonce=court', { method: 'GET' })).status, 404);
    const other = { ...saved, credential: crypto.randomBytes(32).toString('base64url') };
    const nonce = crypto.randomBytes(32).toString('base64url'), id = await call(link, '/api/identity?nonce=' + nonce, { method: 'GET' });
    assert.notEqual(id.json.mac, mac(other.credential, 'server', id.json.proof), 'un faux PC ne pourrait pas produire ce MAC');
  } finally { await finish(link); }
});

test('trop d\'échecs : le serveur répond 429 pendant une minute', async () => {
  const { link, clock } = setup(); await link.start();
  try {
    for (let i = 0; i < 10; i++) assert.equal((await call(link, '/api/state', { token: 'x'.repeat(43), body: {} })).status, 401);
    assert.equal((await call(link, '/api/state', { token: 'x'.repeat(43), body: {} })).status, 429);
    clock.t += 61_000;
    assert.equal((await call(link, '/api/state', { token: 'x'.repeat(43), body: {} })).status, 401, 'le blocage se lève');
  } finally { await finish(link); }
});

test('arrêt : annonce « hors ligne », tunnel coupé, serveur fermé, jetons morts', async () => {
  const { link, posts, stops } = setup(); await link.start();
  const { json: { token, remembered: saved } } = await pairPhone(link);
  await until(() => posts.length >= 1);
  const port = link.port;
  assert.equal(await link.stop(), true);
  assert.equal(stops.n, 1); assert.equal(link.status().running, false);
  const rec = lastAnnouncement(posts, saved);
  assert.equal(rec.online, false); assert.equal(rec.revoked, false);
  await assert.rejects(() => new Promise((res, rej) => { const r = http.get({ host: '127.0.0.1', port, path: '/api/ping' }, res); r.on('error', rej); }), 'plus aucun serveur');
  assert.equal(await link.stop(), false, 'arrêt répété sans effet');
  const again = setup();   // autre instance : les jetons d'avant n'existent plus
  assert.ok(token);
  await again.link.start();
  try { assert.equal((await call(again.link, '/api/state', { token, body: {} })).status, 401); } finally { await finish(again.link); }
});

test('redémarrage : même identité, nouvelle adresse, numéro de séquence croissant, plus de scan', async () => {
  const dir = tmp();
  const a = setup({ dir }); await a.link.start();
  const { json: { remembered: saved } } = await pairPhone(a.link);
  await until(() => a.posts.length >= 1);
  const first = lastAnnouncement(a.posts, saved);
  await a.link.stop();
  const file = path.join(dir, 'phonelink.json');
  assert.ok(fs.existsSync(file)); assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).credential, saved.credential);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'secret lisible par toi seul');
  const NEW = 'https://autre-adresse-xyz.trycloudflare.com';
  const b = setup({ dir, tunnel: { async start() { return { url: NEW, stop() {} }; } } });
  b.clock.t = a.clock.t + 3_600_000; await b.link.start();
  try {
    await until(() => b.posts.length >= 1);
    const second = lastAnnouncement(b.posts, saved);
    assert.equal(second.origin, NEW); assert.equal(second.online, true); assert.ok(second.seq > first.seq, 'le client refuse une séquence plus ancienne');
    const r = await resumePhone(b.link, saved);
    assert.equal(r.proof.origin, NEW); assert.equal(r.resume.status, 200, 'le téléphone se reconnecte sans rescanner');
  } finally { await finish(b.link); }
});

test('oublier : annonce « révoqué », fichier supprimé, plus de reconnexion possible', async () => {
  const { link, posts, dir } = setup(); await link.start();
  try {
    const { json: { token, remembered: saved } } = await pairPhone(link);
    await until(() => posts.length >= 1);
    assert.equal(await link.forget(), true);
    const rec = lastAnnouncement(posts, saved);
    assert.equal(rec.revoked, true); assert.equal(rec.online, false);
    assert.equal(fs.existsSync(path.join(dir, 'phonelink.json')), false); assert.equal(link.status().remembered, false);
    assert.equal((await call(link, '/api/identity?nonce=' + crypto.randomBytes(32).toString('base64url'), { method: 'GET' })).status, 404);
    assert.equal((await call(link, '/api/state', { token, body: {} })).status, 401, 'sessions coupées');
    assert.equal(await link.forget(), false);
  } finally { await finish(link); }
});

test('déconnexion depuis le téléphone : sa session se ferme, le PC reste actif', async () => {
  const { link } = setup(); await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    assert.equal((await call(link, '/api/disconnect', { token, body: {} })).status, 200);
    assert.equal((await call(link, '/api/state', { token, body: {} })).status, 401);
    assert.equal(link.status().running, true);
  } finally { await finish(link); }
});

test('conversation changée sur le PC : le fil du téléphone la suit', async () => {
  const { link, host } = setup({ backfill: [{ role: 'user', text: 'Ancienne question' }] });
  host.chatId = 'c1'; await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    link.recordUser('Dans la première'); await sleep(20);
    host.chatId = 'c2';
    await sleep(40);
    const st = (await call(link, '/api/state', { token, body: {} })).json;
    assert.deepEqual(st.history.map(e => e.text), ['Ancienne question'], 'ancien fil remplacé par celui de la nouvelle conversation');
  } finally { await finish(link); }
});

test('démarrage impossible : erreur claire, aucun serveur laissé ouvert', async () => {
  const err = Object.assign(new Error('cloudflared est introuvable'), { code: 'ENOENT' });
  const { link } = setup({ tunnel: { async start() { throw err; } } });
  await assert.rejects(() => link.start(), e => e.code === 'ENOENT');
  assert.equal(link.status().running, false);
  assert.throws(() => link.pair(), /pas démarré/);
});

// ── tunnel cloudflared ──
function fakeChild() { const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.killed = false; c.kill = () => { c.killed = true; c.emit('exit', null); }; return c; }

test('cloudflared : adresse lue dans la sortie, « api.trycloudflare.com » ignorée, arrêt propre', async () => {
  const child = fakeChild(), calls = [];
  const tunnel = cloudflaredTunnel({ bin: 'cloudflared-test', spawnFn: (bin, args) => { calls.push([bin, args]); return child; }, timeoutMs: 2000 });
  let exited = null;
  const p = tunnel.start(4321, { onExit: code => { exited = code; } });
  child.stderr.write('2026 INF Requesting new quick Tunnel on https://api.trycloudflare.com ...\n');
  await sleep(10);
  child.stderr.write('2026 INF |  https://Quiet-River-1234.trycloudflare.com  |\n');
  const t = await p;
  assert.equal(t.url, 'https://quiet-river-1234.trycloudflare.com');
  assert.equal(calls[0][0], 'cloudflared-test'); assert.deepEqual(calls[0][1], ['tunnel', '--url', 'http://127.0.0.1:4321', '--no-autoupdate']);
  child.emit('exit', 1); assert.equal(exited, 1, 'sortie inattendue signalée');
  const c2 = fakeChild(), t2 = cloudflaredTunnel({ spawnFn: () => c2, timeoutMs: 2000 }), p2 = t2.start(1);
  c2.stdout.write('https://abc-def.trycloudflare.com\n');
  (await p2).stop(); assert.equal(c2.killed, true);
});

test('cloudflared : introuvable, arrêt avant l\'adresse, délai dépassé', async () => {
  const a = fakeChild(), pa = cloudflaredTunnel({ spawnFn: () => a, timeoutMs: 2000 }).start(1);
  a.emit('error', Object.assign(new Error('spawn cloudflared ENOENT'), { code: 'ENOENT' }));
  await assert.rejects(pa, e => e.code === 'ENOENT' && /introuvable/.test(e.message));
  const b = fakeChild(), pb = cloudflaredTunnel({ spawnFn: () => b, timeoutMs: 2000 }).start(1);
  b.stderr.write('ERR failed to request quick Tunnel: 429 Too Many Requests\n'); b.emit('exit', 1);
  await assert.rejects(pb, /code 1.*429 Too Many Requests/);
  const c = fakeChild(), pc = cloudflaredTunnel({ spawnFn: () => c, timeoutMs: 30 }).start(1);
  await assert.rejects(pc, /ne répond pas/); assert.equal(c.killed, true);
  const d = cloudflaredTunnel({ spawnFn: () => { throw Object.assign(new Error('spawn'), { code: 'EACCES' }); } }).start(1);
  await assert.rejects(d, e => e.code === 'EACCES');
});

// ── écoute du texte de l'assistant et QR code ──
test('ui.tapText : le téléphone reçoit le markdown brut, l\'affichage ne change pas', () => {
  const got = [], stop = ui.tapText((type, d) => got.push([type, d]));
  const md = new ui.MdStream({ collapse: false });
  md.push('Bonjour **toi**\n'); md.push('suite'); md.finish();
  assert.deepEqual(got, [['text', 'Bonjour **toi**\n'], ['text', 'suite'], ['textEnd', '']]);
  stop(); md.push('plus écouté\n'); md.finish();
  assert.equal(got.length, 3);
  assert.doesNotThrow(() => { const s = ui.tapText(() => { throw new Error('écouteur cassé'); }); new ui.MdStream().push('x\n'); s(); }, 'un écouteur qui plante ne casse pas l\'affichage');
});

test('ui.tapEvents : réflexion, outil, sortie, diff et fin de demande, sans sink et seulement si demandé', () => {
  const got = []; let wanted = false;
  const stop = ui.tapEvents((type, d) => got.push([type, d]), () => wanted);
  ui.toolHeader('edit_file', 'src/a.js'); ui.toolDone(true);
  assert.deepEqual(got, [], 'lien téléphone éteint : rien n\'est calculé ni envoyé');
  wanted = true;
  ui.toolHeader('edit_file', 'src/a.js'); ui.toolBody('ok\n'); ui.toolDone(false); ui.rememberThinking('hum'); ui.turnReport({ secs: 2, tokensOut: 30 });
  const diff = ui.diffView('a\nb\nc', 'a\nB\nc');
  assert.deepEqual(got.map(g => g[0]), ['tool', 'toolOutput', 'toolDone', 'thinking', 'done', 'diff']);
  assert.deepEqual(got[0][1], { name: 'edit_file', label: 'Update', detail: 'src/a.js' });
  assert.deepEqual(got[1][1], { text: 'ok', error: false }); assert.deepEqual(got[2][1], { ok: false });
  assert.deepEqual(got[4][1], { secs: 2, tokensOut: 30 });
  assert.deepEqual(diff, { removed: 1, added: 1 }, 'la valeur renvoyée à l\'appelant ne change pas');
  assert.equal(got[5][1].added, 1); assert.equal(got[5][1].removed, 1);
  assert.deepEqual(got[5][1].lines.map(l => l && [l.t, l.line]), [[' ', 'a'], ['-', 'b'], ['+', 'B'], [' ', 'c']]);
  stop();
});

test('travail de l\'agent : réflexion, outils, modification, durée et tokens vus par le téléphone', async () => {
  const { link, host, clock } = setup(); host.tokensNow = 0; host.tokens = () => host.tokensNow; await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    const state = async () => (await call(link, '/api/state', { token, body: {} })).json;
    link.onEvent('tool', { name: 'read_file', label: 'Read', detail: 'x' });
    assert.equal((await state()).history.some(e => e.type === 'tool'), false, 'PC au repos : aucun outil ne s\'invente');

    host.busy = true; link.tick(); link.recordUser('Corrige le bug');
    clock.t += 2000; link.onEvent('thinking', { delta: 'Je regarde ' }); link.onEvent('thinking', { delta: 'le fichier.' });
    clock.t += 3000;
    let st = await state();
    assert.equal(st.work.active, true); assert.equal(st.work.thinking, true); assert.equal(st.work.elapsedMs, 5000); assert.equal(st.work.thinkMs, 5000);
    assert.equal(st.history.some(e => e.type === 'reason'), false, 'la réflexion s\'affiche quand elle est terminée');

    link.onEvent('tool', { name: 'read_file', label: 'Read', detail: 'src/a.js' });
    clock.t += 1000; link.onEvent('toolDone', { ok: true });
    link.onEvent('tool', { name: 'edit_file', label: 'Update', detail: 'src/a.js' });
    st = await state();
    assert.deepEqual(st.history.filter(e => e.type === 'tool').map(e => [e.name, e.arg, e.tool, e.status]), [['Read', 'src/a.js', 'read_file', 'done'], ['Update', 'src/a.js', 'edit_file', 'running']]);
    assert.deepEqual(st.history.find(e => e.type === 'reason'), { type: 'reason', text: 'Je regarde le fichier.', ms: 3000 });
    assert.equal(st.work.thinking, false); assert.equal(st.work.thinkMs, 5000, 'durée de réflexion figée au premier outil');

    clock.t += 1000; link.onEvent('toolDone', { ok: true });
    link.onEvent('diff', { added: 1, removed: 1, lines: [{ t: '-', n: 3, line: 'a' }, null, { t: '+', n: 3, line: 'b' }, { t: '?', n: 'x', line: 'c' }] });
    link.onEvent('toolOutput', { text: 'ligne 1\nligne 2', error: false });
    host.tokensNow = 420; link.tick();
    st = await state();
    const edit = st.history.filter(e => e.type === 'tool')[1];
    assert.equal(edit.status, 'done'); assert.equal(edit.ms, 1000);
    assert.deepEqual(edit.diff, { added: 1, removed: 1, lines: [{ t: '-', n: 3, line: 'a' }, null, { t: '+', n: 3, line: 'b' }, { t: ' ', n: 0, line: 'c' }] });
    assert.deepEqual(edit.lines, ['ligne 1', 'ligne 2']);
    assert.equal(st.work.tokens, 420); assert.equal(st.work.exact, false);

    link.onEvent('done', { secs: 7, tools: 2, tokensIn: 100, tokensOut: 512 });
    host.tokensNow = 0; host.busy = false; clock.t += 1000; link.tick();
    st = await state();
    assert.deepEqual(st.work, { active: false, elapsedMs: 8000, thinking: false, thinkMs: 5000, tokens: 512, exact: true });
    clock.t += 60_000;
    assert.equal((await state()).work.elapsedMs, 8000, 'la durée ne grandit plus quand la demande est finie');
  } finally { await finish(link); }
});

test('QR : versions, repères, tables de correction, rendu terminal', () => {
  for (const ecc of ['L', 'M']) for (let v = 1; v <= MAX_VERSION; v++) assert.equal(layout(v, ecc).total, [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346][v], `${ecc}${v}`);
  assert.equal(qrMatrix('a'.repeat(17)).version, 1); assert.equal(qrMatrix('a'.repeat(18)).version, 2);
  assert.equal(qrMatrix('a'.repeat(106)).version, 5); assert.equal(qrMatrix('a'.repeat(107)).version, 6);
  assert.equal(qrMatrix('a'.repeat(271)).version, 10); assert.throws(() => qrMatrix('a'.repeat(272)), /trop long/);
  assert.throws(() => qrMatrix('a', 'H'), /niveau/);
  const link = ORIGIN + '/#ide-link=' + 'A'.repeat(43), q = qrMatrix(link), n = q.size;
  assert.equal(n, q.version * 4 + 17); assert.deepEqual(qrMatrix(link).modules, q.modules, 'déterministe');
  const finder = (x0, y0) => { for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) { assert.equal(q.modules[y0 + y][x0 + x], Math.max(Math.abs(x - 3), Math.abs(y - 3)) !== 2, `repère ${x0},${y0}`); } };
  finder(0, 0); finder(n - 7, 0); finder(0, n - 7);
  for (let i = 8; i < n - 8; i++) { assert.equal(q.modules[6][i], i % 2 === 0, 'synchro horizontale'); assert.equal(q.modules[i][6], i % 2 === 0, 'synchro verticale'); }
  assert.equal(q.modules[n - 8][8], true, 'module sombre fixe');
  const color = qrLines(link), plain = qrLines(link, { color: false });
  assert.equal(color.length, Math.ceil((n + 4) / 2)); assert.equal(plain.length, color.length);
  assert.ok(color.every(l => l.startsWith('\x1b[30;47m') && l.endsWith('\x1b[0m')), 'noir sur blanc quel que soit le thème du terminal');
  assert.ok(plain.every(l => !l.includes('\x1b') && [...l].length === n + 4));
});

test('commandes du téléphone : lancées par le PC, sortie dans la conversation, refus clairs, liste proposée à l\'app', async () => {
  const { link, host } = setup(); await link.start();
  const ran = [];
  host.commandInfo = () => [{ name: '/usage', usage: '/usage', desc: 'quota' }, { name: '/undo', usage: '/undo', desc: 'annuler' }, { name: '/quit', usage: '/quit', desc: 'quitter' }];
  host.command = async text => { ran.push(text); return text === '/boom' ? Promise.reject(new Error('échec simulé')) : 'Quota : 12 / 50\nRéinitialisé à 8 h'; };
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    const send = prompt => call(link, '/api/tasks', { token, body: { prompt, mode: 'agent', attachments: [] } });
    const state = async () => (await call(link, '/api/state', { token, body: {} })).json;
    assert.deepEqual((await state()).commands.map(c => [c.name, c.level]), [['/usage', 'free'], ['/undo', 'locked']]);
    // une commande permise
    assert.equal((await send('/usage')).status, 200);
    await until(() => ran.length === 1);
    await until(async () => (await state()).history.some(e => e.type === 'assistant'));
    let st = await state();
    assert.deepEqual(ran, ['/usage']); assert.deepEqual(host.submitted, [], 'une commande n\'est jamais envoyée au modèle');
    assert.equal(st.history[0].type, 'user'); assert.equal(st.history[0].text, '/usage');
    assert.match(st.history[1].text, /^\*\*\/usage\*\*\n\n```text\nQuota : 12 \/ 50\nRéinitialisé à 8 h\n```$/);
    assert.deepEqual(st.queue.tasks, [], 'file vidée');
    // refus immédiat, avec la raison, rien n'est lancé
    const refused = await send('/quit'); assert.equal(refused.status, 400); assert.match(refused.json?.error || refused.json?.message || refused.text || '', /pas disponible depuis le téléphone/);
    const locked = await send('/undo'); assert.equal(locked.status, 400);
    assert.equal((await send('!dir')).status, 400);
    assert.equal((await send('/usage', )).status, 200);   // une pièce jointe + commande est refusée
    await until(() => ran.length === 2);
    assert.equal((await call(link, '/api/tasks', { token, body: { prompt: '/usage', attachments: [{ name: 'a.txt', kind: 'file', data: 'eA==' }] } })).status, 400);
    // après /telephone autoriser : /undo passe
    host.allow = true;
    assert.deepEqual((await state()).commands.map(c => c.level), ['free', 'confirmed']);
    assert.equal((await send('/undo')).status, 200); await until(() => ran.length === 3);
    // une commande qui échoue : erreur montrée, la file continue
    host.allow = false;
    host.command = async text => { ran.push(text); throw new Error('échec simulé'); };
    assert.equal((await send('/usage')).status, 200);
    await until(async () => (await state()).history.some(e => e.type === 'error' && e.name === 'Commande en échec'));
    assert.deepEqual((await state()).queue.tasks, []);
    // pendant que le PC travaille, la commande attend son tour
    host.command = async text => { ran.push(text); return 'ok'; };
    host.busy = true; const before = ran.length;
    await send('/usage'); await sleep(60); assert.equal(ran.length, before, 'le PC est occupé : la commande attend');
    host.busy = false; await until(() => ran.length === before + 1);
  } finally { await finish(link); }
});

test('hôte sans commandes (ancien main.js) : « / » toujours refusé, pas de liste', async () => {
  const { link, host } = setup(); host.busy = true; await link.start();
  try {
    const { json: { token } } = await pairPhone(link, { remember: false });
    assert.equal((await call(link, '/api/tasks', { token, body: { prompt: '/usage' } })).status, 400);
    assert.deepEqual((await call(link, '/api/state', { token, body: {} })).json.commands, []);
  } finally { await finish(link); }
});