/* Chess Companion Web
 * Screen share -> board reading -> chess.js (legal moves) -> Stockfish (WebAssembly) -> explanations.
 * Everything runs in the browser; nothing is uploaded.
 * Scope: live suggestions only when "Training board" is ticked (bot game, demo, own analysis).
 * Games against people get a full review after they end. */
(() => {
"use strict";
const $ = id => document.getElementById(id);
const G = 28, IN = 4, N = G - 2 * IN;                     // 8 squares x 28 px; only the 20 px centre is read,
                                                          // so coordinates printed in square corners are ignored
const GLYPH = {k: "\u265a", q: "\u265b", r: "\u265c", b: "\u265d", n: "\u265e", p: "\u265f"};
const NAME = {p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king"};
const VAL = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 100};
const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR";
const FILES = "abcdefgh";
const store = {get(k, d) { try { return JSON.parse(localStorage.getItem("cc_" + k)) ?? d; } catch { return d; } },
               set(k, v) { try { localStorage.setItem("cc_" + k, JSON.stringify(v)); } catch {} }};
const esc = s => String(s).replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));

/* ================= vision ================= */
const work = document.createElement("canvas"); work.width = work.height = 8 * G;
const wctx = work.getContext("2d", {willReadFrequently: true});

function squareFeatures(src, reg) {          // 64 grey Float32Arrays in screen order (row 0 = top)
  wctx.imageSmoothingQuality = "high";
  wctx.drawImage(src, reg.x, reg.y, reg.size, reg.size, 0, 0, 8 * G, 8 * G);
  const d = wctx.getImageData(0, 0, 8 * G, 8 * G).data, out = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const f = new Float32Array(N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const i = ((r * G + IN + y) * 8 * G + c * G + IN + x) * 4;
      f[y * N + x] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    }
    out.push(f);
  }
  return out;
}
const isLight = (r, c) => (r + c) % 2 === 0;                // top-left square is light either way up
const sqKey = (r, c) => isLight(r, c) ? "L" : "D";
function centred(f, bg) {                                    // minus background and mean: highlights vanish
  const v = new Float32Array(f.length); let m = 0;
  for (let i = 0; i < f.length; i++) { v[i] = f[i] - bg[i]; m += v[i]; }
  m /= f.length; let e = 0;
  for (let i = 0; i < f.length; i++) { v[i] -= m; e += Math.abs(v[i]); }
  return {v, e: e / f.length};
}
function cosine(a, b) { let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return d / (Math.sqrt(na * nb) || 1); }
function placementGrid(placement, blackBottom) {           // 8x8 symbols in screen order
  const g = placement.split("/").map(row => row.replace(/\d/g, n => ".".repeat(+n)).split(""));
  return blackBottom ? g.reverse().map(r => r.reverse()) : g;
}
function gridToPlacement(g, blackBottom) {
  const rows = blackBottom ? g.map(r => [...r].reverse()).reverse() : g;
  return rows.map(r => r.join("").replace(/\.+/g, s => s.length)).join("/");
}
const occOf = placement => placementGrid(placement, false).flat().map(s => s === "." ? "0" : "1").join("");

/* Templates are kept per piece AND per square colour ("Q|L", "Q|D").
 * The start position has no light-square example of some pieces (e.g. a queen), so those
 * are learned during the game; until then any template of that piece is used. */
/* Starting position on screen: are the white pieces at the bottom or the top? */
function detectBlackBottom(feats) {
  const mean = f => f.reduce((a, x) => a + x, 0) / f.length;
  let top = 0, bottom = 0;
  for (let c = 0; c < 8; c++) for (const r of [0, 1]) { top += mean(feats[r * 8 + c]) - mean(feats[(r + 2) * 8 + c]); bottom += mean(feats[(7 - r) * 8 + c]) - mean(feats[(5 - r) * 8 + c]); }
  return top > bottom;                                   // brighter pieces on top = white at the top
}
function calibrate(feats, blackBottom, placement = START) {   // any known position, not only the start
  const g = placementGrid(placement, blackBottom), bg = {L: new Float32Array(N * N), D: new Float32Array(N * N)}, cnt = {L: 0, D: 0};
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    if (g[r][c] !== ".") continue;
    const k = sqKey(r, c), f = feats[r * 8 + c];
    for (let i = 0; i < f.length; i++) bg[k][i] += f[i]; cnt[k]++;
  }
  if (!cnt.L || !cnt.D) return {ok: false, msg: "Not enough empty squares to learn the board colours."};
  for (const k of "LD") for (let i = 0; i < N * N; i++) bg[k][i] /= cnt[k];
  const tpl = {}, n = {}; let maxEmpty = 0, minPiece = 1e9;
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const s = g[r][c], {v, e} = centred(feats[r * 8 + c], bg[sqKey(r, c)]);
    if (s === ".") { maxEmpty = Math.max(maxEmpty, e); continue; }
    minPiece = Math.min(minPiece, e);
    const k = s + "|" + sqKey(r, c);
    tpl[k] = tpl[k] || new Float32Array(N * N); n[k] = (n[k] || 0) + 1;
    for (let i = 0; i < v.length; i++) tpl[k][i] += v[i];
  }
  const ok = minPiece > maxEmpty * 1.3;
  const bgSq = new Array(64).fill(null);                // each empty square's own look, learned over time
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) if (g[r][c] === ".") bgSq[r * 8 + c] = Float32Array.from(feats[r * 8 + c]);
  return {ok, bg, bgSq, tpl, thr: (maxEmpty + minPiece) / 2, blackBottom,
          msg: ok ? "Calibrated" : "Pieces and empty squares look too alike. Is the blue square tight around the 64 squares?"};
}
function pieceScore(cal, v, sym, r, c) {               // similarity of a square to a piece
  const own = cal.tpl[sym + "|" + sqKey(r, c)];
  if (own) return cosine(v, own);
  const other = cal.tpl[sym + "|" + (sqKey(r, c) === "L" ? "D" : "L")];
  return other ? cosine(v, other) * 0.85 : 0;          // not seen on this colour yet: weaker evidence
}
const bgOf = (cal, i) => cal.bgSq[i] || cal.bg[sqKey(Math.floor(i / 8), i % 8)];
function learn(cal, feats, placement) {                // after a confirmed move: update templates + empty squares
  const g = placementGrid(placement, cal.blackBottom);
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const s = g[r][c], i = r * 8 + c;
    if (s === ".") {
      const f = feats[i], b = cal.bgSq[i];
      if (!b) cal.bgSq[i] = Float32Array.from(f); else for (let j = 0; j < b.length; j++) b[j] = b[j] * 0.7 + f[j] * 0.3;
      continue;
    }
    const {v} = centred(feats[i], cal.bg[sqKey(r, c)]), k = s + "|" + sqKey(r, c);
    if (!cal.tpl[k]) { cal.tpl[k] = v; continue; }
    const t = cal.tpl[k], norm = Math.sqrt(t.reduce((a, x) => a + x * x, 0)) / (Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1);
    for (let i = 0; i < t.length; i++) t[i] = t[i] * 0.85 + v[i] * norm * 0.15;
  }
}
/* One frame -> occupancy of all 64 squares (robust) + per-square vectors for piece scoring. */
function scan(feats, cal) {
  const prob = [], conf = [], vec = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const i = r * 8 + c, {e} = centred(feats[i], bgOf(cal, i)), {v} = centred(feats[i], cal.bg[sqKey(r, c)]);
    vec.push(v);
    const pr = 1 / (1 + Math.exp(-(e - cal.thr) / (cal.thr * 0.12)));   // chance the square holds a piece
    prob.push(pr); conf.push(Math.abs(pr - 0.5) * 2);
  }
  // board order (a8..h1) whatever the orientation
  const toBoard = a => cal.blackBottom ? [...a].reverse() : a;
  const p = toBoard(prob);
  return {occ: p.map(x => x > 0.5 ? "1" : "0").join(""), p, conf, vec, low: conf.filter(x => x < 0.3).length};
}
const occCost = (occ, p) => { let c = 0; for (let i = 0; i < 64; i++) c += Math.abs((occ[i] === "1" ? 1 : 0) - p[i]); return c; };
function classify(sc, cal) {                            // full position guess (for "Use screen position")
  const syms = "PNBRQKpnbrqk".split(""), g = [];
  for (let r = 0; r < 8; r++) { g.push([]); for (let c = 0; c < 8; c++) {
    const i = r * 8 + c, occupied = (cal.blackBottom ? sc.occ[63 - i] : sc.occ[i]) === "1";
    if (!occupied) { g[r].push("."); continue; }
    let best = "P", b = -2; for (const s of syms) { const k = pieceScore(cal, sc.vec[i], s, r, c); if (k > b) { b = k; best = s; } }
    g[r].push(best);
  }}
  return gridToPlacement(g, cal.blackBottom);
}
/* ---------- reading any position (mid-game) ----------
 * The neural network (recognizer.js) gives 13 probabilities per square. On top of that:
 * squares that look identical on screen (same piece, same square colour) must get the same
 * piece, each side has exactly one king, and pawns never stand on the first or last row. */
