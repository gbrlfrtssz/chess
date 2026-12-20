/* Chess Companion Web - screen share -> board reading -> chess.js -> Stockfish (WebAssembly).
 * Everything runs in the browser. Nothing is uploaded anywhere.
 * Scope: live engine lines only on a board you tick as local/authorised training (bot, demo,
 * your own analysis). Games against people get a full review after they end. */
(() => {
"use strict";
const $ = id => document.getElementById(id);
const G = 28, IN = 2, N = G - 2 * IN;            // board canvas: 8 squares x 28 px, 24 px inner
const GLYPH = {k:"\u265a",q:"\u265b",r:"\u265c",b:"\u265d",n:"\u265e",p:"\u265f"};
const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR";
const store = {get(k,d){try{return JSON.parse(localStorage.getItem("cc_"+k))??d}catch{return d}},
               set(k,v){try{localStorage.setItem("cc_"+k,JSON.stringify(v))}catch{}}};

/* ---------------- vision ---------------- */
const work = document.createElement("canvas"); work.width = work.height = 8 * G;
const wctx = work.getContext("2d", {willReadFrequently: true});

function squareFeatures(src, reg) {      // -> 64 Float32Array(N*N) gray, board order (row 0 = top)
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
const isLight = (r, c) => (r + c) % 2 === 0;     // top-left square is light in both orientations
function centred(f, bg) {                          // background removed, mean removed (kills highlights)
  const v = new Float32Array(f.length); let m = 0;
  for (let i = 0; i < f.length; i++) { v[i] = f[i] - bg[i]; m += v[i]; }
  m /= f.length; let e = 0;
  for (let i = 0; i < f.length; i++) { v[i] -= m; e += Math.abs(v[i]); }
  return {v, e: e / f.length};
}
function cosine(a, b) { let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return d / (Math.sqrt(na * nb) || 1); }
function placementGrid(placement, blackBottom) {  // -> 8x8 symbols in screen order
  const g = placement.split("/").map(row => row.replace(/\d/g, n => ".".repeat(+n)).split(""));
  return blackBottom ? g.reverse().map(r => r.reverse()) : g;
}
function gridToPlacement(g, blackBottom) {
  const rows = blackBottom ? g.map(r => [...r].reverse()).reverse() : g;
  return rows.map(r => r.join("").replace(/\.+/g, s => s.length)).join("/");
}

function calibrate(feats, blackBottom) {
  const g = placementGrid(START, blackBottom), bg = {L: new Float32Array(N * N), D: new Float32Array(N * N)}, cnt = {L: 0, D: 0};
  for (let r = 2; r < 6; r++) for (let c = 0; c < 8; c++) {
    const k = isLight(r, c) ? "L" : "D", f = feats[r * 8 + c];
    for (let i = 0; i < f.length; i++) bg[k][i] += f[i]; cnt[k]++;
  }
  for (const k of "LD") for (let i = 0; i < N * N; i++) bg[k][i] /= cnt[k];
  const tpl = {}, tn = {}; let maxEmpty = 0, minPiece = 1e9;
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const s = g[r][c], {v, e} = centred(feats[r * 8 + c], bg[isLight(r, c) ? "L" : "D"]);
    if (s === ".") { maxEmpty = Math.max(maxEmpty, e); continue; }
    minPiece = Math.min(minPiece, e);
    tpl[s] = tpl[s] || new Float32Array(N * N); tn[s] = (tn[s] || 0) + 1;
    for (let i = 0; i < v.length; i++) tpl[s][i] += v[i];
  }
  const ok = minPiece > maxEmpty * 1.3;
  return {ok, bg, tpl, thr: (maxEmpty + minPiece) / 2, blackBottom,
          msg: ok ? "Calibrated." : "Could not tell pieces from empty squares - is the board in the starting position and the area tight around the 64 squares?"};
}

function readBoard(feats, cal) {
  const grid = [], conf = [];
  for (let r = 0; r < 8; r++) { grid.push([]); for (let c = 0; c < 8; c++) {
    const {v, e} = centred(feats[r * 8 + c], cal.bg[isLight(r, c) ? "L" : "D"]);
    if (e < cal.thr) { grid[r].push("."); conf.push(Math.min(1, (cal.thr - e) / cal.thr * 2 + 0.3)); continue; }
    let best = null, b1 = -2, b2 = -2;
    for (const s in cal.tpl) { const k = cosine(v, cal.tpl[s]); if (k > b1) { b2 = b1; b1 = k; best = s; } else if (k > b2) b2 = k; }
    grid[r].push(best); conf.push(Math.max(0, Math.min(1, (b1 - b2) * 6 + (b1 > 0.6 ? 0.3 : 0))));
  }}
  return {grid, conf, placement: gridToPlacement(grid, cal.blackBottom), low: conf.filter(x => x < 0.35).length};
}

/* ---------------- engine ---------------- */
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
      const kind = t[sc + 1], val = +t[sc + 2], depth = +t[at("depth") + 1];
      this.lines[mpv - 1] = {depth, cp: kind === "cp" ? val : null, mate: kind === "mate" ? val : null,
                             pv: t.slice(at("pv") + 1)};
      this.onInfo && this.onInfo(this.cur, this.lines.filter(Boolean));
    } else if (s.startsWith("bestmove")) {
      const done = this.cur; this.cur = null; this.busy = false;
      if (done && !done.stopped && done.cb) done.cb(this.lines.filter(Boolean), s.split(" ")[1]);
      this.start();
    }
  }
  analyse(fen, opt, cb) {                 // replaces any queued request; stops an outdated search
    this.next = {fen, ms: opt.ms || 1000, multipv: opt.multipv || 1, depth: opt.depth, cb, live: !!opt.live, keep: !!opt.keep};
    if (this.busy) { if (this.cur) this.cur.stopped = !this.cur.keep; this.post("stop"); } else this.start();
  }
  analyseKeep(fen, opt) { return new Promise(res => this.analyse(fen, {...opt, keep: true}, (l, b) => res({lines: l, best: b}))); }
  start() {
    if (!this.next || this.busy || !this.w) return;
    this.cur = this.next; this.next = null; this.busy = true; this.lines = [];
    this.post("setoption name MultiPV value " + this.cur.multipv);
    this.post("position fen " + this.cur.fen);
    this.post(this.cur.depth ? "go depth " + this.cur.depth : "go movetime " + this.cur.ms);
  }
  stop() { this.next = null; if (this.busy) { if (this.cur) this.cur.stopped = true; this.post("stop"); } }
}

