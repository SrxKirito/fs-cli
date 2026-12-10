// Conversations du site France Student dans Claude Code : liste (--fs-conversations, /fs:conversations) et reprise.

const whenFr = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); };

/** titre affiché : sans l'étiquette technique de FS-CLI au début (« [8ef0] », « [7eee·cc] », « [abcd·w0] ») */
export const displayTitle = c => String(c?.title || '').replace(/^\s*\[[0-9a-z]{2,8}(?:·[0-9a-z]{1,4})?\]\s*/i, '').replace(/\s+/g, ' ').trim() || '(sans titre)';
/** détails d'une conversation : « GPT-6 Astra · 19/11 15:24 » */
export const chatDetails = c => [c?.agent?.name, whenFr(c?.lastMessageAt || c?.createdAt)].filter(Boolean).join(' · ');

/** ligne d'une conversation : « 3. Titre · modèle · 19/11 15:24 » (withId : l'id à la fin, pour --fs-conversation) */
export function chatLine(c, i, { withId = false } = {}) {
  const parts = [displayTitle(c).slice(0, 60), chatDetails(c)].filter(Boolean);
  return `${String(i + 1).padStart(3)}. ${parts.join(' · ')}${withId ? `  (${c.id})` : ''}`;
}

/** plus récentes d'abord ; word : seulement celles dont le titre contient ce mot (sans tenir compte de la casse) */
export function pickChats(list, word = '', max = 30) {
  const at = c => String(c?.lastMessageAt || c?.createdAt || '');
  let out = (Array.isArray(list) ? list : []).filter(c => c?.id).sort((a, b) => at(b).localeCompare(at(a)));
  const low = String(word || '').trim().toLocaleLowerCase('fr-FR');
  if (low) out = out.filter(c => String(c.title || '').toLocaleLowerCase('fr-FR').includes(low));
  return out.slice(0, max);
}

/** libellé d'un choix du menu à flèches : « 2. Titre » (court, sans guillemets : il revient tel quel dans la réponse) */
export const pickLabel = (c, i) => `${i + 1}. ${displayTitle(c).replace(/["“”]/g, '\'').slice(0, 40)}`;

/** réponse de l'utilisateur au menu (résultat d'AskUserQuestion : « …"question"="réponse"… ») ; '' si illisible */
export function pickAnswer(result) {
  const c = result?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (typeof b === 'string' ? b : b?.text || '')).join('\n') : '';
  const all = [...text.matchAll(/"=\s*"([^"]*)"/g)];
  return (all.length ? all.at(-1)[1] : '').trim();
}

export const isChatId =s => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || '').trim());
// « Continuer sur téléphone » : un code de reprise qui désigne une discussion France Student.
// Le code ne contient ni jeton ni secret : le téléphone doit être connecté au même compte.
export const RESUME_PREFIX = 'FS1-';
/** code de reprise d'une discussion (« FS1-<chatId> ») ; '' si l'id n'est pas valide */
export const resumeCode = chatId => (isChatId(chatId) ? RESUME_PREFIX + String(chatId).trim().toLowerCase() : '');
/** id d'une discussion à partir d'un code « FS1-… » (casse et espaces tolérés) ; '' si ce n'est pas un code valide */
export function parseResumeCode(text) {
  const m = String(text || '').trim().match(/^FS1-(.+)$/i);
  return m && isChatId(m[1]) ? m[1].trim().toLowerCase() : '';
}
/**
 * Texte de /fs-telephone (Claude, markdown) et de /telephone (terminal, texte brut) : une seule fonction pour les deux.
 * Sans discussion enregistrée sur France Student, il n'y a rien à reprendre : message d'attente.
 */
export function phoneResumeText({ chatId, project = '' } = {}, { markdown = false } = {}) {
  const code = resumeCode(chatId);
  if (!code) return 'Envoie d’abord un message dans cette discussion pour qu’elle soit enregistrée sur France Student.';
  const name = String(project || '').replace(/\s+/g, ' ').trim();
  const mark = s => (markdown ? `\`${s}\`` : s);
  return [
    ...(markdown ? ['### Continuer sur téléphone', ''] : []),
    ...(name ? [`Projet : ${name}`, ''] : []),
    `Code de reprise : ${mark(code)}`,
    '',
    'Ce code identifie la discussion : il ne connecte pas à ton compte. Utilise le même compte France Student sur ton téléphone.',
    'Si ton app mobile ne propose pas encore la saisie de code, retrouve ce fil dans son historique France Student.',
    `Sur ce PC, ${mark('/fs:reprendre ' + code)} rouvre aussi cette discussion à partir du code.`,
  ].join('\n');
}


/** Marqueur posé par les commandes du plugin de session (commands/*.md) : « FSCLI-COMMANDE <nom> <arguments> ». */
export const COMMAND_MARK = 'FSCLI-COMMANDE';
export function fsCommand(text) {
  const t = String(text || '');
  const m = t.match(/FSCLI-COMMANDE (conversations|reprendre|usage|modele|telephone)\b[ \t]*([^\n]*)/);
  if (!m) return null;
  // commande lancée comme skill dans l'app Claude : « $ARGUMENTS » peut rester tel quel, les arguments suivent alors sur une
  // ligne « ARGUMENTS: … » ajoutée par l'app
  let arg = m[2].replace(/\$ARGUMENTS\b/g, '').trim();
  if (!arg) arg = (t.match(/^ARGUMENTS:[ \t]*([^\n]*)$/m)?.[1] || '').trim();
  return { name: m[1], arg };
}

/** Fichiers du plugin chargé pour la session par fs-cli claude (--plugin-dir) : { chemin relatif: contenu } */
export function pluginFiles(version = '0.0.0') {
  return {
    '.claude-plugin/plugin.json': JSON.stringify({ name: 'fs', version, description: 'Conversations France Student dans Claude Code (FS-CLI)' }, null, 2) + '\n',
    'commands/conversations.md': [
      '---',
      'description: Liste tes conversations France Student (un mot pour filtrer les titres) · FS-CLI',
      'argument-hint: [mot du titre]',
      '---',
      `${COMMAND_MARK} conversations $ARGUMENTS`,
      '',
    ].join('\n'),
    'commands/reprendre.md': [
      '---',
      'description: Continue ici une conversation France Student (numéro de /fs:conversations, mot du titre ou id)',
      'argument-hint: <numéro | mot du titre | id>',
      '---',
      `${COMMAND_MARK} reprendre $ARGUMENTS`,
      '',
    ].join('\n'),
    'commands/modele.md': [
      '---',
      'description: Choisis le modèle France Student qui répond dans cette session (Claude, GPT, Ministral) · FS-CLI',
      'argument-hint: [numéro | mot du nom]',
      '---',
      `${COMMAND_MARK} modele $ARGUMENTS`,
      '',
    ].join('\n'),
    'commands/usage.md': [
      '---',
      'description: Budget de chat France Student restant (%) et nouvelles conversations du jour · FS-CLI',
      '---',
      `${COMMAND_MARK} usage`,
      '',
    ].join('\n'),
    'commands/telephone.md': [
      '---',
      'description: QR code pour lire cette discussion sur ton téléphone (France IDE) · FS-CLI',
      'argument-hint: [stop | oublier | statut | code]',
      '---',
      `${COMMAND_MARK} telephone $ARGUMENTS`,
      '',
    ].join('\n'),
  };
}
