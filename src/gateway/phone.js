// Lien téléphone de la passerelle : « /fs-telephone » dans l'app Claude (Desktop) et dans Claude Code.
// Même serveur local, même tunnel et mêmes écrans France IDE que « /telephone » de FS-CLI (src/phonelink.js).
// Différence de fond : ici la conversation est pilotée par Claude, pas par FS-CLI. La passerelle ne fait que répondre aux
// requêtes de Claude : elle ne peut pas lui « envoyer » un message. Donc :
//   • le téléphone LIT la discussion en direct (texte de la réponse, messages tapés dans Claude, historique du chat France Student) ;
//   • ce que le téléphone ÉCRIT est gardé, puis JOINT au prochain message tapé dans Claude (sous forme d'une note) ;
//   • aucune validation d'action depuis le téléphone (elles se donnent dans Claude).
import { createPhoneLink } from '../phonelink.js';
import { qrLines } from '../qr.js';
import { phoneResumeText } from './fschats.js';

const MAX_INBOX = 10;
const MAX_TEXT = 4000;
const IS_WIN = process.platform === 'win32';

/** messages d'un chat France Student (réponse de fetchChat) sans les ajouts internes de FS-CLI (même nettoyage que main.js) */
export function chatTranscript(chat) {
  const clean = (role, t) => {
    let s = String(t || '');
    if (role === 'user') {
      s = s.replace(/^\[[0-9a-f]{4}(?:·[^\]]*)?\]\s*/i, '');
      for (let k = 0; k < 4 && /^\[(?:L'utilisateur|Dossier courant|Info de FS-CLI|Info :|Résultats|Contenu de la page|Contexte VS Code|Ton document|Le document|Une image générée|Image générée|Avant l'interruption)[\s\S]*?\]\s*\n/.test(s); k++) s = s.replace(/^\[[\s\S]*?\]\s*\n/, '');
      const cut = s.search(/\n\n\[(?:Info de FS-CLI|Info :|Guide «|Format de réponse|Instructions du projet|Sois concis|Outils MCP|Préprompt|Mémoire|Faits|Contexte)/);
      if (cut > 0) s = s.slice(0, cut);
    }
    return s.trim();
  };
  return (chat?.chatMessages || [])
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .map(m => ({ role: m.role, text: clean(m.role, m.content).slice(0, 20000) }))
    .filter(m => m.text);
}

/** note jointe au prochain message de l'utilisateur : une seule ligne, sans « ] » (sinon l'historique la couperait mal) */
export function phoneNote(text) {
  const t = String(text || '').replace(/\s+/g, ' ').replace(/\]/g, ')').trim().slice(0, MAX_TEXT);
  return `[Info de FS-CLI : l'utilisateur t'a aussi écrit depuis son téléphone : « ${t} ». Considère-le comme faisant partie de sa demande.]`;
}

/**
 * dir : dossier du fichier d'identité du téléphone · fetchChat(id) : chat France Student · linkOptions : tunnel, fetchFn… (tests)
 * → { command(arg, info), tap(reply), user(text, conv), track(conv), pending(), delivered(), stop(), link }
 */