/* ---------------- review maths (same formulas as the desktop app) ---------------- */
const winPct = cp => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
const capped = (cp, mate) => mate != null ? (mate > 0 ? 1000 : -1000) : Math.max(-1000, Math.min(1000, cp || 0));
const moveAcc = d => Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * Math.max(0, d)) - 3.1669));
function whitePov(line, fen) { if (!line) return {cp: 0, mate: null};
  const s = fen.split(" ")[1] === "w" ? 1 : -1;
  return {cp: line.cp == null ? null : line.cp * s, mate: line.mate == null ? null : line.mate * s}; }
function terminalEval(ch) { if (ch.in_checkmate()) return {cp: ch.turn() === "w" ? -1000 : 1000, mate: null};
  if (ch.in_draw() || ch.in_stalemate()) return {cp: 0, mate: null}; return null; }
function reviewFromEvals(sans, ucis, fens, evals, bests) {
  const moves = [], side = {w: {acc: [], loss: [], c: {inaccuracy: 0, mistake: 0, blunder: 0}}, b: {acc: [], loss: [], c: {inaccuracy: 0, mistake: 0, blunder: 0}}};
  for (let i = 1; i < evals.length; i++) {
    const mover = fens[i - 1].split(" ")[1], s = mover === "w" ? 1 : -1;
    const bc = capped(evals[i - 1].cp, evals[i - 1].mate) * s, ac = capped(evals[i].cp, evals[i].mate) * s;
    const drop = Math.max(0, winPct(bc) - winPct(ac)), loss = Math.max(0, bc - ac);
    let label = bests[i - 1] === ucis[i - 1] ? "best" : drop >= 30 ? "blunder" : drop >= 20 ? "mistake" : drop >= 10 ? "inaccuracy" : "good";
    const hadMate = evals[i - 1].mate != null && (evals[i - 1].mate > 0) === (mover === "w");
    const keeps = evals[i].mate != null && (evals[i].mate > 0) === (mover === "w");
    if (hadMate && !keeps && ac < 1000 && ["best", "good", "inaccuracy"].includes(label)) label = "mistake";
    const a = moveAcc(drop); side[mover].acc.push(a); side[mover].loss.push(loss);
    if (side[mover].c[label] != null) side[mover].c[label]++;
    moves.push({ply: i, san: sans[i - 1], label, loss, mover});
  }
  const avg = x => x.length ? x.reduce((p, q) => p + q, 0) / x.length : null;
  for (const k of "wb") { side[k].accuracy = avg(side[k].acc); side[k].acpl = avg(side[k].loss); }
  return {moves, side};
}

