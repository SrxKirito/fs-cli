import fs from 'node:fs';
import path from 'node:path';

// Pas de repli sur une écriture directe : si le renommage échoue, l'ancien fichier reste intact.
export function writeAtomic(file, data) {
  const target = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.realpathSync(file) : file;
  const mode = fs.statSync(target, { throwIfNoEntry: false })?.mode;
  const dir = fs.mkdtempSync(path.join(path.dirname(target), '.fscli-write-'));
  const tmp = path.join(dir, 'data');
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    if (mode !== undefined && process.platform !== 'win32') fs.chmodSync(tmp, mode & 0o777);
    fs.renameSync(tmp, target);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
