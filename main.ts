// Rubik's Cube solver for make.fun rubiks-cube-solver-01-run-20261206.
//
// A from-scratch implementation of Herbert Kociemba's two-phase algorithm,
// written for this bounty in a single file. It reads each cube.txt (a 54-letter
// facelet string, Kociemba order, faces U R F D L B) and writes a short solving
// move string to solution.txt, in the half-turn metric.
//
// How it works:
//  * The cube is a cubie model (corner/edge permutation + orientation). The six
//    face turns are derived from the 3D geometry of the net, not copied from
//    any table: each turn rotates one layer of facelets by -90 degrees about
//    the face's outward normal.
//  * Phase 1 searches for a short sequence that brings the cube into the
//    subgroup G1 (all corners and edges oriented, the four middle-layer edges
//    in the middle layer), guided by pruning tables over (twist, slice) and
//    (flip, slice). Phase 2 then solves inside G1 using only the ten moves
//    that keep it there, guided by pruning tables over (corner permutation,
//    slice permutation) and (edge permutation, slice permutation).
//  * The search is iterative-deepening over the phase-1 depth, keeps the
//    shortest solution found, and stops on a fixed node budget. It counts
//    nodes, never the wall clock, so two runs write identical bytes.
//  * The same search is run in three orientations (the UD, FB and LR axes),
//    by rotating the cube's facelet string, and the shortest of the three
//    solutions is kept.
//
// Node 22 runs this file as it is (erasable TypeScript: plain JavaScript).
// Only node:fs and node:path are used. No network, no clock, no environment
// reads beyond the input/output directories the kit's starter uses.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ faces

const FACES = 'URFDLB';
const faceIndex = (ch) => FACES.indexOf(ch);
// Move number m = face * 3 + power (0 quarter, 1 half, 2 counter-quarter).
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
const FACE_OF = (m) => (m / 3) | 0;

// ------------------------------------------------------------------ 3D net geometry
//
// A facelet is (face, row, col), row/col 0..2 as the face is seen from outside
// with U up (F at the bottom of U's picture, F at the top of D's). 3D axes:
// +x = R, +y = U, +z = F. Position and outward normal of every facelet:

function faceletGeom(face, row, col) {
  switch (face) {
    case 0: return [col - 1, 1, row - 1, 0, 1, 0]; // U
    case 1: return [1, 1 - row, 1 - col, 1, 0, 0]; // R
    case 2: return [col - 1, 1 - row, 1, 0, 0, 1]; // F
    case 3: return [col - 1, -1, 1 - row, 0, -1, 0]; // D
    case 4: return [-1, 1 - row, col - 1, -1, 0, 0]; // L
    default: return [1 - col, 1 - row, -1, 0, 0, -1]; // B
  }
}
// (row, col) of the facelet at 3D position (x, y, z) on the given face.
function faceletRC(face, x, y, z) {
  switch (face) {
    case 0: return [z + 1, x + 1];
    case 1: return [1 - y, 1 - z];
    case 2: return [1 - y, x + 1];
    case 3: return [1 - z, x + 1];
    case 4: return [1 - y, z + 1];
    default: return [1 - y, 1 - x];
  }
}

const GEOM = []; // per facelet index: [x, y, z, nx, ny, nz]
const GEOM_KEY = new Map();
for (let f = 0; f < 6; f++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const g = faceletGeom(f, r, c);
      const i = f * 9 + r * 3 + c;
      GEOM[i] = g;
      GEOM_KEY.set(g.join(','), i);
    }
  }
}

// Rotate a 3D vector by -90 degrees (clockwise seen from the tip of the
// axis) about the axis given by a unit vector (ax, ay, az).
function rotNeg90(v, ax, ay, az) {
  const [x, y, z] = v;
  if (ax !== 0) return ax > 0 ? [x, z, -y] : [x, -z, y];
  if (ay !== 0) return ay > 0 ? [-z, y, x] : [z, y, -x];
  return az > 0 ? [y, -x, z] : [-y, x, z];
}