const LAB = "1KQRBNPkqrbnp";
function gridFromProbs(probs, feats) {
  const P = probs.map((p, i) => { const q = Array.from(p), r = Math.floor(i / 8);
    if (r === 0 || r === 7) q[6] = q[12] = 0;                       // no pawns on the edge rows
    return q; });
  const occ = P.map(q => q[0] < 0.5);
  // background of each square colour from the empty squares, to compare piece shapes
  const bg = {L: new Float32Array(N * N), D: new Float32Array(N * N)}, cnt = {L: 0, D: 0};
  P.forEach((q, i) => { if (occ[i]) return; const k = sqKey(Math.floor(i / 8), i % 8); feats[i].forEach((x, j) => bg[k][j] += x); cnt[k]++; });
  for (const k of "LD") if (cnt[k]) bg[k] = bg[k].map(x => x / cnt[k]);
  const vec = feats.map((f, i) => cnt.L && cnt.D ? centred(f, bg[sqKey(Math.floor(i / 8), i % 8)]).v : null);
  const g = new Array(64).fill(".");
  // piece colour from brightness: the pixels that differ from the empty square, split into a light and a dark group
  const tone = new Array(64).fill(null);
  if (vec[0]) for (let i = 0; i < 64; i++) if (occ[i]) {
    const f = feats[i], b = bg[sqKey(Math.floor(i / 8), i % 8)]; let s = 0, n = 0;
    for (let j = 0; j < f.length; j++) if (Math.abs(f[j] - b[j]) > 30) { s += f[j]; n++; }
    if (n > f.length * 0.08) tone[i] = s / n;
  }
  const tones = tone.filter(x => x != null).sort((a, b) => a - b); let side = null;
  if (tones.length >= 4) {                               // biggest gap in the sorted brightness = white/black split
    let gap = 0, cut = 0; for (let k = 1; k < tones.length; k++) if (tones[k] - tones[k - 1] > gap) { gap = tones[k] - tones[k - 1]; cut = (tones[k] + tones[k - 1]) / 2; }
    const lo = tones.filter(x => x < cut), hi = tones.filter(x => x >= cut);
    const spread = a => a.length > 1 ? a[a.length - 1] - a[0] : 0;
    if (lo.length && hi.length && gap > 25 && gap > 0.6 * Math.max(spread(lo), spread(hi))) side = i => tone[i] == null ? null : tone[i] >= cut ? "w" : "b";
  }
  const colourOk = (i, l) => !side || side(i) == null || (l < 7 ? "w" : "b") === side(i);
  // kings first: the most king-like square of each colour
  const kings = {};
  for (const [lab, idx] of [["K", 1], ["k", 7]]) {
    let best = -1, bp = -1; P.forEach((q, i) => { const v = q[idx] * (colourOk(i, idx) ? 1 : 0.05);
      if (occ[i] && !Object.values(kings).includes(i) && v > bp) { bp = v; best = i; } });
    if (best >= 0) { kings[lab] = best; g[best] = lab; }
  }
  // group look-alike squares (union-find), then label each group by its summed evidence,
  // most certain groups first, with a penalty for more pieces of a kind than a normal game has
  const par = [...Array(64).keys()], find = i => par[i] === i ? i : (par[i] = find(par[i]));
  const free = [...Array(64).keys()].filter(i => occ[i] && g[i] === ".");
  if (vec[0]) for (let a = 0; a < free.length; a++) for (let b = a + 1; b < free.length; b++) {
    const i = free[a], j = free[b];
    if (sqKey(Math.floor(i / 8), i % 8) === sqKey(Math.floor(j / 8), j % 8) && cosine(vec[i], vec[j]) > 0.95) par[find(i)] = find(j);
  }
  const groups = {}; free.forEach(i => (groups[find(i)] = groups[find(i)] || []).push(i));
  const ev = members => { const e = new Array(13).fill(-1e9);
    for (let l = 2; l < 13; l++) if (l !== 7) e[l] = members.reduce((a, i) => a + Math.log(P[i][l] + 1e-4) + (colourOk(i, l) ? 0 : -3), 0);
    return e; };
  const CAP = {Q: 1, R: 2, B: 2, N: 2, P: 8, q: 1, r: 2, b: 2, n: 2, p: 8}, used = {};
  const order = Object.values(groups).map(m => { const e = ev(m), s = [...e].sort((a, b) => b - a); return {m, e, margin: s[0] - s[1]}; })
    .sort((a, b) => b.margin - a.margin);
  for (const {m, e} of order) {
    let best = 2, bs = -1e18;
    for (let l = 2; l < 13; l++) { if (l === 7) continue;
      const over = Math.max(0, (used[LAB[l]] || 0) + m.length - CAP[LAB[l]]);
      const s = e[l] - 6 * over; if (s > bs) { bs = s; best = l; } }
    used[LAB[best]] = (used[LAB[best]] || 0) + m.length; m.forEach(i => g[i] = LAB[best]);
  }
  return [0, 1, 2, 3, 4, 5, 6, 7].map(r => g.slice(r * 8, r * 8 + 8));
}
/* Which side sits at the bottom? Pawns walk towards the enemy, so their rows give it away. */
function guessBlackBottom(g) {
  const rows = {w: [], b: []}, pawns = {w: [], b: []};
  g.forEach((row, r) => row.forEach(s => { if (s === ".") return; const c = s === s.toUpperCase() ? "w" : "b";
    rows[c].push(r); if (s.toLowerCase() === "p") pawns[c].push(r); }));
  const avg = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
  const use = pawns.w.length && pawns.b.length ? pawns : rows;
  return avg(use.w) < avg(use.b);                      // white higher up the screen = black at the bottom
}
function castlingFrom(placement) {
  const g = placementGrid(placement, false); let c = "";
  if (g[7][4] === "K") { if (g[7][7] === "R") c += "K"; if (g[7][0] === "R") c += "Q"; }
  if (g[0][4] === "k") { if (g[0][7] === "r") c += "k"; if (g[0][0] === "r") c += "q"; }
  return c || "-";
}
/* Last-move highlight: most sites tint the from and to squares of the last move. */
function edgeColours(src, reg) {                      // 12 small patches along each square's edges
  wctx.drawImage(src, reg.x, reg.y, reg.size, reg.size, 0, 0, 8 * G, 8 * G);
  const d = wctx.getImageData(0, 0, 8 * G, 8 * G).data, out = [];
  const patch = (x0, y0) => { const s = [0, 0, 0]; for (let y = y0; y < y0 + 2; y++) for (let x = x0; x < x0 + 2; x++) { const i = (y * 8 * G + x) * 4; s[0] += d[i]; s[1] += d[i + 1]; s[2] += d[i + 2]; } return s.map(v => v / 4); };
  const at = [Math.round(G * .3) - 1, Math.round(G * .5) - 1, Math.round(G * .7) - 1];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const X = c * G, Y = r * G, ps = [];
    for (const t of at) ps.push(patch(X + t, Y + 1), patch(X + t, Y + G - 3), patch(X + 1, Y + t), patch(X + G - 3, Y + t));
    out.push(ps);
  }
  return out;
}
function findLastMove(cols, g, blackBottom) {
  const med = {};
  for (const k of "LD") {                                // usual colour of each square colour
    const cs = cols.filter((_, i) => sqKey(Math.floor(i / 8), i % 8) === k).flat();
    med[k] = [0, 1, 2].map(j => cs.map(x => x[j]).sort((a, b) => a - b)[cs.length >> 1]);
  }
  const hi = [];                                         // tinted: almost all edge patches off-colour
  cols.forEach((ps, i) => { const m = med[sqKey(Math.floor(i / 8), i % 8)];
    if (ps.filter(p => Math.hypot(p[0] - m[0], p[1] - m[1], p[2] - m[2]) > 24).length >= 10) hi.push(i); });
  if (hi.length !== 2) return null;
  const cell = i => g[Math.floor(i / 8)][i % 8], full = hi.filter(i => cell(i) !== ".");
  if (full.length !== 1) return null;
  const to = full[0], from = hi.find(i => i !== to), p = cell(to);
  const name = i => { const r = Math.floor(i / 8), c = i % 8; return blackBottom ? FILES[7 - c] + (r + 1) : FILES[c] + (8 - r); };
  return {mover: p === p.toUpperCase() ? "w" : "b", piece: p.toLowerCase(), from: name(from), to: name(to)};
}
/* A position the engine can use: one king each, and the side that just moved is not in check. */
function usableFen(fen) {
  const c = new Chess(); if (!c.load(fen)) return null;
  const b = fen.split(" ")[0];
  if ((b.match(/K/g) || []).length !== 1 || (b.match(/k/g) || []).length !== 1) return null;
  const f = fen.split(" "); f[1] = f[1] === "w" ? "b" : "w"; f[3] = "-";
  const o = new Chess(); if (o.load(f.join(" ")) && o.in_check()) return null;
  return c;
}
/* Which legal move (or pair of moves) explains the new occupancy? Ties (promotions,
 * captures by two different pieces) are broken by how much the changed squares look
 * like the expected pieces. */
function matchMoves(game, sc, cal) {
  const before = game.fen().split(" ")[0], cands = [];
  const score = pl => {
    const g = placementGrid(pl, cal.blackBottom), g0 = placementGrid(before, cal.blackBottom); let s = 0;
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++)
      if (g[r][c] !== "." && g[r][c] !== g0[r][c]) s += pieceScore(cal, sc.vec[r * 8 + c], g[r][c], r, c);
    return s;
  };
  /* soft match: every square votes with its probability, so one blurry square can't block a move */
  const stay = occCost(occOf(before), sc.p), limit = Math.min(1.6, stay - 0.6);
  const consider = (moves, pl) => { const cost = occCost(occOf(pl), sc.p); if (cost >= limit) return;
    // promotions: a queen unless the picture clearly shows another piece
    const under = moves.some(m => m.promotion && m.promotion !== "q") ? 0.3 : 0;
    cands.push({moves, cost, s: score(pl) - under}); };
  for (const m of game.moves({verbose: true})) { game.move(m); consider([m], game.fen().split(" ")[0]); game.undo(); }
  if (!cands.length) for (const m of game.moves({verbose: true})) {
    game.move(m);
    for (const m2 of game.moves({verbose: true})) { game.move(m2); consider([m, m2], game.fen().split(" ")[0]); game.undo(); }
    game.undo();
  }
  if (!cands.length) return null;
  const best = Math.min(...cands.map(c => c.cost));
  const close = cands.filter(c => c.cost <= best + 0.35).sort((a, b) => a.moves.length - b.moves.length || b.s - a.s);
  return close[0].moves;
}

/* ================= board geometry (for explanations) ================= */
const sqName = (r, c) => FILES[c] + (8 - r);                // r = 0 is rank 8 (chess.js board())
const sqRC = s => [8 - +s[1], FILES.indexOf(s[0])];
function attacks(board, r, c) {                             // squares attacked by the piece on r,c
  const p = board[r][c]; if (!p) return [];
  const out = [], add = (rr, cc) => { if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) out.push([rr, cc]); };
  const ray = dirs => { for (const [dr, dc] of dirs) { let rr = r + dr, cc = c + dc;
    while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) { out.push([rr, cc]); if (board[rr][cc]) break; rr += dr; cc += dc; } } };
  if (p.type === "p") { const d = p.color === "w" ? -1 : 1; add(r + d, c - 1); add(r + d, c + 1); }
  else if (p.type === "n") [[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]].forEach(([a, b]) => add(r + a, c + b));
  else if (p.type === "k") for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { if (a || b) add(r + a, c + b); }
  else { const D = [[1,1],[1,-1],[-1,1],[-1,-1]], O = [[1,0],[-1,0],[0,1],[0,-1]];
         ray(p.type === "b" ? D : p.type === "r" ? O : D.concat(O)); }
  return out;
}
function attackers(board, r, c, color) {
  const out = [];
  for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) {
    const p = board[i][j]; if (!p || p.color !== color) continue;
    if (attacks(board, i, j).some(([a, b]) => a === r && b === c)) out.push({r: i, c: j, p});
  }
  return out;
}
const opp = col => col === "w" ? "b" : "w";
function inDanger(board, r, c) {                            // attacked and (undefended or attacked by cheaper piece)
  const p = board[r][c]; if (!p || p.type === "k") return false;
  const att = attackers(board, r, c, opp(p.color)); if (!att.length) return false;
  const def = attackers(board, r, c, p.color);
  return !def.length || att.some(a => VAL[a.p.type] < VAL[p.type]);
}

/* ================= explanations (only facts from the board and the engine line) ================= */
function fmtScore(cpOrMate, side) {          // side-to-move score -> text from that side's view
  if (cpOrMate.mate != null) return cpOrMate.mate > 0 ? `mate in ${cpOrMate.mate}` : `gets mated in ${-cpOrMate.mate}`;
  return (cpOrMate.cp >= 0 ? "+" : "") + (cpOrMate.cp / 100).toFixed(2);
}
function explainLine(fen, line, top, rank) {
  const c = new Chess(fen), me = c.turn(), b0 = c.board();
  const u = line.pv[0], mv = c.move({from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || "q"});
  if (!mv) return {san: u, bullets: ["(engine move not legal here)"], cont: []};
  const b1 = c.board(), [tr, tc] = sqRC(mv.to), [fr, fc] = sqRC(mv.from), piece = NAME[mv.piece];
  const why = [];
  if (c.in_checkmate()) why.push(["good", "Checkmate - the game ends here."]);
  else if (line.mate != null && line.mate > 0) why.push(["good", `Forces checkmate in ${line.mate} move${line.mate > 1 ? "s" : ""}.`]);
  if (line.mate != null && line.mate < 0) why.push(["bad", `Every move loses here: the opponent can force mate in ${-line.mate}.`]);
  if (mv.flags.includes("k") || mv.flags.includes("q")) why.push(["good", "Castles: the king gets safe and the rooks connect."]);
  if (mv.promotion) why.push(["good", `Promotes the pawn to a ${NAME[mv.promotion]}.`]);
  if (mv.captured) {
    const defenders = attackers(b0, tr, tc, opp(me)).filter(a => !(a.r === tr && a.c === tc));
    const gain = VAL[mv.captured] - VAL[mv.piece];
    const support = attackers(b1, tr, tc, me).filter(a => !(a.r === tr && a.c === tc));
    const onlyKing = defenders.length && defenders.every(d => b0[d.r][d.c].type === "k");
    if (!defenders.length) why.push(["good", `Takes a free ${NAME[mv.captured]} on ${mv.to} - nothing defends it.`]);
    else if (onlyKing && support.length) why.push(["good", `Takes the ${NAME[mv.captured]} on ${mv.to}, and the king can't take back because ${mv.to} is protected.`]);
    else if (gain > 0) why.push(["good", `Wins material: your ${piece} takes a ${NAME[mv.captured]} worth more.`]);
    else if (gain === 0) why.push(["", `Trades ${piece} for ${NAME[mv.captured]}.`]);
    else why.push(["", `Gives up the ${piece} for a ${NAME[mv.captured]} - the engine sees enough in return.`]);
  }
  if (c.in_check() && !c.in_checkmate()) why.push(["", "Gives check, so the opponent must answer it."]);
  // threats made by the moved piece
  const targets = attacks(b1, tr, tc).map(([r, cc]) => ({r, c: cc, p: b1[r][cc]}))
    .filter(t => t.p && t.p.color !== me && t.p.type !== "k" &&
      (VAL[t.p.type] > VAL[mv.promotion || mv.piece] || !attackers(b1, t.r, t.c, t.p.color).length));
  const kingHit = c.in_check();
  if (targets.length + (kingHit ? 1 : 0) >= 2) why.push(["good", `Fork: hits ${kingHit ? "the king and " : ""}${targets.map(t => `the ${NAME[t.p.type]} on ${sqName(t.r, t.c)}`).join(" and ")} at once.`]);
  else if (targets.length) why.push(["", `Attacks the ${NAME[targets[0].p.type]} on ${sqName(targets[0].r, targets[0].c)}.`]);
  // discovered attack: a piece behind the mover now hits something
  {
    for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) {
      const p = b1[i][j]; if (!p || p.color !== me || "bqr".indexOf(p.type) < 0 || (i === tr && j === tc)) continue;
      const before = attacks(b0, i, j).map(x => x.join()), now = attacks(b1, i, j);
      const fresh = now.filter(x => !before.includes(x.join()) && b1[x[0]][x[1]] && b1[x[0]][x[1]].color !== me && VAL[b1[x[0]][x[1]].type] >= 5);
      if (fresh.length) { why.push(["good", `Discovered attack: the ${NAME[p.type]} on ${sqName(i, j)} now hits the ${NAME[b1[fresh[0][0]][fresh[0][1]].type]}.`]); i = 8; break; }
    }
  }
  if (inDanger(b0, fr, fc) && !inDanger(b1, tr, tc)) why.push(["", `Saves the ${piece}: it was under attack on ${mv.from}.`]);
  // defends something that was hanging
  for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) {
    const p = b0[i][j]; if (!p || p.color !== me || (i === fr && j === fc)) continue;
    if (inDanger(b0, i, j) && !inDanger(b1, i, j)) { why.push(["", `Protects the ${NAME[p.type]} on ${sqName(i, j)}.`]); i = 8; break; }
  }
  const fullmove = +fen.split(" ")[5];
  if ((mv.piece === "n" || mv.piece === "b") && (fr === 7 || fr === 0) && fullmove <= 15) why.push(["", `Develops the ${piece} towards the centre.`]);
  if (["d4", "e4", "d5", "e5"].includes(mv.to) && mv.piece === "p") why.push(["", "Grabs space in the centre."]);
  else if (["c4", "f4", "c5", "f5"].includes(mv.to) && mv.piece === "p" && fullmove <= 12) why.push(["", "Fights for the centre."]);
  if ((mv.piece === "r" || mv.piece === "q") && fc !== tc && !b1.some(row => row[tc] && row[tc].type === "p"))
    why.push(["", `Puts the ${piece} on the open ${mv.to[0]}-file.`]);
  if (inDanger(b1, tr, tc) && !c.in_checkmate() && !(line.mate > 0)) why.push(["warn", `Note: the ${NAME[mv.promotion || mv.piece]} on ${mv.to} can be taken - the engine still likes the line that follows.`]);
  // engine comparison
  if (rank > 0 && top) {
    const a = top.mate != null ? (top.mate > 0 ? 10000 : -10000) : top.cp, b = line.mate != null ? (line.mate > 0 ? 10000 : -10000) : line.cp;
    const d = (a - b) / 100;
    why.push(["", d >= 5 ? "Clearly weaker than the top move." : d > 0.05 ? `About ${d.toFixed(2)} pawns weaker than the top move.` : "About as good as the top move."]);
  }
  if (!why.length) why.push(["", "A quiet improving move: no immediate tactic, the engine prefers it after calculating the replies."]);
  const cont = [], cc = new Chess(c.fen());
  for (const x of line.pv.slice(1, 7)) { const m = cc.move({from: x.slice(0, 2), to: x.slice(2, 4), promotion: x[4]}); if (!m) break; cont.push(m.san); }
  return {san: mv.san, from: mv.from, to: mv.to, bullets: why, cont};
}
function positionNotes(fen) {
  const c = new Chess(fen), b = c.board(), me = c.turn(), notes = [];
  if (c.in_check()) notes.push("You are in check.");
  for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) {
    const p = b[i][j];
    if (p && p.color === me && inDanger(b, i, j)) notes.push(`Your ${NAME[p.type]} on ${sqName(i, j)} is under attack.`);
  }
  return notes.slice(0, 3);
}