/* ---------------- app state ---------------- */
const S = {stream: null, video: document.createElement("video"), frame: document.createElement("canvas"),
  region: store.get("region", null), cal: null, game: new Chess(), blackBottom: store.get("blackBottom", false),
  last: null, same: 0, stablePl: null, tracking: false, training: false, finished: false, lines: [],
  bestUci: null, timer: null, reviewing: false};
S.video.muted = true; S.video.playsInline = true;
const fctx = S.frame.getContext("2d", {willReadFrequently: true});
const engine = new Engine((req, lines) => { if (req.live) { S.lines = lines; renderLines(); } });
if (engine.err) setStatus("Engine could not start in this browser: " + engine.err.message, true);

function setStatus(t, bad) { const el = $("status"); el.textContent = t; el.className = bad ? "bad" : ""; }

/* ---------------- capture ---------------- */
async function share() {
  if (!navigator.mediaDevices?.getDisplayMedia) { setStatus("This browser cannot share the screen. Use Chrome, Edge or Firefox on a computer.", true); return; }
  try {
    S.stream = await navigator.mediaDevices.getDisplayMedia({video: {frameRate: 10, cursor: "never"}, audio: false});
  } catch (e) { setStatus("Screen sharing was cancelled or blocked (" + e.name + ").", true); return; }
  S.video.srcObject = S.stream; await S.video.play();
  S.stream.getVideoTracks()[0].addEventListener("ended", stopShare);
  $("btnShare").textContent = "Stop sharing";
  setStatus(S.region ? "Sharing. Board area remembered - calibrate on the starting position." : "Sharing. Drag a square around the board on the preview.");
  clearInterval(S.timer); S.timer = setInterval(tick, 250);
}
function stopShare() {
  S.stream?.getTracks().forEach(t => t.stop()); S.stream = null; clearInterval(S.timer);
  $("btnShare").textContent = "Share screen"; setStatus("Not sharing.");
}
function grabFrame(src) {             // src: video (real) or canvas (tests)
  const w = src.videoWidth || src.width, h = src.videoHeight || src.height;
  if (!w || !h) return false;
  if (S.frame.width !== w || S.frame.height !== h) { S.frame.width = w; S.frame.height = h; }
  fctx.drawImage(src, 0, 0); return true;
}
function tick(src) {
  if (!grabFrame(src instanceof HTMLCanvasElement ? src : S.video)) return;
  drawPreview();
  if (!S.region || !S.cal || !S.tracking || S.finished) return;
  const rd = readBoard(squareFeatures(S.frame, S.region), S.cal);
  S.reading = rd; drawPreview();
  if (rd.low) { S.same = 0; $("recog").textContent = rd.low + " unclear square(s) - waiting"; return; }
  if (rd.placement === S.last) S.same++; else { S.last = rd.placement; S.same = 1; }
  $("recog").textContent = "Reading OK" + (S.same < 3 ? " (confirming…)" : "");
  if (S.same === 3 && rd.placement !== S.stablePl) { S.stablePl = rd.placement; observe(rd.placement); }
}

/* ---------------- moves ---------------- */
const pl = () => S.game.fen().split(" ")[0];
function findMoves(target) {
  for (const m of S.game.moves({verbose: true})) {
    S.game.move(m); const hit = pl() === target; S.game.undo(); if (hit) return [m];
  }
  for (const m of S.game.moves({verbose: true})) {       // both sides moved between readings
    S.game.move(m);
    for (const m2 of S.game.moves({verbose: true})) { S.game.move(m2); const hit = pl() === target; S.game.undo(); if (hit) { S.game.undo(); return [m, m2]; } }
    S.game.undo();
  }
  return null;
}
function observe(placement) {
  if (placement === pl()) return;
  const ms = findMoves(placement);
  if (!ms) { setStatus("The board changed in a way no legal move explains. If the position was set up by hand, press 'Use screen position'.", true); return; }
  for (const m of ms) S.game.move(m);
  S.lastMove = ms[ms.length - 1]; S.bestUci = null; S.lines = [];
  setStatus("Move: " + ms.map(m => m.san).join(", ") + (S.game.game_over() ? " - game over" : ""));
  saveCurrent(); renderAll(); analyseLive();
}
function analyseLive() {
  renderLines();
  if (!S.training || S.finished || S.game.game_over()) { engine.stop(); return; }
  engine.analyse(S.game.fen(), {ms: +$("think").value * 1000, multipv: +$("mpv").value, live: true}, null);
}

