// Lien téléphone : l'app mobile France Student (« IDE Link ») se connecte à CE PC par un tunnel Cloudflare gratuit.
//  • serveur HTTP local (127.0.0.1) qui parle le protocole IDE Link de l'app : /api/pair, /api/state, /api/tasks…
//  • tunnel : `cloudflared tunnel --url …` (quick tunnel, sans compte ; l'adresse change à chaque lancement)
//  • reconnexion sans nouveau scan : l'adresse du tunnel est annoncée chiffrée (AES-256-GCM) sur ntfy.sh ; le téléphone
//    la retrouve, puis vérifie ce PC par une preuve mutuelle HMAC (/api/identity, /api/resume) avant d'obtenir un jeton.
// Le téléphone lit la conversation, envoie des messages et quelques commandes /… (liste et conditions dans src/phonecmd.js ;
// leur sortie revient dans la conversation). Pas de « ! », aucune validation depuis le téléphone sans « /telephone autoriser ».
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { checkCommand, listCommands } from './phonecmd.js';

export const RELAY = 'https://ntfy.sh';    // le client mobile n'accepte que ce service de découverte
const AAD = 'frst-ide-link-discovery-v1';
export const TICKET_MS = 10 * 60_000;      // QR et PIN : 10 minutes, usage unique
const PIN_TRIES = 5, ANNOUNCE_EVERY = 20 * 60_000, ANNOUNCE_TTL = 45 * 60_000, PROOF_MS = 20_000, SESSION_IDLE = 12 * 3_600_000;
const MAX_BODY = 4 * 1024 * 1024, MAX_QUEUE = 10, MAX_SESSIONS = 5, MAX_HISTORY = 100, MAX_ENTRY = 30_000, MAX_LIVE = 100_000, MAX_PROMPT = 20_000;
const ORIGINS = new Set(['capacitor://localhost', 'https://localhost', 'http://localhost']);   // origines de l'app mobile (aucun navigateur)

const b64 = n => crypto.randomBytes(n).toString('base64url');
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const hmac = (secret, purpose, proof) => crypto.createHmac('sha256', Buffer.from(secret, 'base64url')).update(purpose + ':' + JSON.stringify(proof)).digest('base64url');
const fail = (status, message) => Object.assign(new Error(message), { status });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const KEY = /^[A-Za-z0-9_-]{43}$/;
const MAX_FILES = 4, MAX_FILES_BYTES = 2 * 1024 * 1024;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const MIME_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp', 'text/plain': '.txt', 'text/markdown': '.md', 'text/csv': '.csv', 'application/json': '.json' };
/** dossier des pièces jointes reçues du téléphone : temporaire, effacé après chaque demande (et au démarrage s'il en reste de plus d'un jour) */
export const INBOX = path.join(os.tmpdir(), 'fs-cli-phone');
function purgeInbox(maxAgeMs = 24 * 3600_000) {
  try { for (const e of fs.readdirSync(INBOX, { withFileTypes: true })) { const p = path.join(INBOX, e.name); try { if (e.isDirectory() && new Date().getTime() - fs.statSync(p).mtimeMs > maxAgeMs) fs.rmSync(p, { recursive: true, force: true }); } catch {} } } catch {}
}
function dropFiles(task) { if (task?.dir) { try { fs.rmSync(task.dir, { recursive: true, force: true }); } catch {} task.dir = null; } }
/** nom sûr : pas de chemin, pas de caractère interdit sous Windows, extension cohérente avec le type annoncé */
function safeName(name, mime, i) {
  let base = path.basename(String(name || '').replace(/\\/g, '/')).normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').replace(/[ .]+$/, '').slice(-80) || 'fichier';
  if (!/\.[A-Za-z0-9]{1,6}$/.test(base) && MIME_EXT[mime.toLowerCase()]) base += MIME_EXT[mime.toLowerCase()];
  else if (/^image\//i.test(mime) && !IMAGE_EXT.test(base) && MIME_EXT[mime.toLowerCase()]) base += MIME_EXT[mime.toLowerCase()];
  return `${i + 1}-${base}`;
}
/** écrit les pièces jointes dans un dossier temporaire ; images et fichiers texte seulement (les autres ne seraient pas lus par le modèle) */
function saveAttachments(list) {
  if (list.length > MAX_FILES) throw fail(400, 'Maximum 4 pièces jointes.');
  fs.mkdirSync(INBOX, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(INBOX, 'p-')), paths = [], names = [];
  try {
    let total = 0;
    for (const [i, a] of list.entries()) {
      const data = typeof a?.data === 'string' ? a.data : '', comma = data.indexOf(',');
      const head = /^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+);base64$/.exec(comma > 0 ? data.slice(0, comma) : '');
      const b64data = comma > 0 ? data.slice(comma + 1) : '';
      if (!head || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64data)) throw fail(400, 'Pièce jointe invalide.');
      const buf = Buffer.from(b64data, 'base64'); total += buf.length;
      if (total > MAX_FILES_BYTES) throw fail(413, 'Pièces jointes trop volumineuses (2 Mio au total).');
      const name = safeName(a.name, head[1], i);
      if (!IMAGE_EXT.test(name) && buf.subarray(0, 4096).includes(0)) throw fail(400, `« ${String(a.name || name).slice(0, 60)} » n’est ni une image ni un fichier texte : il ne peut pas être lu depuis le téléphone.`);
      const fp = path.join(dir, name); fs.writeFileSync(fp, buf, { flag: 'wx', mode: 0o600 });
      paths.push(fp); names.push(name.replace(/^\d+-/, ''));
    }
  } catch (e) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} throw e; }
  return { dir, paths, names };
}