/* ================= engine ================= */
class Engine {
  constructor(onInfo) {
    this.onInfo = onInfo; this.busy = false; this.next = null; this.cur = null; this.lines = [];
    try { this.w = new Worker("stockfish.js"); } catch (e) { this.err = e; return; }
    this.w.onmessage = e => this.line(String(e.data));
    this.post("uci"); this.post("setoption name Hash value 64"); this.post("isready");
  }
  post(s) { this.w && this.w.postMessage(s); }
  line(s) {
    if (s.startsWith("info") && this.cur && s.includes(" pv ")) {
      const t = s.split(" "), at = k => t.indexOf(k);
      const mpv = at("multipv") > 0 ? +t[at("multipv") + 1] : 1, sc = at("score");
      if (t[sc + 3] === "lowerbound" || t[sc + 3] === "upperbound") return;
      const kind = t[sc + 1], val = +t[sc + 2], depth = +t[at("depth") + 1];
      this.lines[mpv - 1] = {depth, cp: kind === "cp" ? val : null, mate: kind === "mate" ? val : null, pv: (() => { const v = t.slice(at("pv") + 1), k = v.findIndex(x => !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(x)); return k < 0 ? v : v.slice(0, k); })()};
      this.onInfo && this.onInfo(this.cur, this.lines.filter(Boolean));
    } else if (s.startsWith("bestmove")) {
      const done = this.cur; this.cur = null; this.busy = false;
      if (done && !done.stopped && done.cb) done.cb(this.lines.filter(Boolean), s.split(" ")[1]);
      this.start();
    }
  }
  analyse(fen, opt, cb) {
    this.next = {fen, ms: opt.ms || 1000, multipv: opt.multipv || 1, cb, live: !!opt.live, keep: !!opt.keep};
    if (this.busy) { if (this.cur) this.cur.stopped = !this.cur.keep; this.post("stop"); } else this.start();
  }
  analyseKeep(fen, opt) { return new Promise(res => this.analyse(fen, {...opt, keep: true}, (l, b) => res({lines: l, best: b}))); }
  start() {
    if (!this.next || this.busy || !this.w) return;
    this.cur = this.next; this.next = null; this.busy = true; this.lines = [];
    this.post("setoption name MultiPV value " + this.cur.multipv);
    this.post("position fen " + this.cur.fen);
    this.post("go movetime " + this.cur.ms);
  }
  stop() { this.next = null; if (this.busy) { if (this.cur) this.cur.stopped = true; this.post("stop"); } }
}

/* ================= review maths (same formulas as the desktop app) ================= */
const winPct = cp => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
const capped = (cp, mate) => mate != null ? (mate > 0 ? 1000 : -1000) : Math.max(-1000, Math.min(1000, cp || 0));
const moveAcc = d => Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * Math.max(0, d)) - 3.1669));
function whitePov(line, fen) { if (!line) return {cp: 0, mate: null};
  const s = fen.split(" ")[1] === "w" ? 1 : -1;
  return {cp: line.cp == null ? null : line.cp * s, mate: line.mate == null ? null : line.mate * s}; }
function terminalEval(ch) { if (ch.in_checkmate()) return {cp: ch.turn() === "w" ? -1000 : 1000, mate: null};
  if (ch.in_draw() || ch.in_stalemate()) return {cp: 0, mate: null}; return null; }
function reviewFromEvals(sans, ucis, fens, evals, bests) {
  const mk = () => ({acc: [], loss: [], c: {inaccuracy: 0, mistake: 0, blunder: 0}});
  const moves = [], side = {w: mk(), b: mk()};
  for (let i = 1; i < evals.length; i++) {
    const mover = fens[i - 1].split(" ")[1], s = mover === "w" ? 1 : -1;
    const bc = capped(evals[i - 1].cp, evals[i - 1].mate) * s, ac = capped(evals[i].cp, evals[i].mate) * s;
    const drop = Math.max(0, winPct(bc) - winPct(ac)), loss = Math.max(0, bc - ac);
    let label = bests[i - 1] === ucis[i - 1] ? "best" : drop >= 30 ? "blunder" : drop >= 20 ? "mistake" : drop >= 10 ? "inaccuracy" : "good";
    const hadMate = evals[i - 1].mate != null && (evals[i - 1].mate > 0) === (mover === "w");
    const keeps = evals[i].mate != null && (evals[i].mate > 0) === (mover === "w");
    if (hadMate && !keeps && ac < 1000 && ["best", "good", "inaccuracy"].includes(label)) label = "mistake";
    side[mover].acc.push(moveAcc(drop)); side[mover].loss.push(loss);
    if (side[mover].c[label] != null) side[mover].c[label]++;
    moves.push({ply: i, san: sans[i - 1], label, loss, mover});
  }
  const avg = x => x.length ? x.reduce((p, q) => p + q, 0) / x.length : null;
  for (const k of "wb") { side[k].accuracy = avg(side[k].acc); side[k].acpl = avg(side[k].loss); }
  return {moves, side};
}

/* ================= state ================= */
const S = {stream: null, video: document.createElement("video"), frame: document.createElement("canvas"),
  region: store.get("region", null), cal: null, game: new Chess(), blackBottom: store.get("blackBottom", false), myColor: store.get("myColor", "w"),
  lastOcc: null, same: 0, stableOcc: null, tracking: false, training: false, finished: false, lines: [],
  timer: null, step: 1, tab: "why", lastScan: null, mismatch: 0};
S.video.muted = true; S.video.playsInline = true;
const fctx = S.frame.getContext("2d", {willReadFrequently: true});
const engine = new Engine((req, lines) => { if (req.live) { S.lines = lines; renderEngine(); } });

function setStatus(t, kind) { const el = $("status"); el.textContent = t; el.dataset.kind = kind || ""; }
function setStep(n) { S.step = n; document.querySelectorAll(".step").forEach(e => e.classList.toggle("on", +e.dataset.step <= n)); renderPills(); }
function renderFold() {                                  // once calibrated and playing, hide the board-area tools
  const fold = !!S.cal && S.step >= 3 && !S.showArea, st = document.querySelector('.step[data-step="2"]');
  st.classList.toggle("folded", fold); $("btnArea").hidden = !(S.cal && S.step >= 3); $("btnArea").textContent = fold ? "Show board area" : "Hide";
}
function renderPills() { renderFold();
  $("pillShare").dataset.on = !!S.stream; $("pillCal").dataset.on = !!S.cal; $("pillTrack").dataset.on = S.tracking && !S.finished;
  $("pillEngine").dataset.on = S.training;
}

/* ================= capture ================= */
async function share() {
  if (!navigator.mediaDevices?.getDisplayMedia) { setStatus("This browser can't share the screen. Use Chrome, Edge or Firefox on a computer.", "bad"); return; }
  try { S.stream = await navigator.mediaDevices.getDisplayMedia({video: {frameRate: 10, cursor: "never"}, audio: false}); }
  catch (e) { setStatus("Screen sharing was cancelled (" + e.name + ").", "bad"); return; }
  S.video.srcObject = S.stream; await S.video.play();
  S.stream.getVideoTracks()[0].addEventListener("ended", stopShare);
  $("btnShare").textContent = "Stop sharing"; $("previewWrap").classList.add("live");
  setStep(2);
  setStatus(S.region ? "Board area remembered. Press Calibrate (any position works, the start or mid-game)." : "Drag a square around the board in the preview.");
  clearInterval(S.timer); S.timer = setInterval(() => tick(), 250); renderPills();
}
function stopShare() {
  S.stream?.getTracks().forEach(t => t.stop()); S.stream = null; clearInterval(S.timer);
  $("btnShare").textContent = "Share screen"; $("previewWrap").classList.remove("live"); setStatus("Not sharing."); renderPills();
}
function grabFrame(src) {
  const w = src.videoWidth || src.width, h = src.videoHeight || src.height;
  if (!w || !h) return false;
  if (S.frame.width !== w || S.frame.height !== h) { S.frame.width = w; S.frame.height = h; }
  fctx.drawImage(src, 0, 0); return true;
}
function tick(src) {
  if (!grabFrame(src instanceof HTMLCanvasElement ? src : S.video)) return;
  if (!S.region || !S.cal) { drawPreview(); return; }
  const feats = squareFeatures(S.frame, S.region), sc = scan(feats, S.cal);
  S.lastScan = sc; S.lastFeats = feats; drawPreview();
  if (!S.tracking || S.finished) return;
  if (sc.occ === S.lastOcc) S.same++; else { S.lastOcc = sc.occ; S.same = 1; }
  $("recog").textContent = (S.same < 3 ? "Reading…" : "Board read OK") + (sc.low ? ` · ${sc.low} blurry square${sc.low > 1 ? "s" : ""}` : "");
  if (S.same >= 3 && sc.occ !== S.stableOcc) observe(sc);
}