/* ---------------- rendering ---------------- */
function drawPreview() {
  const pc = $("preview"), ctx = pc.getContext("2d");
  if (!S.frame.width) return;
  const sc = Math.min(pc.clientWidth / S.frame.width, 1);
  pc.width = Math.round(S.frame.width * sc); pc.height = Math.round(S.frame.height * sc); S.scale = sc;
  ctx.drawImage(S.frame, 0, 0, pc.width, pc.height);
  const r = S.drag || S.region; if (!r) return;
  const x = r.x * sc, y = r.y * sc, s = r.size * sc, q = s / 8;
  ctx.lineWidth = 2; ctx.strokeStyle = "#3b82f6"; ctx.strokeRect(x, y, s, s);
  if (S.reading && $("debug").checked) S.reading.conf.forEach((c, i) => {
    ctx.fillStyle = c < 0.35 ? "rgba(239,68,68,.45)" : "rgba(34,197,94,.18)";
    ctx.fillRect(x + (i % 8) * q, y + Math.floor(i / 8) * q, q, q);
  });
}
function renderBoard() {
  const g = placementGrid(pl(), S.blackBottom), el = $("board"), lm = S.lastMove;
  const best = S.training && S.bestUci ? [S.bestUci.slice(0, 2), S.bestUci.slice(2, 4)] : [];
  let h = "";
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const file = "abcdefgh"[S.blackBottom ? 7 - c : c], rank = S.blackBottom ? r + 1 : 8 - r, sq = file + rank, p = g[r][c];
    const cls = ["sq", isLight(r, c) ? "l" : "d", lm && (lm.from === sq || lm.to === sq) ? "lm" : "", best.includes(sq) ? "bm" : ""].join(" ");
    h += `<div class="${cls}">${p === "." ? "" : `<span class="${p === p.toUpperCase() ? "w" : "b"}">${GLYPH[p.toLowerCase()]}</span>`}</div>`;
  }
  el.innerHTML = h;
}
function fmt(l) { return l.mate != null ? (l.mate > 0 ? "#" : "#-") + Math.abs(l.mate) : (l.cp / 100 >= 0 ? "+" : "") + (l.cp / 100).toFixed(2); }
function pvSan(fen, pv, n) { const c = new Chess(fen), out = [];
  for (const u of pv.slice(0, n)) { const m = c.move({from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4]}); if (!m) break; out.push(m.san); }
  return out; }
function renderLines() {
  const el = $("lines");
  if (!S.training) { el.innerHTML = `<p class="muted">Live engine lines are off. Tick “Training board” only for a bot game, the demo or your own analysis. Games against people: press “End game &amp; review” when they finish.</p>`; S.bestUci = null; return; }
  if (S.game.game_over()) { el.innerHTML = `<p class="muted">Game over.</p>`; return; }
  if (!S.lines.length) { el.innerHTML = `<p class="muted">Thinking…</p>`; return; }
  const fen = S.game.fen(), wp = l => whitePov(l, fen);
  S.bestUci = S.lines[0].pv[0]; renderBoard();
  el.innerHTML = S.lines.map((l, i) => `<div class="line"><b>${fmt(wp(l))}</b> <span>${pvSan(fen, l.pv, 8).join(" ")}</span></div>`).join("")
    + `<p class="muted">depth ${S.lines[0].depth} · scores from White's side</p>`;
}
function renderMoves() {
  const h = S.game.history(); let t = "";
  for (let i = 0; i < h.length; i += 2) t += `<span>${i / 2 + 1}. ${h[i]} ${h[i + 1] || ""}</span> `;
  $("moves").innerHTML = t || `<span class="muted">No moves yet.</span>`;
  $("fen").value = S.game.fen();
}
function renderAll() { renderBoard(); renderMoves(); renderLines(); renderSaved(); }