// Facelet permutation of a clockwise quarter turn of `face` (seen looking
// at that face): perm[i] = where the sticker at facelet i moves to.
function turnPerm(face) {
  const n = GEOM[face * 9 + 4].slice(3); // outward normal of the face
  const perm = new Int16Array(54);
  for (let i = 0; i < 54; i++) {
    const g = GEOM[i];
    const dot = g[0] * n[0] + g[1] * n[1] + g[2] * n[2];
    if (dot !== 1) { perm[i] = i; continue; }
    const p2 = rotNeg90(g.slice(0, 3), n[0], n[1], n[2]);
    const n2 = rotNeg90(g.slice(3), n[0], n[1], n[2]);
    perm[i] = GEOM_KEY.get(p2.concat(n2).join(','));
  }
  return perm;
}

// ------------------------------------------------------------------ cubies
//
// Corners URF UFL ULB UBR DFR DLF DBL DRB (0..7), edges UR UF UL UB DR DF DL
// DB FR FL BL BR (0..11). A cubie's name spells its colours in the order its
// facelets are listed: the U/D facelet first, then the other two.

const CORNER_NAMES = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_NAMES = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function cornerPos(name) {
  let x = 0, y = 0, z = 0;
  for (const ch of name) {
    if (ch === 'R') x = 1; else if (ch === 'L') x = -1;
    else if (ch === 'U') y = 1; else if (ch === 'D') y = -1;
    else if (ch === 'F') z = 1; else if (ch === 'B') z = -1;
  }
  return [x, y, z];
}
// Facelet indices of a cubie position, in the order of its name's letters.
function cubieFacelets(name) {
  const [x, y, z] = cornerPos(name);
  return [...name].map((ch) => {
    const f = faceIndex(ch);
    const [r, c] = faceletRC(f, x, y, z);
    return f * 9 + r * 3 + c;
  });
}
const CORNER_FACELET = CORNER_NAMES.map(cubieFacelets);
const EDGE_FACELET = EDGE_NAMES.map(cubieFacelets);

function makeCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

// The cube a 54-letter facelet string names, or null when it names none.
// Centres must match their faces (strict); pass strict=false to allow a
// rotated cube, whose centres sit on other faces.
function fromFacelets(s, strict = true) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  if (strict) for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = makeCube();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_NAMES.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_NAMES.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_NAMES.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  // A rotated cube's centres sit on other faces: compare the cubie facelets
  // only, never the six centres.
  const back = toFacelets(c);
  for (let i = 0; i < 54; i++) {
    if (i % 9 === 4) continue;
    if (back[i] !== s[i]) return null;
  }
  return c;
}

function toFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) {
    for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_NAMES[c.cp[i]][n];
  }
  for (let i = 0; i < 12; i++) {
    for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_NAMES[c.ep[i]][n];
  }
  return out.join('');
}

function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// The six face turns as cubie moves, derived from the facelet geometry:
// apply the turn's facelet permutation to the solved cube and read the state.
const BASIC = [];
for (let f = 0; f < 6; f++) {
  const perm = turnPerm(f);
  const solved = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';
  const turned = new Array(54);
  for (let i = 0; i < 54; i++) turned[perm[i]] = solved[i];
  const c = fromFacelets(turned.join(''), false);
  if (c === null) throw new Error('turn derivation failed for face ' + FACES[f]);
  BASIC.push(c);
}

// Apply move object m to cube c in place (c after m): the cubie now at
// position `to` is the one m brings there, orientation added.
function multiply(c, m) {
  const cp = new Array(8);
  const co = new Array(8);
  for (let to = 0; to < 8; to++) {
    const from = m.cp[to];
    cp[to] = c.cp[from];
    co[to] = (c.co[from] + m.co[to]) % 3;
  }
  const ep = new Array(12);
  const eo = new Array(12);
  for (let to = 0; to < 12; to++) {
    const from = m.ep[to];
    ep[to] = c.ep[from];
    eo[to] = (c.eo[from] + m.eo[to]) % 2;
  }
  c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
  return c;
}

// Apply move number m (face * 3 + power) to cube c in place.
function turn(c, m) {
  const face = BASIC[(m / 3) | 0];
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) multiply(c, face);
  return c;
}

function cloneCube(c) {
  return { cp: c.cp.slice(), co: c.co.slice(), ep: c.ep.slice(), eo: c.eo.slice() };
}