/* ================= moves ================= */
const pl = () => S.game.fen().split(" ")[0];
function observe(sc) {
  if (occCost(occOf(pl()), sc.p) < 0.6) { S.stableOcc = sc.occ; S.mismatch = 0; return; }   // nothing moved (a capture changes 1 square)
  let ms = matchMoves(S.game, sc, S.cal);
  if ((!ms || ms.length > 1) && S.turnGuessed && !S.game.history().length) {   // side to move was a guess: try the other side
    const f = S.game.fen().split(" "); f[1] = f[1] === "w" ? "b" : "w"; f[3] = "-";
    const c = usableFen(f.join(" ")), m2 = c && matchMoves(c, sc, S.cal);
    if (m2 && (!ms || m2.length === 1)) { S.game = c; ms = m2; S.turnGuessed = false; }
  }
  if (!ms) { const fix = repairPromotion(sc); if (fix) { S.game = fix.game; ms = fix.moves; setStatus("Corrected an earlier promotion.", "ok"); } }
  if (!ms) {
    if (occCost(occOf(START), sc.p) < 1.2 && S.game.history().length) { newGame(); setStatus("Pieces back on the starting squares: new game started."); S.stableOcc = sc.occ; return; }
    if (++S.mismatch === 1) setStatus("This change isn't a legal move from the current position. Undo, or use 'Read position from screen'.", "bad");
    return;
  }
  S.stableOcc = sc.occ; S.mismatch = 0; if (S.game.history().length) S.turnGuessed = false;
  for (const m of ms) S.game.move(m);
  learn(S.cal, S.lastFeats, pl());
  S.lastMove = ms[ms.length - 1]; S.lines = [];
  setStatus("Played " + ms.map(m => m.san).join(", ") + (S.game.game_over() ? " - game over" : ""), "ok");
  saveCurrent(); renderAll(); analyseLive();
}
/* A later move only makes sense if an earlier promotion was a different piece: rebuild with it. */
function repairPromotion(sc) {
  const hist = S.game.history({verbose: true}), start = S.game.header().FEN || new Chess().fen();
  for (let k = hist.length - 1; k >= Math.max(0, hist.length - 16); k--) {
    if (!hist[k].promotion) continue;
    for (const alt of "qrbn") {
      if (alt === hist[k].promotion) continue;
      const c = new Chess(); c.load(start); let ok = true;
      for (let i = 0; i < hist.length && ok; i++)
        ok = !!c.move({from: hist[i].from, to: hist[i].to, promotion: i === k ? alt : hist[i].promotion});
      if (!ok) continue;
      const ms = matchMoves(c, sc, S.cal);
      if (ms) return {game: c, moves: ms};
    }
  }
  return null;
}
function setMyColor(col) {
  S.myColor = col; store.set("myColor", col);
  document.querySelectorAll("[data-color]").forEach(b => b.setAttribute("aria-checked", b.dataset.color === col));
  renderAll();
}
const myTurn = () => S.game.turn() === S.myColor;
const me = () => S.myColor === "w" ? "White" : "Black";
function analyseLive() {
  if (!S.training || S.finished || S.game.game_over() || !usableFen(S.game.fen())) { engine.stop(); S.lines = []; renderEngine(); return; }
  S.lines = []; renderEngine();
  engine.analyse(S.game.fen(), {ms: +$("think").value * 1000, multipv: +$("mpv").value, live: true}, null);
}

/* ================= rendering ================= */
function drawPreview() {
  const pc = $("preview"), ctx = pc.getContext("2d");
  if (!S.frame.width) return;
  const sc = Math.min(pc.clientWidth / S.frame.width, 1) || 1;
  const w = Math.round(S.frame.width * sc), h = Math.round(S.frame.height * sc);
  if (pc.width !== w || pc.height !== h) { pc.width = w; pc.height = h; }
  S.scale = sc;
  ctx.drawImage(S.frame, 0, 0, pc.width, pc.height);
  const r = S.drag || S.region; if (!r) return;
  const x = r.x * sc, y = r.y * sc, s = r.size * sc, q = s / 8;
  ctx.fillStyle = "rgba(0,0,0,.35)";
  ctx.fillRect(0, 0, pc.width, y); ctx.fillRect(0, y + s, pc.width, pc.height); ctx.fillRect(0, y, x, s); ctx.fillRect(x + s, y, pc.width, s);
  ctx.lineWidth = 2; ctx.strokeStyle = "#5b8cff"; ctx.strokeRect(x, y, s, s);
  ctx.strokeStyle = "rgba(91,140,255,.35)"; ctx.lineWidth = 1;
  for (let i = 1; i < 8; i++) { ctx.beginPath(); ctx.moveTo(x + i * q, y); ctx.lineTo(x + i * q, y + s); ctx.moveTo(x, y + i * q); ctx.lineTo(x + s, y + i * q); ctx.stroke(); }
  drawZoom(r);
}
function drawZoom(r) {                                 // square close-up of the selected area
  const z = $("zoom"), ctx = z.getContext("2d"), n = z.width = z.height = 320, q = n / 8;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(S.frame, r.x, r.y, r.size, r.size, 0, 0, n, n);
  ctx.strokeStyle = "rgba(91,140,255,.8)"; ctx.lineWidth = 1;
  for (let i = 0; i <= 8; i++) { ctx.beginPath(); ctx.moveTo(i * q, 0); ctx.lineTo(i * q, n); ctx.moveTo(0, i * q); ctx.lineTo(n, i * q); ctx.stroke(); }
  if (S.lastScan && $("debug").checked && !S.drag) S.lastScan.conf.forEach((c, i) => {
    if (c < 0.3) { ctx.fillStyle = "rgba(255,90,90,.45)"; ctx.fillRect((i % 8) * q, Math.floor(i / 8) * q, q, q); }
  });
  $("zoomWrap").classList.add("live");
}
const ARROW_COL = ["#5b8cff", "#34d399", "#fbbf24"];
const reviewing = () => !!(S.rv && S.finished && S.tab === "review");
function renderBoard() {
  const R = reviewing(), u = R && S.rvPly > 0 ? S.rv.ucis[S.rvPly - 1] : null;
  const g = placementGrid(R ? S.rv.fens[S.rvPly].split(" ")[0] : pl(), S.blackBottom), lm = R ? (u && {from: u.slice(0, 2), to: u.slice(2, 4)}) : S.lastMove; let h = "";
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const file = FILES[S.blackBottom ? 7 - c : c], rank = S.blackBottom ? r + 1 : 8 - r, sq = file + rank, p = g[r][c];
    const cls = ["sq", isLight(r, c) ? "l" : "d", lm && (lm.from === sq || lm.to === sq) ? "lm" : ""].join(" ");
    h += `<div class="${cls}">` + (c === 0 ? `<i class="rk">${rank}</i>` : "") + (r === 7 ? `<i class="fl">${file}</i>` : "") +
      (p === "." ? "" : `<span class="pc ${p === p.toUpperCase() ? "w" : "b"}">${GLYPH[p.toLowerCase()]}</span>`) + "</div>";
  }
  $("board").innerHTML = h; renderArrows();
}
function sqXY(s) { const f = FILES.indexOf(s[0]), r = +s[1] - 1; return S.blackBottom ? [7 - f + .5, r + .5] : [f + .5, 7 - r + .5]; }
function renderArrows() {
  const svg = $("arrows");
  if (reviewing()) { svg.innerHTML = reviewArrows(); return; }
  if (!S.training || !S.lines.length || !myTurn()) { svg.innerHTML = ""; return; }
  let h = ""; const seen = new Set();
  S.lines.slice(0, 3).forEach((l, i) => {
    const u = l.pv[0]; if (!u || seen.has(u.slice(0, 4))) return; seen.add(u.slice(0, 4));
    const [x1, y1] = sqXY(u.slice(0, 2)), [x2, y2] = sqXY(u.slice(2, 4)), len = Math.hypot(x2 - x1, y2 - y1);
    const ex = x2 - (x2 - x1) / len * .32, ey = y2 - (y2 - y1) / len * .32, w = [.2, .14, .12][i];
    h += `<g opacity="${[.92, .8, .75][i]}"><line x1="${x1}" y1="${y1}" x2="${ex}" y2="${ey}" stroke="${ARROW_COL[i]}" stroke-width="${w}" stroke-linecap="round"/>` +
      `<polygon points="${arrowHead(x1, y1, x2, y2, w)}" fill="${ARROW_COL[i]}"/>` +
      `<circle cx="${x1}" cy="${y1}" r=".16" fill="${ARROW_COL[i]}"/><text x="${x1}" y="${y1 + .06}" text-anchor="middle" font-size=".2" font-weight="700" fill="#0b0d12">${i + 1}</text></g>`;
  });
  svg.innerHTML = h;
}
function arrowHead(x1, y1, x2, y2, w) {
  const a = Math.atan2(y2 - y1, x2 - x1), L = .38, W = w * 1.9;
  const bx = x2 - Math.cos(a) * L, by = y2 - Math.sin(a) * L;
  return [[x2, y2], [bx + Math.sin(a) * W, by - Math.cos(a) * W], [bx - Math.sin(a) * W, by + Math.cos(a) * W]].map(p => p.join(",")).join(" ");
}
function renderEvalBar() {
  const bar = $("evalFill"), txt = $("evalTxt");
  if (reviewing()) { const w = S.rv.evals[S.rvPly]; $("evalbar").classList.remove("idle");
    const pct = winPct(capped(w.cp, w.mate)), mine = S.myColor === "w" ? pct : 100 - pct; bar.style.height = mine + "%"; bar.dataset.side = S.myColor;
    const v = S.myColor === "w" ? w : {cp: w.cp == null ? null : -w.cp, mate: w.mate == null ? null : -w.mate};
    txt.textContent = v.mate != null ? (v.mate > 0 ? "M" : v.mate < 0 ? "-M" : "#") + Math.abs(v.mate || 0) : (v.cp >= 0 ? "+" : "") + (v.cp / 100).toFixed(1); return; }
  if (!S.training || !S.lines.length) { bar.style.height = "50%"; txt.textContent = ""; $("evalbar").classList.add("idle"); return; }
  $("evalbar").classList.remove("idle");
  const w = whitePov(S.lines[0], S.game.fen()), cp = capped(w.cp, w.mate), pct = winPct(cp);
  const mine = S.myColor === "w" ? pct : 100 - pct;            // my side fills from the bottom
  bar.style.height = mine + "%"; bar.dataset.side = S.myColor;
  const v = S.myColor === "w" ? w : {cp: w.cp == null ? null : -w.cp, mate: w.mate == null ? null : -w.mate};
  txt.textContent = v.mate != null ? (v.mate > 0 ? "M" : "-M") + Math.abs(v.mate) : (v.cp >= 0 ? "+" : "") + (v.cp / 100).toFixed(1);
}
function renderEngine() {
  renderArrows(); renderEvalBar();
  const el = $("why");
  if (!S.training) {
    el.innerHTML = `<div class="empty"><div class="big">♞</div><p><b>Suggestions are off.</b></p>
      <p class="muted">Turn on <b>Training board</b> above for a game against a bot, the demo or your own analysis.
      Playing a person online? Play normally and press <b>End game &amp; review</b> afterwards.</p></div>`; return;
  }
  if (S.game.game_over()) { el.innerHTML = `<div class="empty"><p><b>Game over.</b></p><p class="muted">Press “End game &amp; review” to see every move rated.</p></div>`; return; }
  if (!myTurn()) { el.innerHTML = `<div class="empty"><div class="big">⏳</div><p><b>Opponent's move</b></p>
      <p class="muted">You play ${me()}. Your suggestions appear as soon as ${S.myColor === "w" ? "Black" : "White"} moves.</p></div>`; return; }
  if (!S.lines.length) { el.innerHTML = `<div class="empty"><div class="spin"></div><p class="muted">Stockfish is thinking…</p></div>`; return; }
  const fen = S.game.fen(), top = S.lines[0];
  const notes = positionNotes(fen), key = fen + S.lines.slice(0, 3).map(l => l.pv[0]).join();
  el.classList.toggle("still", key === S.cardKey); S.cardKey = key;     // animate only when the moves change
  el.innerHTML = `<p class="muted small">Your move (${me()}) · depth ${top.depth}</p>` +
    (notes.length ? `<div class="note">${notes.map(esc).join("<br>")}</div>` : "") +
    S.lines.slice(0, 3).map((l, i) => {
      const x = explainLine(fen, l, top, i);
      return `<article class="card" style="--c:${ARROW_COL[i]}"><header><span class="rank">${i + 1}</span><b class="san">${esc(x.san)}</b>
        <span class="score">${esc(fmtScore(l))}</span></header><ul>${x.bullets.map(([k, t]) => `<li class="${k}">${esc(t)}</li>`).join("")}</ul>
        ${x.cont.length ? `<p class="cont"><span class="muted">Then</span> ${esc(x.cont.join(" "))}</p>` : ""}</article>`;
    }).join("") + `<p class="muted small">Scores are from your side: + is good for you.</p>`;
}
function renderMoves() {
  if (reviewing()) {
    const sym = {inaccuracy: "?!", mistake: "?", blunder: "??"}; let t = `<span class="mv rvj${S.rvPly === 0 ? " cur" : ""}" data-ply="0">Start</span>`;
    S.rv.moves.forEach(m => { t += `<span class="mv rvj ${m.label}${S.rvPly === m.ply ? " cur" : ""}" data-ply="${m.ply}">${m.mover === "w" ? `<i>${Math.ceil(m.ply / 2)}.</i>` : ""}${esc(m.san)}${sym[m.label] || ""}</span>`; });
    $("moves").innerHTML = t; $("moves").querySelector(".cur")?.scrollIntoView({block: "nearest", inline: "center"});
    $("legend").innerHTML = `· <b style="color:#5b8cff">1</b> <b style="color:#34d399">2</b> <b style="color:#fbbf24">3</b> best options for the move, <b style="color:#f87171">red</b> the reply that punishes it`;
    const n = S.rv.moves.length; $("turnTxt").textContent = S.rvPly ? `Move ${S.rvPly} of ${n}` : `Start · ${n} moves`; return;
  }
  $("legend").innerHTML = `· arrows: <b style="color:#5b8cff">1</b> best, <b style="color:#34d399">2</b>, <b style="color:#fbbf24">3</b>`;
  const h = S.game.history(); let t = "";
  for (let i = 0; i < h.length; i += 2)
    t += `<span class="mv"><i>${i / 2 + 1}.</i>${esc(h[i])}${h[i + 1] ? " " + esc(h[i + 1]) : ""}</span>`;
  $("moves").innerHTML = t || `<span class="muted">Moves appear here as you play.</span>`;
  $("moves").scrollLeft = 1e9;
  $("fen").value = S.game.fen();
  $("turnTxt").textContent = S.game.game_over() ? "Game over" : (S.game.turn() === "w" ? "White" : "Black") + " to move";
}
function renderAll() { renderBoard(); renderMoves(); renderEngine(); renderSaved(); renderPills(); }
function showTab(t) { S.tab = t; document.querySelectorAll("[data-tab]").forEach(b => b.classList.toggle("on", b.dataset.tab === t));
  document.querySelectorAll(".panel").forEach(p => p.hidden = p.id !== "panel-" + t); renderBoard(); renderMoves(); renderEvalBar(); }

