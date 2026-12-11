// Commandes du CLI envoyées depuis le téléphone : liste permise, validation, sortie copiée.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, commandLevel, checkCommand, listCommands } from '../src/phonecmd.js';
import * as ui from '../src/ui.js';
import fs from 'node:fs';
import { WHATS_NEW } from '../src/whatsnew.js';

test('parseCommand : nom en minuscules et argument', () => {
  assert.deepEqual(parseCommand('/Usage 7'), { name: 'usage', arg: '7' });
  assert.deepEqual(parseCommand('  /status  '), { name: 'status', arg: '' });
  assert.deepEqual(parseCommand('/?'), { name: '?', arg: '' });
  assert.equal(parseCommand('bonjour'), null);
  assert.equal(parseCommand('/'), null);
  assert.equal(parseCommand('//etc/passwd'), null);
});

test('niveaux : libres, à valider, refusées', () => {
  for (const n of ['status', 'usage', 'help', 'context', 'new', 'model', 'effort']) assert.equal(commandLevel(n), 'free', n);
  for (const n of ['undo', 'cd', 'remember', 'goal', 'compact']) assert.equal(commandLevel(n), 'confirmed', n);
  for (const n of ['quit', 'telephone', 'update', 'mode', 'permissions', 'mcp', 'run', 'code', 'resume', 'inconnue', '']) assert.equal(commandLevel(n), 'refused', n);
});

test('checkCommand : libre toujours, à valider seulement après /telephone autoriser, le reste refusé avec la raison', () => {
  assert.equal(checkCommand('/usage').ok, true);
  assert.equal(checkCommand('/usage').command.name, 'usage');
  const locked = checkCommand('/undo');
  assert.equal(locked.ok, false); assert.match(locked.reason, /telephone autoriser/);
  assert.equal(checkCommand('/undo', { approvals: true }).ok, true);
  for (const line of ['/quit', '/telephone stop', '/update', '/mode all', '/permissions', '/mcp add x', '/run ls', '/nimporte']) {
    const r = checkCommand(line, { approvals: true });
    assert.equal(r.ok, false, line); assert.match(r.reason, /pas disponible depuis le téléphone/, line);
  }
  assert.match(checkCommand('/model').reason, /menu du modèle/, 'sans valeur : ouvrirait un choix sur le PC');
  assert.equal(checkCommand('/model 3').ok, true);
  assert.equal(checkCommand('/usage\n/quit').ok, false, 'une seule ligne');
  assert.equal(checkCommand('!dir').ok, false);
});

test('listCommands : seulement ce qui est permis, « locked » tant que le PC n\'a pas autorisé', () => {
  const info = [{ name: '/usage', usage: '/usage', desc: 'quota' }, { name: '/undo', usage: '/undo', desc: 'annuler' }, { name: '/quit', usage: '/quit', desc: 'quitter' }];
  assert.deepEqual(listCommands(info).map(c => [c.name, c.level]), [['/usage', 'free'], ['/undo', 'locked']]);
  assert.deepEqual(listCommands(info, { approvals: true }).map(c => [c.name, c.level]), [['/usage', 'free'], ['/undo', 'confirmed']]);
  assert.deepEqual(listCommands(undefined), []);
});

test('ui.captureOutput : copie la sortie sans codes couleur, imbriquée sans fuite, erreur transmise', async () => {
  const written = [];
  const orig = process.stdout.write;
  process.stdout.write = s => { written.push(String(s)); return true; };
  try {
    const r = await ui.captureOutput(async () => { ui.println(ui.c.green('  ✓ ') + 'ok'); ui.println('ligne 2'); return 42; });
    assert.equal(r.result, 42); assert.equal(r.text, '  ✓ ok\nligne 2');
    const long = await ui.captureOutput(async () => { ui.println('x'.repeat(100)); }, 10);
    assert.ok(long.text.startsWith('…\n') && long.text.length <= 13);
    await assert.rejects(ui.captureOutput(async () => { ui.println('avant'); throw new Error('boum'); }), e => e.message === 'boum' && e.captured === 'avant');
    ui.println('hors capture');
    assert.equal((await ui.captureOutput(async () => {})).text, '', 'rien gardé de la capture précédente');
  } finally { process.stdout.write = orig; }
});
test('nouveautés : la version du téléphone est en tête et correspond à package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(WHATS_NEW[0].version, pkg.version);
  assert.match(WHATS_NEW[0].items.join(' '), /commandes/);
});