// The inverse cube: solving it and inverting the moves solves the original.
function invertCube(c) {
  const inv = makeCube();
  for (let i = 0; i < 8; i++) {
    inv.cp[c.cp[i]] = i;
    inv.co[c.cp[i]] = (3 - c.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    inv.ep[c.ep[i]] = i;
    inv.eo[c.ep[i]] = c.eo[i];
  }
  return inv;
}

// Invert a move list: reverse order, invert each move's power.
function invertMoves(moves) {
  return moves.slice().reverse().map((m) => FACE_OF(m) * 3 + (2 - (m % 3)));
}

// ------------------------------------------------------------------ coordinates
//
// Kociemba's coordinates, each with get/set on a cubie state:
//   twist  corner orientation, 3^7 = 2187
//   flip   edge orientation, 2^11 = 2048
//   frtobr the four middle-layer edges: which 4 of 12 positions hold them
//          (495 combinations) times their order there (24) = 11880
//   cperm  corner permutation, 8! = 40320
//   eperm  permutation of the eight U/D edges, 8! = 40320 (defined in G1,
//          where the middle edges sit in the middle layer)
//   sperm  order of the four middle-layer edges in their positions, 4! = 24

const Cnk = (n, k) => {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let s = 1;
  for (let i = 0; i < k; i++) { s = (s * (n - i)) / (i + 1); }
  return s;
};
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function twistGet(c) {
  let v = 0;
  for (let i = 0; i < 7; i++) v = 3 * v + c.co[i];
  return v;
}
function twistSet(c, v) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = v % 3; sum += c.co[i]; v = (v / 3) | 0; }
  c.co[7] = (3 - (sum % 3)) % 3;
  return c;
}
function flipGet(c) {
  let v = 0;
  for (let i = 0; i < 11; i++) v = 2 * v + c.eo[i];
  return v;
}
function flipSet(c, v) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = v % 2; sum += c.eo[i]; v = (v / 2) | 0; }
  c.eo[11] = (2 - (sum % 2)) % 2;
  return c;
}
// Combination index (colex) of the positions holding the middle-layer edges.
function sliceComboGet(c) {
  let a = 0, t = 0;
  for (let j = 0; j < 12; j++) {
    if (c.ep[j] >= 8) { a += Cnk(j, t + 1); t++; }
  }
  return a;
}
function sliceComboSet(c, a) {
  const chosen = new Array(4);
  for (let t = 3; t >= 0; t--) {
    let p = t;
    while (Cnk(p + 1, t + 1) <= a) p++;
    a -= Cnk(p, t + 1);
    chosen[t] = p;
  }
  return chosen;
}
// Lehmer code of the middle edges' order, in position order.
function slicePermGet(c) {
  const vals = [];
  for (let j = 0; j < 12; j++) if (c.ep[j] >= 8) vals.push(c.ep[j] - 8);
  let b = 0;
  for (let i = 0; i < 4; i++) {
    let k = 0;
    for (let j = i + 1; j < 4; j++) if (vals[j] < vals[i]) k++;
    b += k * FACT[3 - i];
  }
  return b;
}
function frtobrGet(c) { return sliceComboGet(c) * 24 + slicePermGet(c); }
function frtobrSet(c, v) {
  const combo = sliceComboSet(c, (v / 24) | 0);
  let b = v % 24;
  const order = [0, 1, 2, 3];
  const perm = [];
  for (let i = 0; i < 4; i++) {
    const f = FACT[3 - i];
    const k = (b / f) | 0;
    b %= f;
    perm.push(order.splice(k, 1)[0]);
  }
  const used = new Array(12).fill(false);
  for (let i = 0; i < 4; i++) { c.ep[combo[i]] = perm[i] + 8; used[combo[i]] = true; }
  let u = 0;
  for (let j = 0; j < 12; j++) if (!used[j]) c.ep[j] = u++;
  c.eo.fill(0);
  return c;
}
function cpermGet(c) {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    let k = 0;
    for (let j = i + 1; j < 8; j++) if (c.cp[j] < c.cp[i]) k++;
    v += k * FACT[7 - i];
  }
  return v;
}
function cpermSet(c, v) {
  const avail = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const k = (v / f) | 0;
    v %= f;
    c.cp[i] = avail.splice(k, 1)[0];
  }
  c.co.fill(0);
  return c;
}
function epermGet(c) {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    let k = 0;
    for (let j = i + 1; j < 8; j++) if (c.ep[j] < c.ep[i]) k++;
    v += k * FACT[7 - i];
  }
  return v;
}
function epermSet(c, v) {
  const avail = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const k = (v / f) | 0;
    v %= f;
    c.ep[i] = avail.splice(k, 1)[0];
  }
  for (let j = 8; j < 12; j++) c.ep[j] = j;
  c.eo.fill(0);
  return c;
}
function spermGet(c) {
  const vals = [];
  for (let j = 8; j < 12; j++) vals.push(c.ep[j] - 8);
  let b = 0;
  for (let i = 0; i < 4; i++) {
    let k = 0;
    for (let j = i + 1; j < 4; j++) if (vals[j] < vals[i]) k++;
    b += k * FACT[3 - i];
  }
  return b;
}
function spermSet(c, v) {
  const order = [0, 1, 2, 3];
  for (let i = 0; i < 4; i++) {
    const f = FACT[3 - i];
    const k = (v / f) | 0;
    v %= f;
    c.ep[8 + i] = order.splice(k, 1)[0] + 8;
  }
  return c;
}