/* ================= game controls ================= */
function newGame() {
  S.game = new Chess(); S.turnGuessed = false; S.rv = null; S.finished = false; S.lastMove = null; S.lines = [];
  S.stableOcc = occOf(START); S.gameId = Date.now(); S.tracking = true; S.mismatch = 0;
  engine.stop(); $("review").innerHTML = ""; setStep(3);
  setStatus(S.cal ? "New game - make your moves on the board." : "New game. Calibrate first so moves can be read.");
  renderAll(); analyseLive();
}
function readScreenPosition() { calibrateNow(true); }
function loadFen() {
  const c = new Chess(); if (!c.load($("fen").value.trim())) { setStatus("That FEN is not valid.", "bad"); return; }
  S.game = c; S.finished = false; S.stableOcc = occOf(pl()); S.lastMove = null; S.tracking = true; renderAll(); analyseLive();
}
function undo() { if (S.game.undo()) { S.stableOcc = occOf(pl()); S.lastMove = null; S.mismatch = 0; renderAll(); analyseLive(); } }
/* Calibrate from whatever is on the screen: the starting position or any position mid-game. */
async function calibrateNow(forceRead) {
  if (!S.region || !S.frame.width) { setStatus("Share the screen and select the board first.", "bad"); return; }
  if (S.reading) return;
  const feats = squareFeatures(S.frame, S.region), cols = edgeColours(S.frame, S.region);
  S.reading = true; $("btnCal").disabled = true; setStatus("Reading the pieces on the board…");
  let probs = null;
  try { probs = await Recognizer.recognise(S.frame, S.region); } catch (e) { console.warn(e); }
  S.reading = false; $("btnCal").disabled = false;
  const startOcc = [0, 1, 2, 3, 4, 5, 6, 7].map(r => r < 2 || r > 5 ? "11111111" : "00000000").join("");
  const occ = probs ? probs.map(q => q[0] < 0.5 ? "1" : "0").join("") : null;
  const atStart = occ && [...occ].filter((x, i) => x !== startOcc[i]).length <= 1;
  if (!forceRead && (!probs || atStart)) {                       // starting position: the original, exact path
    if (!$("flip").dataset.manual) { S.blackBottom = detectBlackBottom(feats); $("flip").checked = S.blackBottom; store.set("blackBottom", S.blackBottom); }
    S.cal = calibrate(feats, S.blackBottom);
    if (!S.cal.ok) { setStatus(probs ? S.cal.msg : "The piece reader could not load, so only the starting position works right now. " + S.cal.msg, "bad"); S.cal = null; renderPills(); return; }
    setMyColor(S.blackBottom ? "b" : "w");
    newGame(); setStatus(`Calibrated. You play ${me()} (the pieces at the bottom) - change it under “I play” if not.`, "ok");
    return;
  }
  if (!probs) { setStatus("The piece reader could not load (check your connection and refresh). Until then, calibrate from the starting position.", "bad"); return; }
  const g = gridFromProbs(probs, feats);
  const bb = $("flip").dataset.manual ? S.blackBottom : guessBlackBottom(g);
  S.blackBottom = bb; $("flip").checked = bb; store.set("blackBottom", bb);
  const placement = gridToPlacement(g, bb);
  const cal = calibrate(feats, bb, placement);
  if (!cal.ok) { setStatus(cal.msg, "bad"); renderPills(); return; }
  S.cal = cal; S.calFeats = feats;
  setMyColor(bb ? "b" : "w");
  // whose move? The last-move highlight says who just moved; otherwise assume it's yours.
  const lm = findLastMove(cols, g, bb);
  let turn = lm ? (lm.mover === "w" ? "b" : "w") : S.myColor, ep = "-";
  if (lm && lm.piece === "p" && lm.from[0] === lm.to[0] && Math.abs(+lm.from[1] - +lm.to[1]) === 2) ep = lm.from[0] + (+lm.from[1] + +lm.to[1]) / 2;
  let c = usableFen(`${placement} ${turn} ${castlingFrom(placement)} ${ep} 0 1`);
  if (!c) { turn = turn === "w" ? "b" : "w"; c = usableFen(`${placement} ${turn} ${castlingFrom(placement)} - 0 1`); }
  startFromPosition(c || new Chess(`${placement} ${turn} - - 0 1`), {guessedTurn: !lm});
  const who = turn === "w" ? "White" : "Black";
  if (!c) setStatus("Read the board, but the position isn't legal yet (check the kings). Click a square on the big board to fix a piece.", "bad");
  else setStatus(`Read the position from the screen. You play ${me()}. ${who} to move` +
    (lm ? " (from the last-move highlight)." : " (a guess: if it's the other side's move, just play on and it corrects itself).") +
    " A piece wrong? Click its square on the big board.", "ok");
}
function startFromPosition(c, {guessedTurn = false} = {}) {
  S.game = c; S.finished = false; S.lastMove = null; S.lines = []; S.mismatch = 0; S.turnGuessed = guessedTurn; S.rv = null;
  S.stableOcc = occOf(pl()); S.gameId = Date.now(); S.tracking = true;
  engine.stop(); $("review").innerHTML = ""; setStep(3); renderAll(); analyseLive();
}

/* ---------- fixing a misread square by clicking the big board ---------- */
function screenToSquare(r, c) { return S.blackBottom ? FILES[7 - c] + (r + 1) : FILES[c] + (8 - r); }
function openPicker(r, c, el) {
  closePicker();
  const sq = screenToSquare(r, c), box = document.createElement("div"); box.id = "picker";
  box.innerHTML = `<div class="muted small">Piece on ${sq}</div>` + ["KQRBNP", "kqrbnp"].map(set =>
    `<div class="prow">${[...set].map(p => `<button data-p="${p}" class="pk ${p === p.toUpperCase() ? "w" : "b"}" title="${p === p.toUpperCase() ? "White" : "Black"} ${NAME[p.toLowerCase()]}">${GLYPH[p.toLowerCase()]}</button>`).join("")}</div>`).join("") +
    `<div class="prow"><button data-p="." class="ghost wide">Empty</button></div>`;
  box.onclick = e => { const b = e.target.closest("[data-p]"); if (b) { setSquare(r, c, b.dataset.p); closePicker(); } };
  el.closest(".boardwrap").appendChild(box);
  const q = el.offsetWidth; box.style.left = Math.min(c * q, el.closest(".boardwrap").offsetWidth - 190) + "px"; box.style.top = (r < 5 ? (r + 1) * q : Math.max(0, r * q - 150)) + "px";
}
function closePicker() { $("picker")?.remove(); }
function setSquare(r, c, p) {
  const g = placementGrid(pl(), S.blackBottom), was = g[r][c]; g[r][c] = p; let also = 0;
  if (S.cal && S.lastFeats && p !== "." && was !== "." && !"kK".includes(p)) {   // same wrong piece elsewhere that looks identical: fix it too
    const vi = centred(S.lastFeats[r * 8 + c], S.cal.bg[sqKey(r, c)]).v;
    for (let rr = 0; rr < 8; rr++) for (let cc = 0; cc < 8; cc++) {
      if ((rr === r && cc === c) || g[rr][cc] !== was || sqKey(rr, cc) !== sqKey(r, c)) continue;
      if (cosine(vi, centred(S.lastFeats[rr * 8 + cc], S.cal.bg[sqKey(rr, cc)]).v) > 0.93) { g[rr][cc] = p; also++; }
    }
  }
  const placement = gridToPlacement(g, S.blackBottom), f = S.game.fen().split(" ");
  const keep = f[2] === "-" ? "" : f[2], now = castlingFrom(placement);
  const cast = [...keep].filter(x => now.includes(x)).join("") || (S.game.history().length ? "-" : now);
  let c2 = usableFen(`${placement} ${f[1]} ${cast} - 0 1`);
  if (!c2) c2 = usableFen(`${placement} ${f[1] === "w" ? "b" : "w"} ${cast} - 0 1`);
  if (S.cal && S.lastFeats && p !== ".") {                      // remember what this piece looks like
    const {v} = centred(S.lastFeats[r * 8 + c], S.cal.bg[sqKey(r, c)]); S.cal.tpl[p + "|" + sqKey(r, c)] = v;
  }
  if (!c2) { const x = new Chess(); x.load(`${placement} ${f[1]} - - 0 1`); S.game = x; S.stableOcc = occOf(pl()); renderAll(); engine.stop();
    setStatus("Fixed. The position still isn't legal (each side needs exactly one king, and the side that just moved can't be in check).", "bad"); return; }
  startFromPosition(c2, {guessedTurn: S.turnGuessed});
  setStatus(also ? `Fixed, plus ${also} more square${also > 1 ? "s" : ""} with the same piece.` : "Square fixed.", "ok");
}

/* ================= review & saved games ================= */
async function endAndReview() {
  if (!S.game.history().length) { setStatus("No moves to review yet.", "bad"); return; }
  S.rv = null; S.finished = true; S.training = false; $("training").checked = false; engine.stop(); renderAll(); showTab("review");
  const hist = S.game.history({verbose: true}), c = new Chess();
  c.load(S.game.header().FEN || new Chess().fen());
  const fens = [c.fen()], sans = [], ucis = [];
  for (const m of hist) { c.move(m); fens.push(c.fen()); sans.push(m.san); ucis.push(m.from + m.to + (m.promotion || "")); }
  const evals = [], bests = [], pvs = [], tops = [], ms = +$("reviewMs").value;
  $("review").innerHTML = `<div class="empty"><div class="prog"><div id="rpBar"></div></div><p class="muted">Reviewing <span id="rp">0</span> of ${fens.length} positions…</p></div>`;
  for (let i = 0; i < fens.length; i++) {
    const ch = new Chess(fens[i]), t = terminalEval(ch);
    if (t) { evals.push(t); bests.push(null); pvs.push([]); tops.push([]); }
    else { const r = await engine.analyseKeep(fens[i], {ms, multipv: 3}); evals.push(whitePov(r.lines[0], fens[i])); bests.push(r.best); pvs.push((r.lines[0]?.pv || []).slice(0, 10));
      tops.push(r.lines.slice(0, 3).map(l => ({pv: l.pv.slice(0, 8), cp: l.cp, mate: l.mate}))); }
    const rp = $("rp"); if (rp) { rp.textContent = i + 1; $("rpBar").style.width = (100 * (i + 1) / fens.length) + "%"; }
  }
  const data = {evals, bests, pvs, tops};
  const rv = buildReview(S.game, data); S.rvPly = 0;
  S.lastReview = rv; showReview(rv); saveCurrent(rv); renderPills();
}
/* ---------- review player: go through a finished game move by move ---------- */
function buildReview(game, data) {
  const hist = game.history({verbose: true}), c = new Chess();
  c.load(game.header().FEN || new Chess().fen());
  const fens = [c.fen()], sans = [], ucis = [];
  for (const m of hist) { c.move(m); fens.push(c.fen()); sans.push(m.san); ucis.push(m.from + m.to + (m.promotion || "")); }
  const rv = reviewFromEvals(sans, ucis, fens, data.evals, data.bests);
  rv.bestSan = data.bests.map((b, i) => { if (!b) return null; const x = new Chess(fens[i]).move({from: b.slice(0, 2), to: b.slice(2, 4), promotion: b[4]}); return x ? x.san : null; });
  Object.assign(rv, {fens, sans, ucis, evals: data.evals, bests: data.bests, pvs: data.pvs || data.bests.map(b => b ? [b] : []), data});
  S.rv = rv; S.finished = true; S.tracking = false;
  return rv;
}
const LABEL_TXT = {best: ["Best move", "Exactly what the engine wanted."], good: ["Good move", "Close to the best, nothing lost."],
  inaccuracy: ["Inaccuracy", "Not terrible, but there was something better."], mistake: ["Mistake", "This gave away a good part of the advantage."],
  blunder: ["Blunder", "A big error: it throws away a lot."]};