/* ---------------- game controls ---------------- */
function newGame() {
  S.game = new Chess(); S.finished = false; S.lastMove = null; S.bestUci = null; S.lines = [];
  S.stablePl = START; S.training = false; $("training").checked = false; S.gameId = Date.now();
  S.tracking = true; engine.stop(); $("review").innerHTML = "";
  setStatus(S.cal ? "New game - tracking moves." : "New game. Calibrate first so moves can be read.");
  renderAll();
}
function useScreenPosition() {
  if (!S.reading || S.reading.low) { setStatus("No clear reading of the screen yet.", true); return; }
  const turn = $("turn").value, fen = `${S.reading.placement} ${turn} - - 0 1`;
  const c = new Chess(); if (!c.load(fen)) { setStatus("That position is not legal (" + fen + ").", true); return; }
  S.game = c; S.finished = false; S.stablePl = S.reading.placement; S.tracking = true; S.lastMove = null;
  setStatus("Position taken from the screen (" + (turn === "w" ? "White" : "Black") + " to move; castling and en passant unknown, set to none).");
  renderAll(); analyseLive();
}
function loadFen() {
  const c = new Chess(); if (!c.load($("fen").value.trim())) { setStatus("Invalid FEN.", true); return; }
  S.game = c; S.finished = false; S.stablePl = pl(); S.lastMove = null; renderAll(); analyseLive();
}
function undo() { if (S.game.undo()) { S.stablePl = pl(); S.lastMove = null; renderAll(); analyseLive(); } }
function calibrateNow() {
  if (!S.region || !S.frame.width) { setStatus("Share the screen and select the board first.", true); return; }
  S.cal = calibrate(squareFeatures(S.frame, S.region), S.blackBottom);
  setStatus(S.cal.msg, !S.cal.ok); if (!S.cal.ok) S.cal = null; else newGame();
}

/* ---------------- review & saved games ---------------- */
async function endAndReview() {
  if (!S.game.history().length) { setStatus("No moves to review.", true); return; }
  S.finished = true; S.training = false; $("training").checked = false; engine.stop(); renderLines();
  const hist = S.game.history({verbose: true}), c = new Chess();
  c.load(S.game.header().FEN || new Chess().fen());
  const fens = [c.fen()], sans = [], ucis = [];
  for (const m of hist) { c.move(m); fens.push(c.fen()); sans.push(m.san); ucis.push(m.from + m.to + (m.promotion || "")); }
  const evals = [], bests = [], ms = +$("reviewMs").value;
  $("review").innerHTML = `<p class="muted">Reviewing <span id="rp">0</span>/${fens.length}…</p>`;
  for (let i = 0; i < fens.length; i++) {
    const ch = new Chess(fens[i]), t = terminalEval(ch);
    if (t) { evals.push(t); bests.push(null); }
    else { const r = await engine.analyseKeep(fens[i], {ms, multipv: 1}); evals.push(whitePov(r.lines[0], fens[i])); bests.push(r.best); }
    const rp = $("rp"); if (rp) rp.textContent = i + 1;
  }
  const rv = reviewFromEvals(sans, ucis, fens, evals, bests);
  rv.bestSan = bests.map((b, i) => b ? pvSan(fens[i], [b], 1)[0] : null);
  S.lastReview = rv; showReview(rv); saveCurrent(rv);
}
function showReview(rv) {
  const side = (n, s) => s.accuracy == null ? "" : `<div><b>${n}</b>: accuracy ${s.accuracy.toFixed(1)}% · avg loss ${s.acpl.toFixed(0)} cp · ${s.c.inaccuracy} inaccuracies, ${s.c.mistake} mistakes, ${s.c.blunder} blunders</div>`;
  const sym = {inaccuracy: "?!", mistake: "?", blunder: "??"};
  $("review").innerHTML = side("White", rv.side.w) + side("Black", rv.side.b) + "<ol class='rv'>" +
    rv.moves.map(m => `<li class="${m.label}">${m.mover === "w" ? Math.ceil(m.ply / 2) + "." : Math.ceil(m.ply / 2) + "…"} ${m.san}${sym[m.label] || ""}` +
      (sym[m.label] ? ` <span class="muted">best was ${rv.bestSan[m.ply - 1] || "?"} (−${m.loss} cp)</span>` : "") + "</li>").join("") + "</ol>";
}
function pgn() { return S.game.pgn(); }
function saveCurrent(rv) {
  if (!S.game.history().length) return;
  const games = store.get("games", []), id = S.gameId || (S.gameId = Date.now());
  const g = {id, date: new Date(id).toLocaleString(), pgn: pgn(), moves: S.game.history().length,
             review: rv ? {w: rv.side.w.accuracy, b: rv.side.b.accuracy} : games.find(x => x.id === id)?.review || null};
  store.set("games", [g, ...games.filter(x => x.id !== id)].slice(0, 100)); renderSaved();
}
function renderSaved() {
  const games = store.get("games", []);
  $("saved").innerHTML = games.length ? games.map(g => `<li><span>${g.date} · ${Math.ceil(g.moves / 2)} moves${g.review ? ` · acc W ${g.review.w?.toFixed(0) ?? "-"}% / B ${g.review.b?.toFixed(0) ?? "-"}%` : ""}</span>
    <button data-copy="${g.id}">Copy PGN</button><button data-load="${g.id}">Open</button><button data-del="${g.id}">Delete</button></li>`).join("")
    : `<li class="muted">Games you play are saved here automatically (in this browser only).</li>`;
}
$("saved").addEventListener("click", async e => {
  const b = e.target.closest("button"); if (!b) return;
  const games = store.get("games", []), g = games.find(x => x.id === +(b.dataset.copy || b.dataset.load || b.dataset.del));
  if (!g) return;
  if (b.dataset.copy) { try { await navigator.clipboard.writeText(g.pgn); setStatus("PGN copied."); } catch { setStatus("Copy blocked by the browser.", true); } }
  if (b.dataset.del) { store.set("games", games.filter(x => x.id !== g.id)); renderSaved(); }
  if (b.dataset.load) { const c = new Chess(); c.load_pgn(g.pgn); S.game = c; S.gameId = g.id; S.finished = true; S.tracking = false; S.training = false; $("training").checked = false;
    S.stablePl = pl(); S.lastMove = null; $("review").innerHTML = ""; setStatus("Opened a saved game - press “End game & review” to review it."); renderAll(); }
});