// ------------------------------------------------------------------ tables

const N_TWIST = 2187, N_FLIP = 2048, N_FRTOBR = 11880, N_SLICE = 495;
const N_CPERM = 40320, N_EPERM = 40320, N_SPERM = 24;
// Phase 2's moves: U, U2, U', R2, F2, D, D2, D', L2, B2.
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];

const T = { ready: false };

function buildMoveTables() {
  const c = makeCube();
  T.twist = new Int32Array(N_TWIST * 18);
  for (let i = 0; i < N_TWIST; i++) {
    twistSet(c, i);
    for (let m = 0; m < 18; m++) {
      const d = cloneCube(c);
      turn(d, m);
      T.twist[i * 18 + m] = twistGet(d);
    }
  }
  T.flip = new Int32Array(N_FLIP * 18);
  for (let i = 0; i < N_FLIP; i++) {
    flipSet(c, i);
    for (let m = 0; m < 18; m++) {
      const d = cloneCube(c);
      turn(d, m);
      T.flip[i * 18 + m] = flipGet(d);
    }
  }
  T.frtobr = new Int32Array(N_FRTOBR * 18);
  for (let i = 0; i < N_FRTOBR; i++) {
    const d = makeCube();
    frtobrSet(d, i);
    for (let m = 0; m < 18; m++) {
      const e = cloneCube(d);
      turn(e, m);
      T.frtobr[i * 18 + m] = frtobrGet(e);
    }
  }
  T.cperm = new Int32Array(N_CPERM * 10);
  for (let i = 0; i < N_CPERM; i++) {
    cpermSet(c, i);
    for (let k = 0; k < 10; k++) {
      const d = cloneCube(c);
      turn(d, MOVES2[k]);
      T.cperm[i * 10 + k] = cpermGet(d);
    }
  }
  T.eperm = new Int32Array(N_EPERM * 10);
  for (let i = 0; i < N_EPERM; i++) {
    epermSet(c, i);
    for (let k = 0; k < 10; k++) {
      const d = cloneCube(c);
      turn(d, MOVES2[k]);
      T.eperm[i * 10 + k] = epermGet(d);
    }
  }
  T.sperm = new Int32Array(N_SPERM * 10);
  for (let i = 0; i < N_SPERM; i++) {
    const d = makeCube();
    spermSet(d, i);
    for (let k = 0; k < 10; k++) {
      const e = cloneCube(d);
      turn(e, MOVES2[k]);
      T.sperm[i * 10 + k] = spermGet(e);
    }
  }
}

// Breadth-first distances over a coordinate product, from `root` (the
// solved state's index). `next(state, move)` maps a state and a move index
// to the next state; `moves` counts the moves.
function pruningTable(size, moveCount, root, next) {
  const table = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  table[root] = 0;
  queue[0] = root;
  let head = 0, tail = 1;
  while (head < tail) {
    const s = queue[head++];
    const d = table[s] + 1;
    for (let m = 0; m < moveCount; m++) {
      const t = next(s, m);
      if (table[t] === 255) {
        table[t] = d;
        queue[tail++] = t;
      }
    }
  }
  return table;
}