const stmLine = (fen, pv, w) => { const s = fen.split(" ")[1] === "w" ? 1 : -1;      // engine line from the mover's side
  return {pv, cp: w.cp == null ? null : w.cp * s, mate: w.mate == null ? null : w.mate * s}; };
function topLines(k) {                                   // up to 3 engine lines for position k, from the mover's side
  const rv = S.rv, t = rv.data.tops?.[k];
  if (t && t.length) return t;
  return rv.pvs[k]?.length ? [stmLine(rv.fens[k], rv.pvs[k], rv.evals[k])] : [];
}
function reviewArrows() {
  const i = S.rvPly, rv = S.rv; if (!i) return "";
  const m = rv.moves[i - 1], best = rv.bests[i - 1], threat = ["inaccuracy", "mistake", "blunder"].includes(m.label) ? rv.pvs[i]?.[0] : null;
  const arrow = (u, col, w, dash) => { const [x1, y1] = sqXY(u.slice(0, 2)), [x2, y2] = sqXY(u.slice(2, 4)), len = Math.hypot(x2 - x1, y2 - y1);
    const ex = x2 - (x2 - x1) / len * .32, ey = y2 - (y2 - y1) / len * .32;
    return `<g opacity=".88"><line x1="${x1}" y1="${y1}" x2="${ex}" y2="${ey}" stroke="${col}" stroke-width="${w}" stroke-linecap="round"${dash ? ' stroke-dasharray=".25 .18"' : ""}/><polygon points="${arrowHead(x1, y1, x2, y2, w)}" fill="${col}"/></g>`; };
  let h = "";
  topLines(i - 1).forEach((l, k) => { if (l.pv[0]) h += arrow(l.pv[0], ARROW_COL[k], [.17, .13, .11][k]); });
  if (threat) h += arrow(threat, "#f87171", .13, true);
  return h;
}
function showReview() {
  const rv = S.rv; if (!rv) return;
  const side = (n, s) => s.accuracy == null ? "" : `<div class="acc"><b>${n}</b>
    <div class="accnum">${s.accuracy.toFixed(0)}<small>%</small></div><div class="chips"><span class="ina">${s.c.inaccuracy} ?!</span><span class="mis">${s.c.mistake} ?</span><span class="blu">${s.c.blunder} ??</span></div></div>`;
  const lab = c => (c === "w" ? "White" : "Black") + (c === S.myColor ? " (you)" : "");
  const n = rv.moves.length, i = S.rvPly;
  $("review").innerHTML = `<div class="accs mini">${side(lab("w"), rv.side.w)}${side(lab("b"), rv.side.b)}</div>${evalGraph()}
    <div class="rvnav"><button data-go="first" title="Start (Home)">⏮</button><button data-go="prev" title="Previous (←)">◀</button>
      <span class="rvpos">${i ? `Move ${i} / ${n}` : `Start / ${n}`}</span><button data-go="next" title="Next (→)" class="pri">▶</button><button data-go="last" title="End (End)">⏭</button></div>
    <div class="rvjump">${["mistake", "blunder"].some(l => rv.moves.some(m => m.label === l && m.mover === S.myColor)) ? `<button class="ghost" data-go="mine">Next mistake of mine</button>` : ""}<button class="ghost" data-go="any">Next mistake (any side)</button></div>
    <div id="rvcard">${moveCard(i)}</div><p class="muted small">Use ← → on the keyboard, or click a move under the board.</p>`;
  renderBoard(); renderMoves(); renderEvalBar();
}
function evalGraph() {
  const rv = S.rv, n = rv.evals.length - 1; if (n < 1) return "";
  const W = 300, H = 64, y = e => { const p = winPct(capped(e.cp, e.mate)); return H - (S.myColor === "w" ? p : 100 - p) / 100 * H; };
  const pts = rv.evals.map((e, k) => `${(k / n * W).toFixed(1)},${y(e).toFixed(1)}`).join(" ");
  const dots = rv.moves.filter(m => ["mistake", "blunder"].includes(m.label)).map(m =>
    `<circle cx="${(m.ply / n * W).toFixed(1)}" cy="${y(rv.evals[m.ply]).toFixed(1)}" r="3" class="${m.label}"/>`).join("");
  return `<svg id="egraph" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Evaluation through the game: click to jump">
    <polygon points="0,${H} ${pts} ${W},${H}" class="area"/><line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" class="mid"/>
    <line x1="${S.rvPly / n * W}" y1="0" x2="${S.rvPly / n * W}" y2="${H}" class="now"/>${dots}</svg>`;
}
function moveCard(i) {
  const rv = S.rv;
  if (!i) return `<article class="card mcard"><p><b>Starting position.</b></p><p class="muted">Press ▶ to go through the game. For every move you'll see how good it was, what the best move was and why.</p></article>`;
  const m = rv.moves[i - 1], before = rv.fens[i - 1], after = rv.fens[i], [t, sub] = LABEL_TXT[m.label] || ["", ""];
  const who = m.mover === S.myColor ? "You" : "Opponent", sym = {inaccuracy: "?!", mistake: "?", blunder: "??"}[m.label] || "";
  const played = explainLine(before, {pv: [rv.ucis[i - 1]], cp: null, mate: null}, null, 0);
  const theirs = c => c !== S.myColor;                  // explanations say "your"; for the opponent's moves say "their"
  const fix = (b, c) => theirs(c) ? b.map(([k, x]) => [k, x.replace(/\byour\b/g, "their").replace(/\bYour\b/g, "Their")]) : b;
  const li = b => `<ul>${b.map(([k, x]) => `<li class="${k}">${esc(x)}</li>`).join("")}</ul>`;
  let h = `<article class="card mcard ${m.label}"><header><b class="san">${Math.ceil(i / 2)}${m.mover === "w" ? "." : "…"} ${esc(m.san)}${sym}</b>
    <span class="tag ${m.label}">${t}</span></header><p class="muted small">${who} (${m.mover === "w" ? "White" : "Black"}) · ${esc(sub)}${m.loss >= 30 && ["inaccuracy", "mistake", "blunder"].includes(m.label) ? ` Lost about ${(m.loss / 100).toFixed(1)} pawns.` : ""}</p>
    <p class="did"><b>What it does:</b> ${esc((fix(played.bullets, m.mover).filter(([k, x]) => !x.startsWith("A quiet")).map(([k, x]) => x.replace(/\.$/, "")).join("; ") || "A quiet move, no direct threat or capture") + ".")}</p>`;
  const opts = topLines(i - 1);
  if (opts.length) {
    const sideName = m.mover === "w" ? "White" : "Black";
    h += `<h4>${m.mover === S.myColor ? "Your" : "The opponent's"} best options here</h4>` + opts.map((l, k) => {
      const x = explainLine(before, l, opts[0], k), isPlayed = l.pv[0] === rv.ucis[i - 1];
      x.bullets = x.bullets.filter(([kk, t]) => kk !== "warn" && !/top move\.$/.test(t)).slice(0, 2); x.cont = x.cont.slice(0, 4);
      return `<div class="opt" style="--c:${ARROW_COL[k]}"><div class="opthead"><span class="rank">${k + 1}</span><b>${esc(x.san)}</b>${isPlayed ? `<span class="tag good">played</span>` : ""}
        <span class="score">${esc(fmtScore(l))} <small class="muted">for ${sideName}</small></span></div>${li(fix(x.bullets, m.mover))}
        ${x.cont.length ? `<p class="cont"><span class="muted">Then</span> ${esc(x.cont.join(" "))}</p>` : ""}</div>`;
    }).join("");
  }
  if (["mistake", "blunder", "inaccuracy"].includes(m.label) && rv.pvs[i]?.length) {
    const x = explainLine(after, stmLine(after, rv.pvs[i], rv.evals[i]), null, 0);
    h += `<h4><span class="key red"></span>Why it hurts: the reply ${esc(x.san)}</h4>${li(fix(x.bullets, m.mover === "w" ? "b" : "w").filter(([k, y]) => !y.startsWith("A quiet")).length ? fix(x.bullets, m.mover === "w" ? "b" : "w").filter(([k, y]) => !y.startsWith("A quiet")) : [["", "Not a tactic: the position after it is simply better for the other side."]])}${x.cont.length ? `<p class="cont"><span class="muted">Then</span> ${esc(x.cont.join(" "))}</p>` : ""}`;
  }
  if (m.label === "best" || m.label === "good") {
    const next = rv.moves[i]; if (next) h += `<p class="muted small">Next: ${next.mover === S.myColor ? "your" : "the opponent's"} move ${esc(next.san)}.</p>`;
  }
  return h + `</article>`;
}
function goPly(k) {
  if (!S.rv) return; const n = S.rv.moves.length;
  S.rvPly = Math.max(0, Math.min(n, k)); showReview();
}
function goMistake(mineOnly) {
  const rv = S.rv; const m = rv.moves.find(x => x.ply > S.rvPly && ["mistake", "blunder"].includes(x.label) && (!mineOnly || x.mover === S.myColor))
    || rv.moves.find(x => ["mistake", "blunder"].includes(x.label) && (!mineOnly || x.mover === S.myColor));
  if (m) goPly(m.ply);
}
function saveCurrent(rv) {
  if (!S.game.history().length) return;
  const games = store.get("games", []), id = S.gameId || (S.gameId = Date.now());
  const g = {id, date: new Date(id).toLocaleString(), pgn: S.game.pgn(), moves: S.game.history().length,
             review: rv ? {w: rv.side.w.accuracy, b: rv.side.b.accuracy} : games.find(x => x.id === id)?.review || null,
             analysis: rv ? rv.data : games.find(x => x.id === id)?.analysis || null};
  store.set("games", [g, ...games.filter(x => x.id !== id)].slice(0, 100)); renderSaved();
}
function renderSaved() {
  const games = store.get("games", []);
  $("saved").innerHTML = games.length ? games.map(g => `<li><div><b>${esc(g.date)}</b><span class="muted"> · ${Math.ceil(g.moves / 2)} moves${g.review ? ` · W ${g.review.w?.toFixed(0) ?? "-"}% / B ${g.review.b?.toFixed(0) ?? "-"}%` : ""}</span></div>
    <div class="row"><button class="ghost" data-load="${g.id}">Open</button><button class="ghost" data-copy="${g.id}">Copy PGN</button><button class="ghost" data-del="${g.id}">Delete</button></div></li>`).join("")
    : `<li class="muted">Games are saved here automatically, in this browser only.</li>`;
}
function openSaved(g) { const c = new Chess(); c.load_pgn(g.pgn);
    S.game = c; S.gameId = g.id; S.finished = true; S.tracking = false; S.training = false; $("training").checked = false;
    S.lastMove = null; S.rv = null; $("review").innerHTML = "";
    if (g.analysis) { buildReview(c, g.analysis); S.rvPly = 0; showTab("review"); showReview(); setStatus("Saved game opened. Go through it with ◀ ▶.", "ok"); renderAll(); }
    else { setStatus("Saved game opened. Press “End game & review” to analyse it."); renderAll(); } }
$("saved").addEventListener("click", async e => {
  const b = e.target.closest("button"); if (!b) return;
  const games = store.get("games", []), g = games.find(x => x.id === +(b.dataset.copy || b.dataset.load || b.dataset.del));
  if (!g) return;
  if (b.dataset.copy) { try { await navigator.clipboard.writeText(g.pgn); setStatus("PGN copied.", "ok"); } catch { setStatus("The browser blocked copying.", "bad"); } }
  if (b.dataset.del) { store.set("games", games.filter(x => x.id !== g.id)); renderSaved(); }
  if (b.dataset.load) openSaved(g);
});

