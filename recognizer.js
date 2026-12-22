/* Piece recognizer for any position (not just the start).
 * A small convolutional network that classifies each of the 64 squares of a board screenshot as
 * empty or one of the 12 pieces. The trained weights come from Elucidation's
 * ChessboardFenTensorflowJs / tensorflow_chessbot (MIT licence, see model/LICENSE-chessbot.txt);
 * the big layer is stored as 8-bit numbers to make the download 4 MB instead of 17 MB.
 * Plain JavaScript, no TensorFlow needed: about one second for a whole board. */
(() => {
"use strict";
const LABELS = "1KQRBNPkqrbnp";                 // 1 = empty
let weights = null, loading = null;

function load(url = "model/chessbot.bin") {
  if (weights) return Promise.resolve(weights);
  return loading = loading || fetch(url).then(r => { if (!r.ok) throw new Error("model " + r.status); return r.arrayBuffer(); }).then(buf => {
    let o = 0; const f = n => { const a = new Float32Array(buf, o, n); o += n * 4; return a; };
    const w = {c1: f(5 * 5 * 1 * 32), b1: f(32), c2: f(5 * 5 * 32 * 64), b2: f(64), s3: f(1024), b3: f(1024), w4: f(1024 * 13), b4: f(13)};
    w.q3 = new Int8Array(buf, o, 4096 * 1024);
    return weights = w;
  }).catch(e => { loading = null; throw e; });
}

/* SAME 5x5 convolution + bias + ReLU, then 2x2 max-pool. x: H*W*C (channels last). */
function convPool(x, H, C, k, b, O) {
  const y = new Float32Array(H * H * O), acc = new Float32Array(O);
  for (let r = 0; r < H; r++) for (let c = 0; c < H; c++) {
    acc.set(b);
    for (let ky = 0; ky < 5; ky++) { const rr = r + ky - 2; if (rr < 0 || rr >= H) continue;
      for (let kx = 0; kx < 5; kx++) { const cc = c + kx - 2; if (cc < 0 || cc >= H) continue;
        const xi = (rr * H + cc) * C, ki = (ky * 5 + kx) * C * O;
        for (let ci = 0; ci < C; ci++) { const v = x[xi + ci]; if (v === 0) continue;
          const kk = ki + ci * O; for (let o = 0; o < O; o++) acc[o] += v * k[kk + o]; } } }
    const yi = (r * H + c) * O; for (let o = 0; o < O; o++) y[yi + o] = acc[o] > 0 ? acc[o] : 0;
  }
  const h = H / 2, p = new Float32Array(h * h * O);
  for (let r = 0; r < h; r++) for (let c = 0; c < h; c++) for (let o = 0; o < O; o++) {
    const a = y[((2 * r) * H + 2 * c) * O + o], b2 = y[((2 * r) * H + 2 * c + 1) * O + o],
          d = y[((2 * r + 1) * H + 2 * c) * O + o], e = y[((2 * r + 1) * H + 2 * c + 1) * O + o];
    p[(r * h + c) * O + o] = Math.max(a, b2, d, e);
  }
  return p;
}
function tileProbs(tile) {                       // tile: 32*32 grey values 0..1 -> 13 probabilities
  const w = weights;
  const x1 = convPool(tile, 32, 1, w.c1, w.b1, 32), x2 = convPool(x1, 16, 32, w.c2, w.b2, 64);
  const h = new Float32Array(1024);
  for (let i = 0; i < 4096; i++) { const v = x2[i]; if (v === 0) continue; const qi = i * 1024; for (let j = 0; j < 1024; j++) h[j] += v * w.q3[qi + j]; }
  for (let j = 0; j < 1024; j++) { const v = h[j] * w.s3[j] + w.b3[j]; h[j] = v > 0 ? v : 0; }
  const z = Float32Array.from(w.b4);
  for (let j = 0; j < 1024; j++) { const v = h[j]; if (v === 0) continue; for (let o = 0; o < 13; o++) z[o] += v * w.w4[j * 13 + o]; }
  const m = Math.max(...z); let s = 0; for (let o = 0; o < 13; o++) { z[o] = Math.exp(z[o] - m); s += z[o]; }
  for (let o = 0; o < 13; o++) z[o] /= s;
  return z;
}
const cv = document.createElement("canvas"); cv.width = cv.height = 256;
const cx = cv.getContext("2d", {willReadFrequently: true});
/* src: video/canvas, reg: {x, y, size}. Returns 64 arrays of 13 probabilities, screen order (row 0 = top). */
async function recognise(src, reg) {
  await load();
  cx.imageSmoothingQuality = "high";
  cx.drawImage(src, reg.x, reg.y, reg.size, reg.size, 0, 0, 256, 256);
  const d = cx.getImageData(0, 0, 256, 256).data, out = [];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const t = new Float32Array(1024);
      for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
        const i = ((r * 32 + y) * 256 + c * 32 + x) * 4;
        t[y * 32 + x] = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
      }
      out.push(tileProbs(t));
    }
    await new Promise(res => setTimeout(res, 0));     // keep the page responsive
  }
  return out;
}
window.Recognizer = {load, recognise, LABELS};
})();
