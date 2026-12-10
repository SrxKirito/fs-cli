// « Continuer sur téléphone » : code de reprise FS1-<chatId>, texte partagé par /fs-telephone (Claude) et /telephone (terminal).
import test from 'node:test';
import assert from 'node:assert/strict';

const F = await import('../src/gateway/fschats.js');
const ID = '8ef0a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b';

test('chatId valide : code FS1-<id> en minuscules, rappel du compte et de /fs:reprendre', () => {
  assert.equal(F.resumeCode(ID), `FS1-${ID}`);
  assert.equal(F.resumeCode(` ${ID.toUpperCase()} `), `FS1-${ID}`, 'casse et espaces normalisés');
  const text = F.phoneResumeText({ chatId: ID });
  assert.match(text, new RegExp(`Code de reprise : FS1-${ID}`));
  assert.match(text, /ne connecte pas à ton compte/);
  assert.match(text, new RegExp(`/fs:reprendre FS1-${ID}`));
  assert.doesNotMatch(text, /`|###/, 'terminal : texte brut');
});

test('version Claude : titre et code entre accents graves', () => {
  const text = F.phoneResumeText({ chatId: ID }, { markdown: true });
  assert.match(text, /^### Continuer sur téléphone/);
  assert.match(text, new RegExp(`\`FS1-${ID}\``));
});

test('chatId absent ou invalide : message d\'attente, aucun code', () => {
  for (const chatId of [undefined, null, '', 'abc', 'FS1-' + ID, ID.slice(1)]) {
    const text = F.phoneResumeText({ chatId });
    assert.match(text, /Envoie d’abord un message/);
    assert.doesNotMatch(text, /FS1-/);
  }
  assert.equal(F.resumeCode('abc'), '');
  assert.match(F.phoneResumeText(), /Envoie d’abord un message/, 'sans argument');
});

test('nom de projet : affiché s\'il existe, absent sinon', () => {
  assert.match(F.phoneResumeText({ chatId: ID, project: 'Mémoire  de   master' }), /^Projet : Mémoire de master\n/);
  assert.match(F.phoneResumeText({ chatId: ID, project: 'Cours' }, { markdown: true }), /\n\nProjet : Cours\n/);
  assert.doesNotMatch(F.phoneResumeText({ chatId: ID, project: '  ' }), /Projet :/);
  assert.doesNotMatch(F.phoneResumeText({ chatId: ID }), /Projet :/);
});

test('parseResumeCode : aller-retour, casse tolérée, tout le reste refusé', () => {
  assert.equal(F.parseResumeCode(F.resumeCode(ID)), ID);
  assert.equal(F.parseResumeCode(`  fs1-${ID.toUpperCase()}  `), ID);
  for (const bad of ['', undefined, ID, 'FS1-', 'FS1-abc', `FS2-${ID}`, `FS1-${ID}x`, `FS1-${ID} suite`]) assert.equal(F.parseResumeCode(bad), '', String(bad));
});