/* ================= board-area selection ================= */
const pv = $("preview");
function toFrame(e) {                                   // screen point -> frame pixel (x and y scaled separately)
  const r = pv.getBoundingClientRect();
  return {x: (e.clientX - r.left) * S.frame.width / r.width, y: (e.clientY - r.top) * S.frame.height / r.height};
}
pv.addEventListener("pointerdown", e => {
  if (!S.frame.width) return; pv.setPointerCapture(e.pointerId);
  S.p0 = toFrame(e);
});
pv.addEventListener("pointermove", e => {
  if (!S.p0) return; const {x, y} = toFrame(e);
  const size = Math.max(Math.abs(x - S.p0.x), Math.abs(y - S.p0.y));
  S.drag = {x: Math.round(x < S.p0.x ? S.p0.x - size : S.p0.x), y: Math.round(y < S.p0.y ? S.p0.y - size : S.p0.y), size: Math.round(size)};
  drawPreview();
});
pv.addEventListener("pointerup", () => {
  if (S.drag && S.drag.size > 40) { S.region = S.drag; store.set("region", S.region); S.cal = null; setStep(2);
    setStatus("Board area set. Press Calibrate: it reads the start or any position mid-game."); }
  S.p0 = null; S.drag = null; drawPreview(); renderPills();
});
function nudge(dx, dy, ds) { if (!S.region) return; S.region = {x: S.region.x + dx, y: S.region.y + dy, size: Math.max(40, S.region.size + ds)};
  store.set("region", S.region); S.cal = null; renderPills(); drawPreview(); }