export function createGatewayPhone({ dir, fetchChat = null, linkOptions = {} } = {}) {
  const replies = new Set();    // réponses de Claude en cours : le téléphone voit « en cours »
  const inbox = [];      // messages écrits sur le téléphone, pas encore joints à un message de Claude
  let taking = 0, conv = null, project = '';

  const isBusy = () => { for (const r of replies) if (r.done) replies.delete(r); return replies.size > 0; };
  const link = createPhoneLink({
    dir,
    ...linkOptions,
    host: {
      isBusy,
      approvals: () => false,
      info: () => ({ project, chatId: conv?.chatId || null, title: conv?.title || '' }),
      backfill: async () => (conv?.chatId && fetchChat ? chatTranscript(await fetchChat(conv.chatId)) : []),
      interrupt: () => {},
      turnEnded: () => {},
      submit: (text, files = []) => {
 if (inbox.length >= MAX_INBOX) inbox.shift();
        inbox.push(String(text || '').slice(0, MAX_TEXT));
        link.notice('Message gardé', 'Claude ne peut pas être réveillé depuis le téléphone : ton message sera joint au prochain message que tu enverras dans Claude, sur le PC.' + (files.length ? ' Les pièces jointes ne sont pas transmises.' : ''));
      },
    },
  });

  /** écoute passive de la réponse de Claude : le texte part vers le téléphone, rien ne change pour Claude */
  function tap(reply) {
    if (!reply || reply._phoneTapped) return;
    reply._phoneTapped = true;
    replies.add(reply);
    const text = reply.text.bind(reply), finish = reply.finish.bind(reply), fail = reply.fail.bind(reply);
    reply.text = d => { try { link.onText('text', d); } catch {} return text(d); };
    reply.finish = (...a) => { try { link.onText('textEnd'); } catch {} return finish(...a); };
    reply.fail = (...a) => { try { link.onText('textEnd'); } catch {} return fail(...a); };
  }
  const track = c => { if (c) conv = c; };
  function user(text, c) { track(c); try { link.recordUser(text); } catch {} }

  /** notes à joindre au prochain envoi ; delivered() les retire seulement une fois l'envoi accepté (sinon elles restent pour la relance) */
  function pending() { taking = inbox.length; return inbox.slice(0, taking).map(phoneNote); }
  function delivered() { if (taking) { inbox.splice(0, taking); taking = 0; } }

  /** texte (markdown) de /fs-telephone [stop | oublier | statut | code] */
  async function command(arg, { chatId = conv?.chatId || null, projectName = '' } = {}) {
    if (projectName) project = projectName;
    const sub = String(arg || '').trim().toLowerCase();
    if (sub === 'code') return phoneResumeText({ chatId, project }, { markdown: true });
    if (['stop', 'arreter', 'arrêter', 'off'].includes(sub)) {
      if (!link.running) return 'Le lien téléphone est déjà arrêté.';
      await link.stop();
      return 'Lien téléphone arrêté : le tunnel est coupé, plus rien n’est joignable depuis Internet.';
    }
    if (['oublier', 'forget'].includes(sub)) {
      return (await link.forget()) ? 'Téléphones oubliés : leur accès est révoqué (il faudra scanner un nouveau QR code).' : 'Aucun téléphone mémorisé.';
    }
    if (['statut', 'status'].includes(sub)) {
      const st = link.status();
      return [
        st.running ? `Lien téléphone actif · ${st.origin}` : 'Lien téléphone arrêté · tape /fs-telephone pour le démarrer.',
        `Téléphones mémorisés : ${st.remembered ? 'oui (reconnexion automatique)' : 'non'} · sessions ouvertes : ${st.sessions} · messages du téléphone en attente : ${inbox.length}`,
        ...(st.lastError ? [st.lastError] : []),
      ].join('\n');
    }
    if (sub && sub !== 'start' && sub !== 'qr') return 'Usage : /fs-telephone [stop | oublier | statut | code]';
    try { if (!link.running) await link.start(); }
    catch (e) {
      if (e?.code === 'ENOENT') {
        return `cloudflared est introuvable. Installe-le (gratuit, sans compte) : ${IS_WIN ? 'winget install --id Cloudflare.cloudflared' : process.platform === 'darwin' ? 'brew install cloudflared' : 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/'}, puis relance (autre emplacement : variable FS_CLI_CLOUDFLARED).`;
      }
      return `Lien téléphone impossible : ${e?.message || e}`;
    }
    const p = link.pair(), st = link.status();
    const minutes = Math.max(1, Math.round((p.expiresAt - (linkOptions.now ? linkOptions.now() : new Date().getTime())) / 60000));
    return [
      '### Continuer sur téléphone',
      '',
      'Sur ton téléphone : app France Student → **France IDE** → « Scanner le QR code ».',
      '',
      '```',
      ...qrLines(p.url, { color: false }),
      '```',
      '',
      `Lien : ${p.url}`,
      `Adresse : ${p.origin} · PIN : **${p.pin}** (QR et PIN valables ${minutes} min, usage unique ; ensuite le téléphone se reconnecte tout seul tant que ce PC reste allumé).`,
      ...(st.reachable ? [] : ['', '⚠ L’adresse ne répond pas encore depuis ce PC : attends quelques secondes avant de scanner.']),
      '',
      'Ce que fait le téléphone ici : il **lit** cette discussion en direct. Ce qu’il **écrit** est gardé et joint à ton prochain message dans Claude (la passerelle ne peut pas réveiller Claude toute seule). Les validations d’actions se donnent dans Claude, pas depuis le téléphone.',
      '',
      '`/fs-telephone stop` coupe le tunnel · `/fs-telephone oublier` révoque les téléphones · `/fs-telephone statut`',
    ].join('\n');
  }

  async function stop() { if (link.running) await link.stop(); }

  return { command, tap, user, track, pending, delivered, stop, link, get running() { return link.running; } };
}