/* ---------------- board-area selection on the preview ---------------- */
const pv = $("preview");
pv.addEventListener("pointerdown", e => {
  if (!S.frame.width) return; pv.setPointerCapture(e.pointerId);
  const r = pv.getBoundingClientRect(); S.p0 = {x: (e.clientX - r.left) / S.scale, y: (e.clientY - r.top) / S.scale};
});
pv.addEventListener("pointermove", e => {
  if (!S.p0) return; const r = pv.getBoundingClientRect();
  const x = (e.clientX - r.left) / S.scale, y = (e.clientY - r.top) / S.scale;
  const size = Math.max(Math.abs(x - S.p0.x), Math.abs(y - S.p0.y));
  S.drag = {x: Math.round(x < S.p0.x ? S.p0.x - size : S.p0.x), y: Math.round(y < S.p0.y ? S.p0.y - size : S.p0.y), size: Math.round(size)};
  drawPreview();
});
pv.addEventListener("pointerup", () => {
  if (S.drag && S.drag.size > 40) { S.region = S.drag; store.set("region", S.region); S.cal = null; setStatus("Board area set. Put the pieces in the starting position and press Calibrate."); }
  S.p0 = null; S.drag = null; drawPreview();
});
function nudge(dx, dy, ds) { if (!S.region) return; S.region = {x: S.region.x + dx, y: S.region.y + dy, size: Math.max(40, S.region.size + ds)}; store.set("region", S.region); S.cal = null; drawPreview(); }

/* ---------------- wiring ---------------- */
$("btnShare").onclick = () => S.stream ? stopShare() : share();
$("btnCal").onclick = calibrateNow;
$("btnNew").onclick = newGame;
$("btnScreenPos").onclick = useScreenPosition;
$("btnFen").onclick = loadFen;
$("btnUndo").onclick = undo;
$("btnReview").onclick = endAndReview;
$("btnPgn").onclick = async () => { try { await navigator.clipboard.writeText(pgn()); setStatus("PGN copied."); } catch { setStatus("Copy blocked by the browser.", true); } };
$("flip").checked = S.blackBottom;
$("flip").onchange = e => { S.blackBottom = e.target.checked; store.set("blackBottom", S.blackBottom); S.cal = null; setStatus("Orientation changed - calibrate again."); renderBoard(); };
$("training").onchange = e => { S.training = e.target.checked && !S.finished; if (!S.training) S.lines = []; analyseLive(); };
document.querySelectorAll("[data-nudge]").forEach(b => b.onclick = () => nudge(...b.dataset.nudge.split(",").map(Number)));
renderAll(); setStatus("Press “Share screen” and pick the window or tab with the board.");

/* test hooks (used by test.html only) */
window.CC = {S, engine, calibrate, readBoard, squareFeatures, reviewFromEvals, tick, observe, newGame, endAndReview,
             setRegion: r => { S.region = r; }, calibrateNow, analyseLive};
})();