/* ================= wiring ================= */
$("btnShare").onclick = () => S.stream ? stopShare() : share();
$("btnCal").onclick = () => calibrateNow(false);
$("board").addEventListener("click", e => {
  const sq = e.target.closest(".sq"); if (!sq || S.finished) return;
  const i = [...$("board").children].indexOf(sq); openPicker(Math.floor(i / 8), i % 8, sq);
});
document.addEventListener("pointerdown", e => { if (!e.target.closest("#picker, #board")) closePicker(); });
document.addEventListener("keydown", e => { if (e.key === "Escape") closePicker(); });
$("btnNew").onclick = newGame;
$("btnArea").onclick = () => { S.showArea = !S.showArea; renderFold(); drawPreview(); };
/* Example saved game (already analysed by Stockfish), so the review can be tried without playing first. */
const EXAMPLE = {"pgn": "[White \"Example: White\"]\n[Black \"Example: Black\"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. c3 Nf6 5. d4 exd4 6. cxd4 Bb4+ 7. Nc3 Nxe4 8. O-O Nxc3 9. bxc3 Bxc3 10. Qb3 d5 11. Bxd5 O-O 12. Bxf7+ Rxf7 13. Ng5 Bxa1 14. Nxf7 Qf6 15. Nh6+ Kh8 16. Qg8#", "analysis": {"evals": [{"cp": 85, "mate": null}, {"cp": 22, "mate": null}, {"cp": 81, "mate": null}, {"cp": 22, "mate": null}, {"cp": 108, "mate": null}, {"cp": 9, "mate": null}, {"cp": 88, "mate": null}, {"cp": 30, "mate": null}, {"cp": 72, "mate": null}, {"cp": 25, "mate": null}, {"cp": 70, "mate": null}, {"cp": -9, "mate": null}, {"cp": 26, "mate": null}, {"cp": -44, "mate": null}, {"cp": 2, "mate": null}, {"cp": -59, "mate": null}, {"cp": 77, "mate": null}, {"cp": 7, "mate": null}, {"cp": 154, "mate": null}, {"cp": 101, "mate": null}, {"cp": 58, "mate": null}, {"cp": 51, "mate": null}, {"cp": 76, "mate": null}, {"cp": 52, "mate": null}, {"cp": 81, "mate": null}, {"cp": 62, "mate": null}, {"cp": 866, "mate": null}, {"cp": 0, "mate": null}, {"cp": 2038, "mate": null}, {"cp": null, "mate": 14}, {"cp": null, "mate": 1}, {"cp": 1000, "mate": null}], "bests": ["e2e4", "c7c5", "g1f3", "d7d6", "f1b5", "g8f6", "c2c3", "g8f6", "d2d4", "e5d4", "e4e5", "c5b4", "b1c3", "f6e4", "e1g1", "b4c3", "b2c3", "d7d5", "d1b3", "d7d5", "b3c3", "e8g8", "d5f7", "f8f7", "f3g5", "c8e6", "b3f7", "c8e6", "f7h6", "g8f8", "b3g8", null], "pvs": [["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "g8f6", "e1g1", "f8c5", "b1c3", "e8g8"], ["c7c5", "g1f3", "d7d6", "f1b5", "b8d7", "e1g1", "a7a6", "b5d7", "c8d7", "d2d4"], ["g1f3"], ["d7d6", "f1c4", "g8f6", "d2d4", "e5d4", "f3d4", "f8e7", "b1c3", "e8g8", "e1g1"], ["f1b5", "g8f6", "e1g1", "f6e4", "d2d4", "f8e7", "d1e2", "e4d6", "b5c6", "b7c6"], ["g8f6", "b1c3", "f8e7", "d2d4", "e5d4", "f3d4", "e8g8", "e1g1", "c6d4", "d1d4"], ["c2c3", "g8f6", "d2d4", "e5d4", "e4e5", "d7d5", "c4b5", "f6e4", "c3d4", "c5b6"], ["g8f6", "d2d4", "e5d4", "e4e5", "d7d5", "c4b5", "f6e4", "c3d4", "c5b4", "c1d2"], ["d2d4", "e5d4", "e4e5", "d7d5", "c4b5", "f6e4", "c3d4", "c5b6", "e1g1", "e8g8"], ["e5d4", "e4e5", "d7d5", "c4b5", "f6e4", "c3d4", "c5b6", "e1g1", "e8g8", "c1e3"], ["e4e5", "d7d5", "c4b5", "f6e4", "c3d4", "c5b6", "b1c3", "e8g8", "e1g1", "c8g4"], ["c5b4", "c1d2", "b4d2", "b1d2", "d7d5", "e4d5", "f6d5", "e1g1", "e8g8", "f1e1"], ["b1c3", "f6e4", "e1g1", "b4c3", "b2c3", "d7d5", "c4d3", "e8g8", "d1c2", "f8e8"], ["f6e4", "e1g1", "b4c3", "b2c3", "d7d5", "c4d3", "e8g8", "d1c2", "f8e8", "f1e1"], ["e1g1", "b4c3", "b2c3", "d7d5", "c4d3", "e8g8", "d1c2", "f8e8", "c1f4", "c8f5"], ["b4c3", "b2c3", "d7d5", "c4d3", "e8g8", "d1c2", "f8e8", "c1f4", "c8f5", "f1e1"], ["b2c3", "d7d5", "c4b5", "b4e7", "f3e5", "e8g8", "b5c6", "b7c6", "e5c6", "d8d7"], ["d7d5", "c4b5", "b4e7", "f3e5", "c8d7", "e5d7", "d8d7", "a1b1", "e8g8", "c1d2"], ["d1b3", "d7d5", "b3c3", "d5c4", "d4d5", "c6e7", "c1b2", "f7f6", "c3c4", "e7d5"], ["d7d5", "b3c3", "d5c4", "d4d5", "c6e7", "c1b2", "f7f6", "c3c4", "e7d5", "f1e1"], ["b3c3", "d5c4", "d4d5", "c6e7", "c1b2", "f7f6", "c3c4", "e7d5", "f1e1", "e8f7"], ["e8g8", "d5f7", "f8f7", "f3g5", "c8e6", "b3c3", "f7f6", "g5e6", "f6e6", "c3c4"], ["d5f7", "f8f7", "f3g5", "c8e6", "b3c3", "f7f6", "g5e6", "f6e6", "c3c4", "d8d6"], ["f8f7", "f3g5"], ["f3g5", "c8e6", "b3c3", "c6d4", "g5f7", "d4e2", "g1h1", "e2c3", "f7d8", "a8d8"], ["c8e6", "b3c3", "c6d4", "g5f7", "d4e2", "g1h1", "e2c3", "f7d8", "a8d8", "f1e1"], ["b3f7", "g8h8", "f7h5", "c8f5", "g5f7", "h8g8", "f7d8", "g7g6", "h5d1", "c6d8"], ["c8e6", "b3e6", "d8e8", "f7h6", "g8h8", "h6f7"], ["f7h6", "g8f8", "c1a3", "c6b4", "a3b4", "c7c5", "b4c5", "f8e8", "f1e1", "e8d7"], ["g8f8", "c1a3", "c6b4", "a3b4", "c7c5", "b4c5", "f8e8", "f1e1", "e8d7", "b3d5"], ["b3g8"], []], "tops": [[{"pv": ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "g8f6", "e1g1", "f8c5"], "cp": 85, "mate": null}, {"pv": ["d2d4", "d7d5", "c2c4", "e7e6", "g1f3", "g8f6", "b1c3", "f8e7"], "cp": 52, "mate": null}, {"pv": ["g1f3", "d7d5", "d2d4", "e7e6", "c2c4", "g8f6", "b1c3", "f8e7"], "cp": 49, "mate": null}], [{"pv": ["c7c5", "g1f3", "d7d6", "f1b5", "b8d7", "e1g1", "a7a6", "b5d7"], "cp": -22, "mate": null}, {"pv": ["e7e5", "g1f3", "d7d6", "f1c4", "f8e7", "b1c3", "g8f6", "e1g1"], "cp": -30, "mate": null}, {"pv": ["d7d6", "d2d4", "g8f6", "b1c3", "b8d7", "f2f4", "e7e6", "g1f3"], "cp": -58, "mate": null}], [{"pv": ["g1f3"], "cp": 81, "mate": null}, {"pv": ["d2d4", "e5d4", "g1f3", "b8c6", "f3d4", "g8f6", "d4c6", "d7c6"], "cp": 62, "mate": null}, {"pv": ["b1c3", "b8c6", "g1f3", "g8f6", "f1c4", "f8c5", "e1g1", "d7d6"], "cp": 64, "mate": null}], [{"pv": ["d7d6", "f1c4", "g8f6", "d2d4", "e5d4", "f3d4", "f8e7", "b1c3"], "cp": -22, "mate": null}, {"pv": ["b8c6", "f1b5", "c6d4", "f3d4", "e5d4", "e1g1", "c7c6", "b5e2"], "cp": -34, "mate": null}, {"pv": ["g8f6", "f3e5", "d7d6", "e5f3", "f6e4", "d2d4", "f8e7", "f1d3"], "cp": -53, "mate": null}], [{"pv": ["f1b5", "g8f6", "e1g1", "f6e4", "d2d4", "f8e7", "d1e2", "e4d6"], "cp": 108, "mate": null}, {"pv": ["d2d4", "e5d4"], "cp": 54, "mate": null}, {"pv": ["f1c4", "g8f6", "d2d4", "e5d4", "e1g1", "f8e7", "f3d4", "e8g8"], "cp": 82, "mate": null}], [{"pv": ["g8f6", "b1c3", "f8e7", "d2d4", "e5d4", "f3d4", "e8g8", "e1g1"], "cp": -9, "mate": null}, {"pv": ["f8e7", "d2d4", "e5d4", "f3d4", "g8f6", "d4c6", "d7c6", "d1d8"], "cp": -24, "mate": null}, {"pv": ["d7d6", "d2d4", "e5d4", "f3d4", "c6e5", "c4b3", "g8f6", "b1c3"], "cp": -46, "mate": null}], [{"pv": ["c2c3", "g8f6", "d2d4", "e5d4", "e4e5", "d7d5", "c4b5", "f6e4"], "cp": 88, "mate": null}, {"pv": ["d2d3", "g8f6", "c2c3", "e8g8", "b2b4", "c5b6", "e1g1", "d7d6"], "cp": 59, "mate": null}, {"pv": ["b1c3", "d7d6", "c3d5", "g8f6", "d2d3", "f6d5", "c4d5", "e8g8"], "cp": 49, "mate": null}], [{"pv": ["g8f6", "d2d4", "e5d4", "e4e5", "d7d5", "c4b5", "f6e4", "c3d4"], "cp": -30, "mate": null}, {"pv": ["d7d6", "d2d4"], "cp": -54, "mate": null}, {"pv": ["c5b6", "d2d4", "d7d6", "d4e5", "d6e5", "d1d8", "c6d8", "f3e5"], "cp": -58, "mate": null}], [{"pv": ["d2d4", "e5d4", "e4e5", "d7d5", "c4b5", "f6e4", "c3d4", "c5b6"], "cp": 72, "mate": null}, {"pv": ["d2d3", "e8g8", "b2b4", "c5b6", "e1g1", "d7d6", "c4b3", "c6e7"], "cp": 54, "mate": null}, {"pv": ["b2b4", "c5b6", "d2d3", "d7d6", "e1g1", "e8g8", "c4b3", "c6e7"], "cp": 54, "mate": null}], [{"pv": ["e5d4", "e4e5", "d7d5", "c4b5", "f6e4", "c3d4", "c5b6", "e1g1"], "cp": -25, "mate": null}, {"pv": ["c5b6", "f3e5", "c6e5", "d4e5", "f6e4", "c4f7", "e8f7", "d1d5"], "cp": -115, "mate": null}, {"pv": ["c5d6", "e1g1", "e8g8", "f1e1", "a8b8", "c4d3", "b7b5", "b1d2"], "cp": -159, "mate": null}], [{"pv": ["e4e5", "d7d5", "c4b5", "f6e4", "c3d4", "c5b6", "b1c3", "e8g8"], "cp": 70, "mate": null}, {"pv": ["c3d4", "c5b4", "c1d2", "b4d2", "b1d2", "d7d5", "e4d5", "f6d5"], "cp": 60, "mate": null}, {"pv": ["e1g1", "f6e4"], "cp": 6, "mate": null}], [{"pv": ["c5b4", "c1d2", "b4d2", "b1d2", "d7d5", "e4d5", "f6d5", "e1g1"], "cp": 9, "mate": null}, {"pv": ["d7d5", "e4d5", "c5b4", "b1c3", "f6d5", "e1g1", "d5b6", "f1e1"], "cp": -115, "mate": null}, {"pv": ["c5b6"], "cp": -130, "mate": null}], [{"pv": ["b1c3", "f6e4", "e1g1", "b4c3", "b2c3", "d7d5", "c4d3", "e8g8"], "cp": 26, "mate": null}, {"pv": ["c1d2", "b4d2", "b1d2", "d7d5", "e4d5", "f6d5", "d1c2", "e8g8"], "cp": 13, "mate": null}, {"pv": ["b1d2", "b4d2", "c1d2", "f6e4", "d4d5", "c6e7", "e1g1", "e8g8"], "cp": 7, "mate": null}], [{"pv": ["f6e4", "e1g1", "b4c3", "b2c3", "d7d5", "c4d3", "e8g8", "d1c2"], "cp": 44, "mate": null}, {"pv": ["b4c3"], "cp": -21, "mate": null}, {"pv": ["e8g8", "c1g5", "b4c3", "b2c3", "h7h6", "g5f6", "d8f6", "e1g1"], "cp": -71, "mate": null}], [{"pv": ["e1g1", "b4c3", "b2c3", "d7d5", "c4d3", "e8g8", "d1c2", "f8e8"], "cp": 2, "mate": null}, {"pv": ["d1b3", "b4c3", "b2c3", "e8g8", "c4d3", "d7d5", "e1g1", "b7b6"], "cp": -7, "mate": null}, {"pv": ["d1c2"], "cp": -78, "mate": null}], [{"pv": ["b4c3", "b2c3", "d7d5", "c4d3", "e8g8", "d1c2", "f8e8", "c1f4"], "cp": 59, "mate": null}, {"pv": ["e4c3", "b2c3", "d7d5", "c3b4", "d5c4", "f1e1", "c6e7", "d1a4"], "cp": 0, "mate": null}, {"pv": ["e8g8", "c3d5", "e4f6", "c1g5", "b4e7", "d5e7", "c6e7", "g5f6"], "cp": -56, "mate": null}], [{"pv": ["b2c3", "d7d5", "c4b5", "b4e7", "f3e5", "e8g8", "b5c6", "b7c6"], "cp": 77, "mate": null}, {"pv": ["f1e1", "b4e7", "b2c3", "d7d5", "c4d3", "e8g8", "a1b1", "b7b6"], "cp": 43, "mate": null}, {"pv": ["d1e1", "c6e7"], "cp": 0, "mate": null}], [{"pv": ["d7d5", "c4b5", "b4e7", "f3e5", "c8d7", "e5d7", "d8d7", "a1b1"], "cp": -7, "mate": null}, {"pv": ["b4c3", "c4f7", "e8f7", "c1g5", "d8f8", "d1b3", "d7d5", "b3c3"], "cp": -24, "mate": null}, {"pv": ["b4e7", "d4d5", "c6a5", "c4d3", "e8g8", "d1c2", "g7g6", "c1h6"], "cp": -37, "mate": null}], [{"pv": ["d1b3", "d7d5", "b3c3", "d5c4", "d4d5", "c6e7", "c1b2", "f7f6"], "cp": 154, "mate": null}, {"pv": ["c1a3", "d7d5"], "cp": 140, "mate": null}, {"pv": ["c4f7", "e8f7", "c1g5", "d8f8", "d1b3", "d7d5", "b3c3", "h7h6"], "cp": 106, "mate": null}], [{"pv": ["d7d5", "b3c3", "d5c4", "d4d5", "c6e7", "c1b2", "f7f6", "c3c4"], "cp": -101, "mate": null}, {"pv": ["c3a1", "c4f7", "e8f8", "c1g5", "c6d4", "b3a3", "f8f7", "g5d8"], "cp": -237, "mate": null}, {"pv": ["e8g8", "b3c3", "d7d5", "c4b5", "f8e8", "h2h3", "d8f6", "c1g5"], "cp": -354, "mate": null}], [{"pv": ["b3c3", "d5c4", "d4d5", "c6e7", "c1b2", "f7f6", "c3c4", "e7d5"], "cp": 58, "mate": null}, {"pv": ["c4d5", "e8g8", "d5f7", "f8f7", "f3g5", "c8e6", "b3c3", "f7f6"], "cp": 35, "mate": null}, {"pv": ["a1b1", "d5c4", "b3c3", "e8g8", "c3c4", "c8e6", "c4d3", "e6d5"], "cp": -139, "mate": null}], [{"pv": ["e8g8", "d5f7", "f8f7", "f3g5", "c8e6", "b3c3", "f7f6", "g5e6"], "cp": -51, "mate": null}, {"pv": ["d8d7", "d5c6", "d7c6", "d4d5", "c6f6", "c1g5", "f6d6", "b3c3"], "cp": -391, "mate": null}, {"pv": ["c8e6", "d5e6", "f7e6", "b3c3", "e8g8", "a1b1", "a8b8", "f1e1"], "cp": -467, "mate": null}], [{"pv": ["d5f7", "f8f7", "f3g5", "c8e6", "b3c3", "f7f6", "g5e6", "f6e6"], "cp": 76, "mate": null}, {"pv": ["c1g5", "c6d4", "f3d4", "d8g5", "d5f7", "f8f7", "b3c3", "c8d7"], "cp": -74, "mate": null}, {"pv": ["b3c3"], "cp": -105, "mate": null}], [{"pv": ["f8f7", "f3g5"], "cp": -52, "mate": null}, {"pv": ["g8h8", "b3c3", "f8f7", "f1e1", "c8g4", "f3e5", "c6e5", "e1e5"], "cp": -59, "mate": null}], [{"pv": ["f3g5", "c8e6", "b3c3", "c6d4", "g5f7", "d4e2", "g1h1", "e2c3"], "cp": 81, "mate": null}, {"pv": ["b3c3", "d8d5", "f1e1", "c8f5", "f3e5", "f7f6", "c1g5", "f6d6"], "cp": 26, "mate": null}, {"pv": ["c1g5", "c8e6", "b3c3", "d8d5", "a1e1", "h7h6", "g5h4", "f7f3"], "cp": -64, "mate": null}], [{"pv": ["c8e6", "b3c3", "c6d4", "g5f7", "d4e2", "g1h1", "e2c3", "f7d8"], "cp": -62, "mate": null}, {"pv": ["d8f8", "b3c3"], "cp": -93, "mate": null}, {"pv": ["d8g5", "c1g5", "c6d4", "b3d5", "c7c6", "d5d8", "f7f8", "d8d6"], "cp": -90, "mate": null}], [{"pv": ["b3f7", "g8h8", "f7h5", "c8f5", "g5f7", "h8g8", "f7d8", "g7g6"], "cp": 866, "mate": null}, {"pv": ["g5f7", "c6d4", "f7h6", "g8h8", "h6f7"], "cp": 0, "mate": null}, {"pv": ["c1e3", "d8d7"], "cp": -433, "mate": null}], [{"pv": ["c8e6", "b3e6", "d8e8", "f7h6", "g8h8", "h6f7"], "cp": 0, "mate": null}, {"pv": ["c6d4", "f7h6", "g8h8", "h6f7"], "cp": 0, "mate": null}, {"pv": ["c6a5", "f7h6", "g8h8", "h6f7"], "cp": 0, "mate": null}], [{"pv": ["f7h6", "g8f8", "c1a3", "c6b4", "a3b4", "c7c5", "b4c5", "f8e8"], "cp": 2038, "mate": null}, {"pv": ["f7d8"], "cp": 404, "mate": null}, {"pv": ["f7g5", "c8e6", "g5e6", "c6a5", "b3d5", "c7c6", "d5a5", "f6e6"], "cp": 387, "mate": null}], [{"pv": ["g8f8", "c1a3", "c6b4", "a3b4", "c7c5", "b4c5", "f8e8", "f1e1"], "cp": null, "mate": -14}, {"pv": ["g8h8", "b3g8"], "cp": null, "mate": -1}], [{"pv": ["b3g8"], "cp": null, "mate": 1}, {"pv": ["h6f7", "f6f7", "b3f7", "c8g4", "f1e1", "h7h5", "h2h3", "a1d4"], "cp": 996, "mate": null}, {"pv": ["f1e1", "c8e6", "e1e6", "c6d4", "b3b7", "d4e6", "b7a8", "f6f8"], "cp": 58, "mate": null}], []]}};
$("btnExample").onclick = () => {
  const games = store.get("games", []);
  if (!games.some(g => g.id === 1)) { const c = new Chess(); c.load_pgn(EXAMPLE.pgn);
    store.set("games", [...games, {id: 1, date: "Example game", pgn: EXAMPLE.pgn, moves: c.history().length, review: null, analysis: EXAMPLE.analysis}]); }
  renderSaved(); openSaved({id: 1, pgn: EXAMPLE.pgn, analysis: EXAMPLE.analysis});
};
$("review").addEventListener("click", e => {
  const b = e.target.closest("[data-go]"), gph = e.target.closest("#egraph");
  if (b) { const g = b.dataset.go, n = S.rv.moves.length;
    if (g === "mine" || g === "any") goMistake(g === "mine"); else goPly(g === "first" ? 0 : g === "last" ? n : S.rvPly + (g === "next" ? 1 : -1)); }
  else if (gph) { const r = gph.getBoundingClientRect(); goPly(Math.round((e.clientX - r.left) / r.width * S.rv.moves.length)); }
});
$("moves").addEventListener("click", e => { const m = e.target.closest("[data-ply]"); if (m && reviewing()) goPly(+m.dataset.ply); });
document.addEventListener("keydown", e => {
  if (!reviewing() || e.target.closest("input, select, textarea")) return;
  const k = {ArrowLeft: -1, ArrowRight: 1}[e.key];
  if (k) { goPly(S.rvPly + k); e.preventDefault(); } else if (e.key === "Home") goPly(0); else if (e.key === "End") goPly(S.rv.moves.length);
});
$("btnScreenPos").onclick = readScreenPosition;
$("btnFen").onclick = loadFen;
$("btnUndo").onclick = undo;
$("btnReview").onclick = endAndReview;
$("btnPgn").onclick = async () => { try { await navigator.clipboard.writeText(S.game.pgn()); setStatus("PGN copied.", "ok"); } catch { setStatus("The browser blocked copying.", "bad"); } };
$("flip").checked = S.blackBottom;
$("flip").onchange = e => { e.target.dataset.manual = "1"; S.blackBottom = e.target.checked; store.set("blackBottom", S.blackBottom); S.cal = null; setStatus("Orientation changed - calibrate again."); renderBoard(); renderPills(); };
document.querySelectorAll("[data-color]").forEach(b => b.onclick = () => { setMyColor(b.dataset.color); analyseLive(); });
document.querySelectorAll("[data-color]").forEach(b => b.setAttribute("aria-checked", b.dataset.color === S.myColor));
$("training").onchange = e => { S.training = e.target.checked && !S.finished; e.target.checked = S.training; analyseLive(); renderPills(); };
$("think").onchange = $("mpv").onchange = () => analyseLive();
document.querySelectorAll("[data-nudge]").forEach(b => b.onclick = () => nudge(...b.dataset.nudge.split(",").map(Number)));
document.querySelectorAll("[data-tab]").forEach(b => b.onclick = () => showTab(b.dataset.tab));
if (engine.err) setStatus("Stockfish could not start in this browser: " + engine.err.message, "bad");
else setStatus("Start with “Share screen” and pick the window or tab that shows the board.");
setStep(S.region ? 1 : 1); showTab("why"); renderAll();

/* test hooks (used by test.html only) */
window.CC = {S, engine, buildReview, showReview, goPly, saveCurrent, setMyColor, detectBlackBottom, calibrate, scan, classify, squareFeatures, explainLine, reviewFromEvals, tick, newGame,
             endAndReview, calibrateNow, analyseLive, readScreenPosition, setRegion: r => { S.region = r; }};
})();