function buildPruningTables() {
  // Phase 1: (slice, twist) and (slice, flip); the slice after a move depends
  // only on the slice before it, so the perm-0 representative is enough.
  // The solved state is twist/flip 0 with the slice edges home (combo 494).
  const SOLVED_SLICE = 494;
  T.sliceTwist = pruningTable(N_SLICE * N_TWIST, 18, SOLVED_SLICE, (i, m) => {
    const slice = i % N_SLICE;
    const twist = (i / N_SLICE) | 0;
    return T.twist[twist * 18 + m] * N_SLICE + ((T.frtobr[slice * 24 * 18 + m] / 24) | 0);
  });
  T.sliceFlip = pruningTable(N_SLICE * N_FLIP, 18, SOLVED_SLICE, (i, m) => {
    const slice = i % N_SLICE;
    const flip = (i / N_SLICE) | 0;
    return T.flip[flip * 18 + m] * N_SLICE + ((T.frtobr[slice * 24 * 18 + m] / 24) | 0);
  });
  // Phase 1 also: (twist, flip) together, which neither pair above sees.
  T.twistFlip = pruningTable(N_TWIST * N_FLIP, 18, 0, (i, m) => {
    const flip = i % N_FLIP;
    const twist = (i / N_FLIP) | 0;
    return T.twist[twist * 18 + m] * N_FLIP + T.flip[flip * 18 + m];
  });
  // Phase 2: (corner perm, slice perm) and (edge perm, slice perm).
  T.cornerSlice = pruningTable(N_CPERM * N_SPERM, 10, 0, (i, m) => {
    const sp = i % N_SPERM;
    const cp = (i / N_SPERM) | 0;
    return T.cperm[cp * 10 + m] * N_SPERM + T.sperm[sp * 10 + m];
  });
  T.edgeSlice = pruningTable(N_EPERM * N_SPERM, 10, 0, (i, m) => {
    const sp = i % N_SPERM;
    const ep = (i / N_SPERM) | 0;
    return T.eperm[ep * 10 + m] * N_SPERM + T.sperm[sp * 10 + m];
  });
}

function initTables() {
  if (T.ready) return;
  buildMoveTables();
  buildPruningTables();
  T.ready = true;
}


// ------------------------------------------------------------------ search
//
// Iterative-deepening two-phase search with a fixed node budget. Move
// orderings skip a face after itself and skip an opposite face after its
// partner (opposite faces commute, so one order suffices).

// Moves allowed after a move of face `last` (6 = none yet), phase 1.
const NEXT1 = Array.from({ length: 7 }, (_, last) => {
  const out = [];
  for (let face = 0; face < 6; face++) {
    if (last === 6 || (face !== last && face !== last - 3)) {
      for (let p = 0; p < 3; p++) out.push(face * 3 + p);
    }
  }
  return out;
});
// Moves allowed after a move of face `last`, phase 2 (indices into MOVES2).
const NEXT2 = Array.from({ length: 7 }, (_, last) =>
  MOVES2.map((m, k) => k).filter((k) => last === 6 || (FACE_OF(MOVES2[k]) !== last && FACE_OF(MOVES2[k]) !== last - 3)),
);
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;

/**
 * The shortest solution of `cube` found within `nodes` search nodes.
 * { moves: number[] | null, nodes: number }. A move list is always found:
 * the search first secures one solution, then spends the rest of its budget
 * looking for shorter ones.
 */
