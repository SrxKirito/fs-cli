// Commandes du CLI (/…) envoyées depuis le téléphone : quelles commandes, à quelles conditions.
//
// Un message du téléphone n'était jamais une commande. Il peut maintenant en être une, mais seulement dans cette liste :
//   • « libre »    : informations et réglages sans risque (/status, /usage, /help…), toujours permises ;
//   • « validée »  : modifie le projet ou la conversation (/undo, /cd, /remember…), permise seulement après « /telephone autoriser » sur le PC ;
//   • tout le reste est refusé, avec la raison : arrêter le CLI ou le lien, mettre à jour, changer les permissions, lancer un programme,
//     ouvrir un sélecteur qui attendrait une réponse sur le PC.
// Le test se fait ici, côté PC : l'app mobile ne décide de rien (elle ne fait que proposer la liste reçue dans l'état).

const FREE = new Set([
  'help', '?', 'status', 'usage', 'quota', 'context', 'id', 'tools', 'changes', 'diff', 'messages', 'memory', 'skills',
  'nouveautes', 'nouveautés', 'quoi-de-neuf', 'release-notes', 'news',
  'think', 'steps', 'web', 'new', 'clear', 'save', 'rename', 'retry', 'continue',
]);
/** libres, mais seulement avec un argument : sans lui le CLI ouvrirait un sélecteur à l'écran du PC */
const FREE_WITH_ARG = new Set(['model', 'models', 'effort']);
const CONFIRMED = new Set(['undo', 'cd', 'target', 'remember', 'forget', 'plan', 'goal', 'objectif', 'compact', 'skill']);
const NEVER_WHY = {
  quit: 'arrêter le CLI se fait sur le PC', exit: 'arrêter le CLI se fait sur le PC', q: 'arrêter le CLI se fait sur le PC',
  telephone: 'le lien téléphone se gère sur le PC', phone: 'le lien téléphone se gère sur le PC',
  update: 'la mise à jour se lance sur le PC', maj: 'la mise à jour se lance sur le PC',
  mode: 'les permissions se changent sur le PC', permissions: 'les permissions se changent sur le PC',
  mcp: 'les serveurs MCP se gèrent sur le PC', run: 'lancer un programme se fait sur le PC', code: 'lancer un programme se fait sur le PC',
  auto: 'lancer un programme se fait sur le PC', import: 'importer des fichiers se fait sur le PC', webhook: 'les adresses de rappel se règlent sur le PC',
  resume: 'ce choix s\'affiche sur le PC', load: 'ce choix s\'affiche sur le PC', history: 'ce choix s\'affiche sur le PC',
  conversations: 'ce choix s\'affiche sur le PC', conv: 'ce choix s\'affiche sur le PC', chats: 'ce choix s\'affiche sur le PC',
};

/** « /usage 7 » → { name: 'usage', arg: '7' } ; null si ce n'est pas une commande */
export function parseCommand(line) {
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(String(line || '').trim());
  return m ? { name: m[1].toLowerCase(), arg: String(m[2] || '').trim() } : null;
}

/** 'free' | 'confirmed' | 'refused' pour un nom de commande (sans « / ») */
export function commandLevel(name) {
  const n = String(name || '').toLowerCase().replace(/^\//, '');
  if (FREE.has(n) || FREE_WITH_ARG.has(n)) return 'free';
  if (CONFIRMED.has(n)) return 'confirmed';
  return 'refused';
}

/**
 * → { ok: true, command } ou { ok: false, reason } pour un texte tapé sur le téléphone.
 * approvals : « /telephone autoriser » a été fait sur le PC
 */
export function checkCommand(line, { approvals = false } = {}) {
  const cmd = parseCommand(line);
  if (!cmd) return { ok: false, reason: 'Commande non reconnue.' };
  if (/[\r\n]/.test(String(line).trim())) return { ok: false, reason: 'Une commande tient sur une seule ligne.' };
  const level = commandLevel(cmd.name);
  if (level === 'refused') {
    const why = NEVER_WHY[cmd.name];
    return { ok: false, reason: why ? `/${cmd.name} n'est pas disponible depuis le téléphone : ${why}.` : `/${cmd.name} n'est pas disponible depuis le téléphone. Tape / pour voir les commandes possibles.` };
  }
  if (FREE_WITH_ARG.has(cmd.name) && !cmd.arg) return { ok: false, reason: `/${cmd.name} sans valeur ouvre un choix sur le PC : utilise plutôt le menu du modèle de France IDE, ou écris /${cmd.name} suivi de la valeur.` };
  if (level === 'confirmed' && !approvals) return { ok: false, reason: `/${cmd.name} modifie ton projet ou ta conversation : tape /telephone autoriser sur le PC pour le permettre depuis le téléphone (cette séance seulement).` };
  return { ok: true, command: cmd };
}

/** commandes proposées à l'app : [{ name, usage, desc, level }] selon la liste du CLI (host.commandInfo) et les autorisations actuelles */
export function listCommands(info, { approvals = false } = {}) {
  const out = [];
  for (const it of Array.isArray(info) ? info : []) {
    const name = String(it?.name || '').replace(/^\//, '').toLowerCase();
    if (!name) continue;
    const level = commandLevel(name);
    if (level === 'refused') continue;
    out.push({ name: '/' + name, usage: String(it.usage || '/' + name).slice(0, 80), desc: String(it.desc || '').slice(0, 160), level: level === 'confirmed' && !approvals ? 'locked' : level });
  }
  return out;
}
