// Générateur de QR code sans dépendance (mode octets, correction d'erreurs L ou M, versions 1 à 10).
// Sert à /telephone : le lien d'association s'affiche en QR dans le terminal.
// Algorithme standard ISO/IEC 18004 (même découpage que le générateur de référence de Project Nayuki).

const EC_BITS = { L: 1, M: 0 };
// par version (1 à 10) : [mots de correction par bloc, [[nombre de blocs, mots de données par bloc], …]]
const BLOCKS = {
  L: [null, [7, [[1, 19]]], [10, [[1, 34]]], [15, [[1, 55]]], [20, [[1, 80]]], [26, [[1, 108]]], [18, [[2, 68]]], [20, [[2, 78]]], [24, [[2, 97]]], [30, [[2, 116]]], [18, [[2, 68], [2, 69]]]],
  M: [null, [10, [[1, 16]]], [16, [[1, 28]]], [26, [[1, 44]]], [18, [[2, 32]]], [24, [[2, 43]]], [16, [[4, 27]]], [18, [[4, 31]]], [22, [[2, 38], [2, 39]]], [22, [[3, 36], [2, 37]]], [26, [[4, 43], [1, 44]]]],
};
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
export const MAX_VERSION = 10;

const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
{ let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; }
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

/** polynôme générateur de Reed-Solomon de ce degré : coefficients du plus haut au plus bas, le premier vaut 1 */
function generator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) { next[j] ^= poly[j]; next[j + 1] ^= mul(poly[j], EXP[i]); }
    poly = next;
  }
  return poly;
}
function remainder(data, gen) {
  const n = gen.length - 1, rem = new Array(n).fill(0);
  for (const b of data) {
    const factor = b ^ rem[0];
    rem.shift(); rem.push(0);
    for (let i = 0; i < n; i++) rem[i] ^= mul(gen[i + 1], factor);
  }
  return rem;
}

/** structure d'une version : { total, ecc, blocks: [mots de données par bloc…] } */
export function layout(version, ecc = 'L') {
  const [ecPer, groups] = BLOCKS[ecc][version];
  const blocks = groups.flatMap(([n, size]) => new Array(n).fill(size));
  const data = blocks.reduce((a, b) => a + b, 0);
  return { ecPer, blocks, data, total: data + ecPer * blocks.length };
}

const bit = (value, i) => ((value >>> i) & 1) !== 0;

function encodeData(bytes, version, ecc) {
  const { data } = layout(version, ecc), capacity = data * 8, bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  put(0b0100, 4); put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  for (let i = 0; i < 4 && bits.length < capacity; i++) bits.push(0);   // terminateur
  while (bits.length % 8) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; words.length < data; pad ^= 0xec ^ 0x11) words.push(pad);
  return words;
}

function interleave(words, version, ecc) {
  const { ecPer, blocks } = layout(version, ecc), gen = generator(ecPer);
  const parts = []; let at = 0;
  for (const size of blocks) { const d = words.slice(at, at + size); at += size; parts.push({ d, e: remainder(d, gen) }); }
  const out = [];
  for (let i = 0; i < Math.max(...blocks); i++) for (const p of parts) if (i < p.d.length) out.push(p.d[i]);
  for (let i = 0; i < ecPer; i++) for (const p of parts) out.push(p.e[i]);
  return out;
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0,
];

function penalty(m, size) {
  let p = 0;
  const runs = get => {   // règles 1 (suites de 5 modules ou plus) et 3 (motifs proches des repères)
    let sum = 0, run = 1, window = 0;
    for (let i = 0; i < size; i++) {
      const v = get(i);
      if (i > 0) { if (v === get(i - 1)) { run++; if (run === 5) sum += 3; else if (run > 5) sum++; } else run = 1; }
      window = ((window << 1) | (v ? 1 : 0)) & 0x7ff;
      if (i >= 10 && (window === 0b10111010000 || window === 0b00001011101)) sum += 40;
    }
    return sum;
  };
  for (let i = 0; i < size; i++) p += runs(j => m[i][j]) + runs(j => m[j][i]);
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (m[y][x]) dark++;
    if (x + 1 < size && y + 1 < size && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) p += 3;   // règle 2
  }
  return p + Math.floor(Math.abs(dark * 100 / (size * size) - 50) / 5) * 10;         // règle 4
}

/** matrice du QR code (true = module sombre) pour ce texte (UTF-8) : { size, version, mask, modules } */
export function qrMatrix(text, ecc = 'L') {
  if (!(ecc in EC_BITS)) throw new Error('niveau de correction inconnu : ' + ecc);
  const bytes = [...Buffer.from(String(text), 'utf8')];
  let version = 0;
  for (let v = 1; v <= MAX_VERSION; v++) if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= layout(v, ecc).data * 8) { version = v; break; }
  if (!version) throw new Error(`texte trop long pour le QR code (${bytes.length} octets, au plus ${Math.floor((layout(MAX_VERSION, ecc).data * 8 - 20) / 8)})`);
  const size = version * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, v) => { m[y][x] = v; fn[y][x] = true; };
  // repères : lignes de synchronisation, trois coins, alignement
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy, d = Math.max(Math.abs(dx), Math.abs(dy));
      if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  const pos = ALIGN[version], last = pos.length - 1;
  for (let i = 0; i < pos.length; i++) for (let j = 0; j < pos.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  const format = mask => {
    const data = (EC_BITS[ecc] << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) set(8, i, bit(bits, i));
    set(8, 7, bit(bits, 6)); set(8, 8, bit(bits, 7)); set(7, 8, bit(bits, 8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(bits, i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(bits, i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(bits, i));
    set(8, size - 8, true);
  };
  format(0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) { const a = size - 11 + (i % 3), b = Math.floor(i / 3); set(a, b, bit(bits, i)); set(b, a, bit(bits, i)); }
  }
  // données : zigzag par colonnes de deux modules, de droite à gauche
  const words = interleave(encodeData(bytes, version, ecc), version, ecc);
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
      if (!fn[y][x] && i < words.length * 8) { m[y][x] = bit(words[i >>> 3], 7 - (i & 7)); i++; }
    }
  }
  const apply = mask => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && MASKS[mask](x, y)) m[y][x] = !m[y][x]; };
  let best = 0, bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    apply(mask); format(mask);
    const score = penalty(m, size);
    if (score < bestScore) { best = mask; bestScore = score; }
    apply(mask);
  }
  apply(best); format(best);
  return { size, version, mask: best, modules: m };
}

/**
 * QR code pour le terminal, deux lignes de modules par ligne de texte (demi-blocs).
 * color : noir sur blanc quelle que soit la couleur du terminal (le plus fiable pour un scan) ; sinon, sans couleur, blocs clairs sur fond du terminal.
 */
export function qrLines(text, { ecc = 'L', color = true, quiet = 2 } = {}) {
  const { size, modules } = qrMatrix(text, ecc), n = size + quiet * 2;
  const dark = (x, y) => x >= quiet && y >= quiet && x < size + quiet && y < size + quiet && modules[y - quiet][x - quiet];
  const lines = [];
  for (let y = 0; y < n; y += 2) {
    let s = '';
    for (let x = 0; x < n; x++) {
      const top = dark(x, y), bottom = y + 1 < n && dark(x, y + 1);
      s += color ? (top ? (bottom ? '█' : '▀') : (bottom ? '▄' : ' ')) : (top ? (bottom ? ' ' : '▄') : (bottom ? '▀' : '█'));
    }
    lines.push(color ? `\x1b[30;47m${s}\x1b[0m` : s);
  }
  return lines;
}