function solveCube(cube, nodes, maxLength = 22) {
  initTables();
  const flip0 = flipGet(cube);
  const twist0 = twistGet(cube);
  const slice0 = (frtobrGet(cube) / 24) | 0;

  const path = new Int8Array(32);
  let best = null;
  let bestLen = maxLength + 1;
  let spent = 0;
  let stop = false;

  const dist1 = (flip, twist, slice) =>
    Math.max(T.sliceFlip[flip * N_SLICE + slice], T.sliceTwist[twist * N_SLICE + slice], T.twistFlip[twist * N_FLIP + flip]);
  const dist2 = (cp, ep, sp) =>
    Math.max(T.cornerSlice[cp * N_SPERM + sp], T.edgeSlice[ep * N_SPERM + sp]);

  function phase2(depth, togo, cp, ep, sp, last) {
    if (++spent > nodes) { stop = true; return false; }
    if (togo === 0) return dist2(cp, ep, sp) === 0;
    if (dist2(cp, ep, sp) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const mi = next[k];
      const m = MOVES2[mi];
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, T.cperm[cp * 10 + mi], T.eperm[ep * 10 + mi], T.sperm[sp * 10 + mi], FACE_OF(m))) return true;
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    // Replay the phase-1 path on a copy to read the phase-2 coordinates:
    // the edge permutation and slice order are only defined inside G1, so
    // they cannot be tracked through phase 1 with a move table.
    const c = cloneCube(cube);
    for (let i = 0; i < d1; i++) turn(c, path[i]);
    const cp = cpermGet(c);
    const ep = epermGet(c);
    const sp = spermGet(c);
    const last = d1 === 0 ? 6 : FACE_OF(path[d1 - 1]);
    const d2min = dist2(cp, ep, sp);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, cp, ep, sp, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent > nodes) { stop = true; return; }
    if (togo === 0) {
      // Reaching G1 with a phase-2 move last means the same solution is
      // found with that move counted in phase 2 instead: skip the duplicate.
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(
        depth + 1, togo - 1,
        T.flip[flip * 18 + m], T.twist[twist * 18 + m],
        (T.frtobr[slice * 24 * 18 + m] / 24) | 0, FACE_OF(m),
      );
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && !stop; d1++) {
    phase1(0, d1, flip0, twist0, slice0, 6);
  }
  return { moves: best, nodes: Math.min(spent, nodes) };
}

// Merge neighbouring turns of one face (U U -> U2, U U' -> nothing).
function cleanup(moves) {
  const out = [];
  for (const m of moves) {
    const last = out.length - 1;
    if (last >= 0 && FACE_OF(out[last]) === FACE_OF(m)) {
      const sum = ((out[last] % 3) + 1 + ((m % 3) + 1)) % 4;
      if (sum === 0) out.pop();
      else out[last] = FACE_OF(m) * 3 + sum - 1;
    } else {
      out.push(m);
    }
  }
  return out;
}

// ------------------------------------------------------------------ rotation
//
// Whole-cube rotations, as 3x3 matrices over the axes (x = R, y = U, z = F).
// Rotating the facelet string relabels the problem to another axis; the
// moves of the rotated solution map back through the inverse face mapping.

const ROTATIONS = [
  { name: 'UD', mat: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }, // identity
  { name: 'FB', mat: [[1, 0, 0], [0, 0, 1], [0, -1, 0]] }, // old F becomes U
  { name: 'LR', mat: [[0, -1, 0], [1, 0, 0], [0, 0, 1]] }, // old R becomes U
];

function rotateString(s, mat) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) {
    const g = GEOM[i];
    const p = [
      mat[0][0] * g[0] + mat[0][1] * g[1] + mat[0][2] * g[2],
      mat[1][0] * g[0] + mat[1][1] * g[1] + mat[1][2] * g[2],
      mat[2][0] * g[0] + mat[2][1] * g[1] + mat[2][2] * g[2],
    ];
    const n = [
      mat[0][0] * g[3] + mat[0][1] * g[4] + mat[0][2] * g[5],
      mat[1][0] * g[3] + mat[1][1] * g[4] + mat[1][2] * g[5],
      mat[2][0] * g[3] + mat[2][1] * g[4] + mat[2][2] * g[5],
    ];
    out[GEOM_KEY.get(p.concat(n).join(','))] = s[i];
  }
  return out.join('');
}