// ── identité durable du PC (reconnexion automatique) : ~/.fs-cli/phonelink.json, droits 0600 ──
function loadIdentity(file) {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (o?.v === 1 && [o.id, o.discoveryKey, o.credential].every(k => KEY.test(k || ''))) return { id: o.id, discoveryKey: o.discoveryKey, credential: o.credential, seq: Number.isSafeInteger(o.seq) ? o.seq : 0 };
  } catch {}
  return null;
}
function saveIdentity(file, id) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, ...id }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ── tunnel Cloudflare ──
const children = new Set();
function track(child) {
  children.add(child); child.once('exit', () => children.delete(child));
  if (!track.hooked) { track.hooked = true; process.on('exit', () => { for (const c of children) try { c.kill(); } catch {} }); }   // le tunnel ne survit jamais à fs-cli
}
/** lance cloudflared ; start(port, { onExit }) → Promise<{ url, stop }> (adresse https://….trycloudflare.com lue dans sa sortie) */
export function cloudflaredTunnel({ bin = process.env.FS_CLI_CLOUDFLARED || 'cloudflared', spawnFn = spawn, timeoutMs = 45_000 } = {}) {
  return {
    bin,
    start(port, { onExit } = {}) {
      return new Promise((resolve, reject) => {
 let child, settled = false, log = '';
        try { child = spawnFn(bin, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { return reject(e); }
 track(child);
        const kill = () => { try { child.kill(); } catch {} };
        const timer = setTimeout(() => fin(new Error(`Le tunnel Cloudflare ne répond pas (${Math.round(timeoutMs / 1000)} s). Vérifie ta connexion Internet.`)), timeoutMs);
        const fin = (err, value) => { if (settled) return; settled = true; clearTimeout(timer); if (err) { kill(); reject(err); } else resolve(value); };
        const onData = d => {
   if (settled) return;
          log = (log + d.toString()).slice(-6000);
   const m = log.match(/https:\/\/(?!api\.)[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i);   // « api.trycloudflare.com » apparaît dans les erreurs
   if (m) fin(null, { url: m[0].toLowerCase(), stop: kill });
 };
        child.stdout?.on('data', onData); child.stderr?.on('data', onData);
        child.on('error', e => fin(e.code === 'ENOENT' ? Object.assign(new Error('cloudflared est introuvable'), { code: 'ENOENT' }) : e));
 child.on('exit', code => {
   if (!settled) { const tail = log.split('\n').map(l => l.trim()).filter(Boolean).slice(-2).join(' · '); fin(new Error(`cloudflared s'est arrêté (code ${code})${tail ? ' : ' + tail.slice(0, 300) : ''}`)); }
   else onExit?.(code);
        });
      });
    },
  };
}

async function defaultReachable(origin, fetchFn) {     // le DNS du tunnel met parfois quelques secondes à répondre
  for (let i = 0; i < 20; i++) {
    try { const r = await fetchFn(origin + '/api/ping', { signal: AbortSignal.timeout(4000) }); if (r.ok) return true; } catch {}
    await sleep(1500);
  }
  return false;
}

/**
 * host : { isBusy(), info() → { project, chatId, title }, submit(text), interrupt(), turnEnded(), backfill() → [{ role, text }] }
 * tunnel : { start(port, { onExit }) → { url, stop() } } · fetchFn : fetch (annonces ntfy) · now : horloge (tests)
 */
export function createPhoneLink({ dir, host = {}, tunnel = cloudflaredTunnel(), fetchFn = globalThis.fetch, now = () => new Date().getTime(), hostname = os.hostname(),
  waitReachable = defaultReachable, intervalMs = 1000 } = {}) {
  const file = path.join(dir, 'phonelink.json');
  let server = null, port = 0, tun = null, origin = '', tunnelHost = '', running = false, starting = null, stopping = false, reachable = false;
  let announced = false, lastError = '', restarts = 0, tunnelUpAt = 0, restartTimer = null, tickTimer = null, announceTimer = null, retryTimer = null;
  let identity = loadIdentity(file), pairing = null;
  purgeInbox();
  const sessions = new Map(), challenges = new Map(), failures = [];
  let rev = 1, live = '', lastBusy = false, lastChat = null, paused = false, inflight = null, ownEcho = '', seeding = false, commandBusy = false;
  const history = [], queue = [], waits = [];

  // ── travail de l'agent montré au téléphone : réflexion, outils, modifications, durée et tokens (événements de src/ui.js) ──
  // Entrées ajoutées à l'historique (l'app ignore les champs qu'elle ne connaît pas) :
  //   { type: 'reason', text, ms }       réflexion
  //   { type: 'tool', name, arg, tool, status: 'running'|'done'|'error', ms, lines?, diff? }   action (diff : { added, removed, lines: [{ t, n, line } | null] })
  // et, dans l'état : work = { active, elapsedMs, thinking, thinkMs, tokens, exact } (tokens estimés pendant le travail, exacts à la fin).
  const MAX_THINK = 20_000, MAX_TOOL_LINES = 80;
  const freshTurn = t0 => ({ t0, end: 0, thinkMs: 0, thinkDone: false, tokens: 0, exact: false });
  let turn = freshTurn(0), thinkBuf = '', thinkStart = 0, lastTool = null, lastToolAt = 0;
  function thinkEnds() { if (turn.t0 && !turn.thinkDone) { turn.thinkDone = true; turn.thinkMs = Math.max(0, now() - turn.t0); } }
  function flushThink() {
    const text = thinkBuf.trim(), ms = thinkStart ? Math.max(0, now() - thinkStart) : 0;
    thinkBuf = ''; thinkStart = 0;
    if (text) push({ type: 'reason', text, ms });
  }
  function beginTurn() { turn = freshTurn(now()); thinkBuf = ''; thinkStart = 0; lastTool = null; }
  function onEvent(type, d = {}) {
    if (!running) return;
    if (!turn.t0 || turn.end) {       // la demande commence : le suivi (1 s) ne l'a pas encore vue, ses premiers événements ne sont pas perdus
      if (!host.isBusy?.()) return;
      beginTurn(); lastBusy = true;
    }
    switch (type) {
      case 'thinking': if (!thinkStart) thinkStart = now(); thinkBuf = (thinkBuf + String(d.delta || '')).slice(-MAX_THINK); break;
      case 'tool':
        flushThink(); thinkEnds(); lastToolAt = now();
        push({ type: 'tool', name: String(d.label || d.name || 'Outil').slice(0, 80), arg: String(d.detail || '').slice(0, 300), tool: String(d.name || '').slice(0, 60), status: 'running' });
 lastTool = history[history.length - 1]; break;
      case 'toolOutput':
        if (lastTool) { lastTool.lines = [...(lastTool.lines || []), ...String(d.text || '').split('\n')].slice(0, MAX_TOOL_LINES); rev++; }
 break;
      case 'diff':
        if (lastTool) {
   lastTool.diff = { added: Number(d.added) || 0, removed: Number(d.removed) || 0, lines: (Array.isArray(d.lines) ? d.lines : []).slice(0, 200).map(l => (l ? { t: l.t === '+' || l.t === '-' ? l.t : ' ', n: Number(l.n) || 0, line: String(l.line ?? '').slice(0, 400) } : null)) };
   rev++;
        }
 break;
      case 'toolDone': if (lastTool) { lastTool.status = d.ok ? 'done' : 'error'; lastTool.ms = Math.max(0, now() - lastToolAt); rev++; } break;
      case 'done': {
        flushThink(); thinkEnds();
        const out = Number(d.tokensOut) || 0;
 if (out > 0) { turn.tokens = out; turn.exact = true; }
        rev++; break;
      }
    }
  }
  const workState = () => {
    const live = !!turn.t0 && !turn.end;
    return {
      active: !!host.isBusy?.(), elapsedMs: turn.t0 ? Math.max(0, (turn.end || now()) - turn.t0) : 0,
      thinking: live && !turn.thinkDone, thinkMs: turn.thinkDone ? turn.thinkMs : live ? Math.max(0, now() - turn.t0) : 0,
      tokens: turn.tokens, exact: turn.exact,
    };
  };

  const limited = () => { const t = now(); while (failures.length && failures[0] < t - 60_000) failures.shift(); return failures.length >= 10; };
  const guard = () => { if (limited()) throw fail(429, 'Trop de tentatives. Patiente une minute.'); };
  const miss = () => { failures.push(now()); };

  // ── historique et état montrés au téléphone ──
  function push(entry) {
    history.push({ ...entry, text: String(entry.text ?? '').slice(0, MAX_ENTRY) });
    while (history.length > MAX_HISTORY) history.shift();
    rev++;
  }
  function flushLive() { const t = live.trim(); live = ''; if (t) push({ type: 'assistant', text: t }); else rev++; }
  async function seed() {           // conversation déjà commencée sur le PC : le téléphone voit ses derniers messages
    if (history.length || seeding || !running) return;
    seeding = true;
    try {
      const msgs = await host.backfill?.();
      if (!history.length && Array.isArray(msgs)) for (const m of msgs.slice(-40)) if (m?.text) history.push({ type: m.role === 'user' ? 'user' : 'assistant', text: String(m.text).slice(0, MAX_ENTRY) });
      rev++;
    } catch {} finally { seeding = false; }
  }
  const statePayload = () => {
    const info = host.info?.() || {};
    const entries = [...history, ...waits.map(w => ({ type: 'warn', name: 'Validation requise sur le PC', text: 'Le PC attend ta réponse : ' + w.text }))];
    return {
      revision: String(rev),
      session: { project: String(info.project || info.title || 'Ordinateur connecté').slice(0, 120) },
      history: entries, live, pending: waits.map(w => w.remote ? { id: w.id, kind: 'confirm', question: 'Autoriser sur le PC ?', prefix: w.text } : { id: w.id, kind: 'info', question: 'Validation requise sur le PC', prefix: w.text }), toolGroups: [], work: workState(),
      commands: typeof host.command === 'function' ? listCommands(host.commandInfo?.(), { approvals: host.approvals?.() === true }) : [],
      queue: { enabled: !paused, busy: !!host.isBusy?.(), canSteer: false, tasks: queue.map(t => ({ id: t.id, status: t.status, prompt: t.prompt.slice(0, 200) })) },
    };
  };

  /** texte brut de l'assistant (écoute de ui.MdStream) : 'text' = morceau reçu, 'textEnd' = fin du passage */
  function onText(type, delta) {
    if (!running) return;
    if (type === 'text') { flushThink(); thinkEnds(); live = (live + String(delta || '')).slice(-MAX_LIVE); rev++; }
    else if (type === 'textEnd') flushLive();
  }
  function recordUser(text) {// message tapé sur le PC (ou envoyé d'ici : déjà noté)
    const t = String(text || '').trim();
    if (!running || !t || t.startsWith('/')) return;
    if (ownEcho && ownEcho === t) { ownEcho = ''; return; }
    push({ type: 'user', text: t });
  }
  /** le PC attend une validation : le téléphone la voit. Il peut y répondre seulement si l'utilisateur l'a autorisé sur le PC
   *  (host.approvals) ET que l'appelant fournit remote = { answer(index) → bool, refuseIndex } ; sinon c'est une simple information. */
  function awaiting(text, remote = null) {
    if (!running) return () => {};
    const item = { id: b64(9), text: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300), remote: remote && typeof remote.answer === 'function' && host.approvals?.() === true ? remote : null };
    waits.push(item); rev++;
    let done = false;
    return () => { if (done) return; done = true; const i = waits.indexOf(item); if (i >= 0) waits.splice(i, 1); rev++; };
  }

  /** commande /… venue du téléphone : revérifiée ici (les autorisations ont pu changer depuis l'envoi), lancée par le PC, sortie remise dans la conversation */
  async function runCommand(task) {
    commandBusy = true; task.status = 'running'; rev++;
    push({ type: 'user', text: task.prompt });
    try {
      const verdict = checkCommand(task.prompt, { approvals: host.approvals?.() === true });
      if (!verdict.ok) { push({ type: 'error', name: 'Commande refusée', text: verdict.reason }); return; }
      const r = await host.command(task.prompt);
      const text = String(typeof r === 'string' ? r : r?.text ?? '').replace(/```/g, 'ˋˋˋ').trim().slice(0, MAX_ENTRY - 200);
      push({ type: 'assistant', text: `**${verdict.command.name === '?' ? 'help' : '/' + verdict.command.name}**\n\n\`\`\`text\n${text || '(rien à afficher)'}\n\`\`\`` });
    } catch (e) {
      push({ type: 'error', name: 'Commande en échec', text: String(e?.message || e) });
    } finally {
      const i = queue.indexOf(task); if (i >= 0) queue.splice(i, 1);
      commandBusy = false; rev++;
    }
  }

  function tick() {
    if (!running) return;
    const busy = !!host.isBusy?.();
    if (busy !== lastBusy) {
      lastBusy = busy;
      if (busy) beginTurn();
      else { flushLive(); flushThink(); if (turn.t0 && !turn.end) turn.end = now(); }
      rev++;
    }
    if (busy && !turn.exact && host.tokens) { const n = Number(host.tokens()) || 0; if (n !== turn.tokens) { turn.tokens = n; rev++; } }   // tokens en direct (estimés), au rythme du suivi
    const cid = host.info?.().chatId || null;
    if (cid !== lastChat) {         // autre conversation ouverte sur le PC : le fil du téléphone la suit
      const had = lastChat; lastChat = cid;
      if (had && !busy) { history.length = 0; live = ''; rev++; if (cid) seed(); }
    }
    if (inflight) {
      if (busy) inflight.saw = true;
      else if (inflight.saw || now() - inflight.at > 5000) {
 const done = inflight.task; inflight = null; dropFiles(done);
 const i = queue.indexOf(done); if (i >= 0) queue.splice(i, 1);
        try { host.turnEnded?.(); } catch {}
 rev++;
      }
      return;
    }
    if (busy || paused || commandBusy) return;
    const next = queue.find(t => t.status === 'pending');
    if (!next) return;
    if (next.prompt.startsWith('/') && typeof host.command === 'function') { runCommand(next); return; }
    next.status = 'running'; inflight = { task: next, saw: false, at: now() };
    // pièces jointes : transmises à part (chemins de fichiers temporaires) ; le texte reste celui de l'utilisateur
    const text = next.prompt;
    ownEcho = text; push({ type: 'user', text: next.names?.length ? `${next.prompt}\n📎 ${next.names.join(', ')}` : next.prompt });
    try { host.submit?.(text, next.paths || []); }
    catch (e) {
      const i = queue.indexOf(next); if (i >= 0) queue.splice(i, 1); dropFiles(next);
      inflight = null; push({ type: 'error', name: 'Envoi impossible', text: String(e?.message || e) });
    } finally { ownEcho = ''; }
  }

  // ── annonces chiffrées pour la reconnexion automatique ──
  async function announce({ online = true, revoked = false, target = identity } = {}) {
    if (!target) return false;
    target.seq = Math.max(target.seq + 1, now());
    if (target === identity) saveIdentity(file, identity);
    const record = { v: 1, id: target.id, seq: target.seq, origin: origin || '', online: !!online && !!origin, revoked: !!revoked, expiresAt: now() + ANNOUNCE_TTL };
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(target.discoveryKey, 'base64url'), iv);
    cipher.setAAD(Buffer.from(AAD));
    const data = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final(), cipher.getAuthTag()]);
    const body = JSON.stringify({ v: 1, iv: iv.toString('base64url'), data: data.toString('base64url') });
    try {
      const r = await fetchFn(`${RELAY}/frst-ide-${target.id}`, { method: 'POST', body, headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(8000) });
      if (target === identity) announced = !!r.ok;
      if (!r.ok) lastError = `annonce de reconnexion refusée (HTTP ${r.status})`;
      return !!r.ok;
    } catch (e) {
      if (target === identity) announced = false;
      lastError = 'annonce de reconnexion impossible : ' + (e?.message || e);
      return false;
    }
  }
  function announceSoon() {         // publie maintenant ; une seconde tentative si le service ne répond pas
    clearTimeout(retryTimer);
    announce().then(ok => { if (!ok && running && origin) { retryTimer = setTimeout(() => announce().catch(() => {}), 30_000); retryTimer.unref?.(); } }).catch(() => {});
  }

  // ── sessions du téléphone ──
  function newSession() {
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    const token = b64(32);
    sessions.set(sha(token).toString('hex'), { last: now() });
    return token;
  }
  function auth(req) {
    const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const key = sha(m[1]).toString('hex'), s = sessions.get(key);
    if (!s) return null;
    if (now() - s.last > SESSION_IDLE) { sessions.delete(key); return null; }
    s.last = now();
    return key;
  }

  // ── serveur HTTP ──
  const hostAllowed = h => { const v = String(h || '').toLowerCase(); return (!!tunnelHost && v === tunnelHost) || v === `127.0.0.1:${port}` || v === `localhost:${port}`; };   // refuse un nom inconnu (DNS rebinding)
  function send(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(text);
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(fail(413, 'Corps trop volumineux.')); req.destroy(); return; } chunks.push(c); });
      req.on('end', () => {
        if (!size) return resolve({});
        try { const o = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('x'); resolve(o); }
 catch { reject(fail(400, 'Requête invalide.')); }
      });
      req.on('error', reject);
    });
  }

  function pairRoute(b) {
    guard();
    if (!pairing || now() > pairing.expiresAt) { miss(); throw fail(401, 'Association expirée. Relance /telephone sur le PC.'); }
    let ok = false;
    if (typeof b.ticket === 'string') ok = same(b.ticket, pairing.ticket);
    else if (typeof b.pin === 'string') {
      if (++pairing.tries > PIN_TRIES) { pairing = null; miss(); throw fail(429, 'Trop d’essais de PIN. Relance /telephone sur le PC.'); }
      ok = /^[0-9]{6}$/.test(b.pin) && same(b.pin, pairing.pin);
    }
    if (!ok) { miss(); throw fail(401, 'Code d’association invalide.'); }
    pairing = null;          // usage unique
    const result = { token: newSession() };
    if (b.remember === true) {
      if (!identity) { identity = { id: b64(32), discoveryKey: b64(32), credential: b64(32), seq: 0 }; saveIdentity(file, identity); }
      result.remembered = { v: 1, relay: RELAY, id: identity.id, discoveryKey: identity.discoveryKey, credential: identity.credential, name: String(hostname || 'Ordinateur').slice(0, 80) };
      announceSoon();
    }
    seed(); rev++;
    return result;
  }
  function identityRoute(url) {
    guard();
    const nonce = url.searchParams.get('nonce') || '';
    if (!identity || !origin || !KEY.test(nonce)) throw fail(404, 'Introuvable.');
    for (const [k, v] of challenges) if (v.expiresAt < now()) challenges.delete(k);
    if (challenges.size >= 20) throw fail(429, 'Trop de demandes. Patiente un instant.');
    const challenge = b64(32);
    const proof = { v: 1, id: identity.id, origin, nonce, challenge, expiresAt: now() + PROOF_MS };   // même ordre de clés que le client
    challenges.set(challenge, { proof, expiresAt: proof.expiresAt + 5000 });
    return { proof, mac: hmac(identity.credential, 'server', proof) };
  }
  function resumeRoute(b) {
    guard();
    if (!identity) throw fail(404, 'Introuvable.');
    const entry = challenges.get(String(b.challenge || ''));
    challenges.delete(String(b.challenge || ''));        // un défi ne sert qu'une fois, même raté
    if (!entry || now() > entry.expiresAt) { miss(); throw fail(401, 'Défi expiré. Réessaie.'); }
    let ok = false;
    try { ok = typeof b.mac === 'string' && same(b.mac, hmac(identity.credential, 'client', entry.proof)); } catch {}
    if (!ok) { miss(); throw fail(401, 'Preuve invalide.'); }
    return { token: newSession() };
  }
  function tasksRoute(b) {
    let prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
    if (!prompt && !(Array.isArray(b.attachments) && b.attachments.length)) throw fail(400, 'Message vide.');
    if (!prompt) prompt = 'Regarde le ou les fichiers joints.';
    if (prompt.length > MAX_PROMPT) throw fail(413, 'Message trop long.');
    if (prompt.startsWith('!')) throw fail(400, 'Les commandes « ! » ne sont pas disponibles depuis le téléphone : écris un message normal.');
    if (prompt.startsWith('/')) {      // commande du CLI : permise seulement si elle est dans la liste (src/phonecmd.js) ; sinon refus tout de suite, avec la raison
      if (typeof host.command !== 'function') throw fail(400, 'Les commandes (/…) ne sont pas disponibles avec cette version de FS-CLI : écris un message normal.');
      if (b.attachments?.length) throw fail(400, 'Une commande ne prend pas de pièce jointe.');
      const verdict = checkCommand(prompt, { approvals: host.approvals?.() === true });
      if (!verdict.ok) throw fail(400, verdict.reason);
    }
    if (queue.length >= MAX_QUEUE) throw fail(409, 'File d’attente pleine : attends la fin des demandes en cours.');
    const task = { id: b64(9), prompt, status: 'pending' };
    if (b.attachments !== undefined && !Array.isArray(b.attachments)) throw fail(400, 'Pièces jointes invalides.');
    if (b.attachments?.length) Object.assign(task, saveAttachments(b.attachments));
    queue.push(task); rev++;
    setImmediate(tick);
    return { ok: true };
  }
  /** réponse du téléphone à une validation affichée sur le PC : « o » = autoriser cette fois, « n » = refuser (jamais « toujours ») */
  function promptRoute(b) {
    const w = waits.find(x => x.id === String(b.id || ''));
    if (!w) throw fail(404, 'Cette validation n’est plus en attente.');
    if (!w.remote) throw fail(400, 'Cette validation se fait sur l’ordinateur (/telephone autoriser pour valider depuis le téléphone).');
    if (b.answer !== 'o' && b.answer !== 'n') throw fail(400, 'Réponse invalide.');
    if (w.remote.answer(b.answer === 'o' ? 0 : w.remote.refuseIndex) === false) throw fail(409, 'La question n’est pas encore affichée sur le PC. Réessaie.');
    const i = waits.indexOf(w); if (i >= 0) waits.splice(i, 1);
    rev++;
    return { ok: true };
  }
  function queueRoute(b) {
    switch (b.action) {
      case 'pause': paused = true; rev++; break;
      case 'start': paused = false; rev++; setImmediate(tick); break;
      case 'remove': { const i = queue.findIndex(t => t.id === b.id && t.status === 'pending'); if (i < 0) throw fail(404, 'Demande introuvable.'); dropFiles(queue[i]); queue.splice(i, 1); rev++; break; }
      case 'interrupt': host.interrupt?.(); break;        // arrêter est toujours permis
      default: throw fail(400, 'Cette action n’est pas disponible depuis le téléphone.');
    }
    return { ok: true };
  }

  /** Réglages Modèle / Réflexion demandés par l'app (écran France IDE) : le PC reste la source de vérité. */
  async function ideRoute(b) {
    const ide = host.ide;
    if (!ide) throw fail(501, 'Les réglages du modèle ne sont pas disponibles.');
    const busy = !!host.isBusy?.();
    switch (b.action) {
      case 'catalog': return { ...(await ide.catalog()), busy };
      case 'model': {
        const id = Number(b.id);
        if (!Number.isInteger(id)) throw fail(400, 'Modèle invalide.');
        if (busy) throw fail(409, 'Attends la fin de la réponse en cours.');
        if (!ide.setModel(id)) throw fail(404, 'Modèle introuvable.');
        rev++; return {};
      }
      case 'reasoning': {
        if (busy) throw fail(409, 'Attends la fin de la réponse en cours.');
        const level = String(b.level || '');
        if (!(await ide.setReasoning(level))) throw fail(400, 'Réflexion indisponible pour ce modèle.');
        return {};
      }
      default: throw fail(400, 'Cette action n’est pas disponible depuis le téléphone.');
    }
  }

  async function handle(req, res) {
    try {
      if (!hostAllowed(req.headers.host)) throw fail(421, 'Adresse non autorisée.');
      if (req.headers.origin && !ORIGINS.has(req.headers.origin)) throw fail(403, 'Origine non autorisée.');
      const url = new URL(req.url, 'http://local');
      if (req.method === 'GET' && url.pathname === '/api/ping') return send(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/api/identity') return send(res, 200, identityRoute(url));
      if (req.method !== 'POST' || !url.pathname.startsWith('/api/')) throw fail(404, 'Introuvable.');
      const body = await readBody(req);
      if (url.pathname === '/api/pair') return send(res, 200, pairRoute(body));
      if (url.pathname === '/api/resume') return send(res, 200, resumeRoute(body));
      guard();
      const key = auth(req);
      if (!key) { miss(); throw fail(401, 'Session expirée. Reconnecte le téléphone.'); }
      switch (url.pathname) {
        case '/api/state': { const since = url.searchParams.get('since'); return send(res, 200, since && since === String(rev) ? { unchanged: true, revision: String(rev) } : statePayload()); }
        case '/api/tasks': return send(res, 200, tasksRoute(body));
        case '/api/queue': return send(res, 200, queueRoute(body));
 case '/api/disconnect': sessions.delete(key); return send(res, 200, { ok: true });
        case '/api/ide': return send(res, 200, { ok: true, data: await ideRoute(body) });
        case '/api/prompt': return send(res, 200, promptRoute(body));
        default: throw fail(501, 'Cette action n’est pas disponible depuis le téléphone pour le moment.');
      }
    } catch (e) {
      try { send(res, Number.isInteger(e?.status) ? e.status : 500, { error: Number.isInteger(e?.status) ? e.message : 'Erreur interne.' }); } catch {}
    }
  }

  // ── cycle de vie ──
  function listen() {
    return new Promise((resolve, reject) => {
      server = http.createServer((req, res) => { handle(req, res); });
      server.requestTimeout = 30_000; server.headersTimeout = 15_000; server.keepAliveTimeout = 5_000;
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { port = server.address().port; server.off('error', reject); resolve(); });
    });
  }
  async function closeServer() {
    const s = server; server = null;
    if (!s) return;
    s.closeAllConnections?.();
    await new Promise(r => s.close(() => r()));
  }
  async function openTunnel() {
    const t = await tunnel.start(port, { onExit: code => tunnelExited(code) });
    tun = t; origin = new URL(t.url).origin; tunnelHost = new URL(origin).host; tunnelUpAt = now(); lastError = '';
    reachable = await waitReachable(origin, fetchFn);
    if (identity) announceSoon();
    rev++;
  }
  function tunnelExited(code) {
    if (!running || stopping) return;
    if (now() - tunnelUpAt > 120_000) restarts = 0;
    tun = null; const was = origin; origin = ''; tunnelHost = ''; reachable = false; rev++;
    if (was && identity) announce({ online: false }).catch(() => {});
    if (++restarts > 5) { lastError = 'Le tunnel s’est arrêté plusieurs fois : relance /telephone.'; return; }
    lastError = `tunnel interrompu (code ${code}) : nouvelle tentative…`;
    restartTimer = setTimeout(() => { openTunnel().catch(e => { lastError = String(e?.message || e); tunnelExited(1); }); }, 3000 * restarts);
    restartTimer.unref?.();
  }

  async function start() {
    if (running) return status();
    if (starting) return starting;
    starting = (async () => {
      await listen();
      try { running = true; await openTunnel(); }
      catch (e) { running = false; await closeServer(); throw e; }
      lastBusy = !!host.isBusy?.(); lastChat = host.info?.().chatId || null;
      if (lastBusy) beginTurn();
      tickTimer = setInterval(tick, intervalMs); tickTimer.unref?.();
      announceTimer = setInterval(() => { if (origin && identity) announce().catch(() => {}); }, ANNOUNCE_EVERY); announceTimer.unref?.();
      seed();
      return status();
    })().finally(() => { starting = null; });
    return starting;
  }
  async function stop() {
    if (!running && !server) return false;
    stopping = true; running = false;
    clearInterval(tickTimer); clearInterval(announceTimer); clearTimeout(restartTimer); clearTimeout(retryTimer);
    if (identity) await Promise.race([announce({ online: false }), sleep(3000)]).catch(() => {});
    try { tun?.stop?.(); } catch {}
    tun = null; origin = ''; tunnelHost = ''; reachable = false;
    sessions.clear(); challenges.clear(); pairing = null; for (const t of queue) dropFiles(t); queue.length = 0; waits.length = 0; inflight = null; live = ''; paused = false;
    await closeServer();
    stopping = false; rev++;
    return true;
  }
  async function forget() {         // oublie tous les téléphones : l'annonce « révoqué » est publiée, le fichier supprimé
    const old = identity; identity = null; announced = false;
    try { fs.rmSync(file, { force: true }); } catch {}
    sessions.clear(); challenges.clear(); rev++;
    if (old) await Promise.race([announce({ online: false, revoked: true, target: old }), sleep(3000)]).catch(() => {});
    return !!old;
  }
  function pair() {
    if (!running || !origin) throw new Error('Le lien téléphone n’est pas démarré.');
    pairing = { ticket: b64(32), pin: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt: now() + TICKET_MS, tries: 0 };
    return { origin, url: `${origin}/#ide-link=${pairing.ticket}`, pin: pairing.pin, expiresAt: pairing.expiresAt };
  }
  function status() {
    return { running, origin, reachable, announced, remembered: !!identity, sessions: sessions.size, queue: queue.length, paused, lastError,
      pairing: pairing && now() < pairing.expiresAt ? { expiresAt: pairing.expiresAt } : null };
  }

  /** information affichée au téléphone dans le fil (ex. : « ton message sera joint au prochain message sur le PC ») */
  function notice(name, text) { if (running) push({ type: 'warn', name: String(name || ''), text: String(text || '') }); }

  return { start, stop, forget, pair, status, onText, onEvent, recordUser, awaiting, notice, tick, get running() { return running; }, get port() { return port; } };
}