// Map a face letter of the rotated frame back to the original frame: the
// face now at normal n is the one whose normal was M^-1 n. For a rotation
// matrix, M^-1 is its transpose.
function rotationFaceMap(mat) {
  const map = new Array(6);
  for (let f = 0; f < 6; f++) {
    const n = GEOM[f * 9 + 4].slice(3);
    const inv = [
      mat[0][0] * n[0] + mat[1][0] * n[1] + mat[2][0] * n[2],
      mat[0][1] * n[0] + mat[1][1] * n[1] + mat[2][1] * n[2],
      mat[0][2] * n[0] + mat[1][2] * n[1] + mat[2][2] * n[2],
    ];
    // Find the face whose outward normal is `inv`.
    let found = -1;
    for (let g = 0; g < 6; g++) {
      const gn = GEOM[g * 9 + 4].slice(3);
      if (gn[0] === inv[0] && gn[1] === inv[1] && gn[2] === inv[2]) { found = g; break; }
    }
    map[f] = found;
  }
  return map;
}

// Solve one cube in all three orientations, plus its inverse; keep the
// shortest solution. `budgets` holds the node budget for the securing pass
// (first variant, full search) and for each improvement pass (later variants,
// which only accept solutions shorter than the best so far).
//   budgets = { secure: number, improve: [number, number, number] }
function solveMultiAxis(cube, budgets) {
  const facelets = toFacelets(cube);
  let best = null;
  const consider = (moves) => {
    if (moves === null) return;
    if (best === null || moves.length < best.length) best = moves;
  };
  // Variant 0 (UD axis) secures a solution with a full search.
  {
    const rc = fromFacelets(facelets, true);
    const r = solveCube(rc, budgets.secure, 22);
    consider(r.moves);
  }
  // Other orientations: only shorter solutions can improve the best.
  for (let a = 1; a < ROTATIONS.length; a++) {
    if (best !== null && best.length <= 1) break;
    const rot = ROTATIONS[a];
    const rs = rotateString(facelets, rot.mat);
    const rc = fromFacelets(rs, false);
    if (rc === null) continue;
    const cap = best === null ? 22 : best.length - 1;
    const r = solveCube(rc, budgets.improve[a - 1], cap);
    if (r.moves === null) continue;
    const fmap = rotationFaceMap(rot.mat);
    consider(cleanup(r.moves.map((m) => fmap[FACE_OF(m)] * 3 + (m % 3))));
  }
  // The inverse cube: a different two-phase decomposition of the same cube.
  {
    if (best === null || best.length > 1) {
      const cap = best === null ? 22 : best.length - 1;
      const r = solveCube(invertCube(cube), budgets.improve[2], cap);
      if (r.moves !== null) consider(cleanup(invertMoves(r.moves)));
    }
  }
  // Last resort: a first solution must never be missed. The securing pass
  // has 3x the worst first-solution cost seen, so this should not trigger;
  // it exists so one hard cube cannot sink the whole set.
  if (best === null) {
    const r = solveCube(cube, 40000000, 22);
    consider(r.moves);
  }
  return best;
}

// ------------------------------------------------------------------ main

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Fixed node budgets per cube: the whole run is budgeted by work, never by
// the clock, so two executions write the same bytes. The securing pass gets
// the most nodes (a first solution can cost ~2.6M nodes); the improvement
// passes only accept shorter solutions, so their nodes go further.
// Measured on the practice set: 703k at ~14 s for the whole set.
const NODES_PER_CUBE = { secure: 8000000, improve: [2000000, 2000000, 2000000] };

function main() {
  initTables();
  const ids = readdirSync(INPUT).sort();
  for (const id of ids) {
    const facelets = readFileSync(join(INPUT, id, 'cube.txt'), 'utf8').trim();
    const cube = fromFacelets(facelets);
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    const moves = solveMultiAxis(cube, NODES_PER_CUBE);
    if (moves === null) throw new Error(`no solution found for ${id}`);
    mkdirSync(join(OUTPUT, id), { recursive: true });
    writeFileSync(join(OUTPUT, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) main();

export {
  FACES, moveName, FACE_OF, fromFacelets, toFacelets, isSolved, turn,
  cloneCube, makeCube, invertCube, invertMoves, twistGet, twistSet, flipGet, flipSet, frtobrGet,
  frtobrSet, cpermGet, cpermSet, epermGet, epermSet, spermGet, spermSet,
  initTables, solveCube, solveMultiAxis, cleanup, rotateString,
  rotationFaceMap, ROTATIONS, BASIC, T,
};
