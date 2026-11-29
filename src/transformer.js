/*
 * transformer.js
 * --------------
 * FT-Transformer (Feature Tokenizer + Transformer) for tabular data,
 * after Gorishniy, Rubachev, Khrulkov and Babenko, "Revisiting Deep Learning
 * Models for Tabular Data", NeurIPS 2021. Dependency free, with hand written
 * backpropagation verified against finite differences (tests/run-tests.js).
 *
 * Data flow for one login (shipped configuration: 27 features, d = 16,
 * 4 heads, FFN width 32, 1 block, 3 classes):
 *
 *   x' (27 standardized features)
 *     |
 *   Feature tokenizer        T_j = x'_j * Wtok[j] + btok[j]       j = 1..27  (27 tokens of size d)
 *   + [CLS] token            T_0 = cls                            (learned vector of size d)
 *     |                      -> token matrix T: 28 x d
 *   Transformer block (x L)
 *     a   = (first block ? T : LayerNorm(T))       first block has no attention LayerNorm, as in the paper
 *     Q,K,V = a Wq + bq, a Wk + bk, a Wv + bv
 *     per head h:  P_h = softmax( Q_h K_h^T / sqrt(d_h) ),  Z_h = P_h V_h
 *     O   = concat_h(Z_h) Wo + bo
 *     U   = T + O                                   residual
 *     F   = ReLU( LayerNorm(U) W1 + b1 ) W2 + b2    position wise feed forward
 *     Y   = U + F                                   residual
 *     (the LAST block only computes the [CLS] row, exactly as the paper does,
 *      because only [CLS] is read out)
 *     |
 *   Head                     z = Wh ReLU( LayerNorm(Y_0) ) + bh  (3 logits)
 *   Softmax                  p = softmax(z)
 *
 * Conventions
 *   - Every weight matrix is stored as W[out][in]: y_o = b_o + sum_i W[o][i] x_i.
 *     (Same convention as model.js and the Excel workbook.)
 *   - LayerNorm: y = g * (u - mean) / sqrt(var + 1e-5) + b, biased variance.
 *   - All parameters live in one plain object (see init()) so they serialize
 *     to JSON and can be laid out cell by cell in Excel.
 *
 * Training: weighted cross entropy, AdamW (decoupled weight decay on weight
 * matrices and token weights only), mini batches, early stopping in the
 * caller (training/train.js).
 */
(function (global) {
  'use strict';
  const NS = (global.UALC = global.UALC || {});
  const LN_EPS = 1e-5;

  // ------------------------------------------------------------------ utils
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function gaussian(rand) {
    let u = 0;
    let v = 0;
    while (u === 0) u = rand();
    while (v === 0) v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  const zeros = (n) => new Array(n).fill(0);
  const matrix = (r, c, f) => Array.from({ length: r }, (_, i) => Array.from({ length: c }, (_, j) => f(i, j)));
  function argmax(a) {
    let b = 0;
    for (let i = 1; i < a.length; i++) if (a[i] > a[b]) b = i;
    return b;
  }
  function softmax(z) {
    const m = Math.max.apply(null, z);
    const e = z.map((v) => Math.exp(v - m));
    const s = e.reduce((a, b) => a + b, 0);
    return e.map((v) => v / s);
  }

  /** y = W x + b with W[out][in]. */
  function linear(W, b, x) {
    const out = new Array(W.length);
    for (let o = 0; o < W.length; o++) {
      const r = W[o];
      let s = b[o];
      for (let i = 0; i < r.length; i++) s += r[i] * x[i];
      out[o] = s;
    }
    return out;
  }
  /** Backprop through linear: accumulate dW, db, and dx (if given). */
  function linearBack(W, x, dy, gW, gb, dx) {
    for (let o = 0; o < W.length; o++) {
      const g = dy[o];
      if (g === 0) continue;
      gb[o] += g;
      const r = W[o];
      const gr = gW[o];
      for (let i = 0; i < r.length; i++) {
        gr[i] += g * x[i];
        if (dx) dx[i] += r[i] * g;
      }
    }
  }
  function layerNorm(u, g, b) {
    const n = u.length;
    let mu = 0;
    for (const v of u) mu += v / n;
    let va = 0;
    for (const v of u) va += (v - mu) * (v - mu) / n;
    const inv = 1 / Math.sqrt(va + LN_EPS);
    const xhat = u.map((v) => (v - mu) * inv);
    return { y: xhat.map((v, i) => g[i] * v + b[i]), xhat, inv, mu, va };
  }
  /** Backprop through LayerNorm. Returns du; accumulates dg, db. */
  function layerNormBack(c, g, dy, gg, gb) {
    const n = dy.length;
    const dx = dy.map((v, i) => v * g[i]);
    let m1 = 0;
    let m2 = 0;
    for (let i = 0; i < n; i++) {
      gg[i] += dy[i] * c.xhat[i];
      gb[i] += dy[i];
      m1 += dx[i] / n;
      m2 += (dx[i] * c.xhat[i]) / n;
    }
    return dx.map((v, i) => c.inv * (v - m1 - c.xhat[i] * m2));
  }

  // --------------------------------------------------------------- model
  class FTTransformer {
    /**
     * @param {Object} cfg { nFeatures, d, heads, ffn, blocks, classes, seed }
     */
    constructor(cfg) {
      this.cfg = Object.assign({ d: 16, heads: 4, ffn: 32, blocks: 1, classes: 3, seed: 42 }, cfg);
      if (this.cfg.d % this.cfg.heads !== 0) throw new Error('d must be divisible by heads');
      this.p = this.init(this.cfg.seed);
    }

    get dh() {
      return this.cfg.d / this.cfg.heads;
    }

    /**
     * Initialization
     *   tokenizer Wtok, btok, cls : U(-1/sqrt(d), 1/sqrt(d))  (as in the FT-Transformer reference code)
     *   Wq, Wk, Wv, Wo, W2, Wh    : Glorot / Xavier normal  N(0, 2/(fan_in+fan_out))
     *   W1 (feeds ReLU)           : He normal               N(0, 2/fan_in)
     *   biases 0, LayerNorm gain 1 and bias 0
     */
    init(seed) {
      const { nFeatures: F, d, ffn, blocks, classes } = this.cfg;
      const rand = rng(seed);
      const uni = (s) => (rand() * 2 - 1) * s;
      const glorot = (o, i) => matrix(o, i, () => gaussian(rand) * Math.sqrt(2 / (i + o)));
      const he = (o, i) => matrix(o, i, () => gaussian(rand) * Math.sqrt(2 / i));
      const s = 1 / Math.sqrt(d);
      const p = {
        tokW: matrix(F, d, () => uni(s)),
        tokB: matrix(F, d, () => uni(s)),
        cls: Array.from({ length: d }, () => uni(s)),
        blocks: [],
        head: { lnG: new Array(d).fill(1), lnB: zeros(d), W: glorot(classes, d), b: zeros(classes) },
      };
      for (let l = 0; l < blocks; l++) {
        p.blocks.push({
          ln1G: new Array(d).fill(1), ln1B: zeros(d), // unused in block 0 (no attention LayerNorm)
          Wq: glorot(d, d), bq: zeros(d), Wk: glorot(d, d), bk: zeros(d), Wv: glorot(d, d), bv: zeros(d),
          Wo: glorot(d, d), bo: zeros(d),
          ln2G: new Array(d).fill(1), ln2B: zeros(d),
          W1: he(ffn, d), b1: zeros(ffn), W2: glorot(d, ffn), b2: zeros(d),
        });
      }
      return p;
    }

    paramCount() {
      let n = 0;
      walk(this.p, (arr, decay, name) => {
        if (!name.startsWith('blocks.0.ln1')) n += arr.length; // block 0 attention LN is not used
      });
      return n;
    }

    // ------------------------------------------------------------ forward
    /**
     * @param {number[]} x standardized features (length nFeatures)
     * @returns cache with probs, logits, attention maps and every intermediate
     */
    forward(x) {
      const p = this.p;
      const { d, heads } = this.cfg;
      const dh = this.dh;
      const scale = 1 / Math.sqrt(dh);
      // Feature tokenizer + [CLS]
      const T = [p.cls.slice()];
      for (let j = 0; j < x.length; j++) {
        const w = p.tokW[j];
        const b = p.tokB[j];
        const t = new Array(d);
        for (let e = 0; e < d; e++) t[e] = x[j] * w[e] + b[e];
        T.push(t);
      }
      let X = T;
      const blocks = [];
      for (let l = 0; l < p.blocks.length; l++) {
        const B = p.blocks[l];
        const last = l === p.blocks.length - 1;
        const first = l === 0;
        const n = X.length;
        const ln1 = first ? null : X.map((t) => layerNorm(t, B.ln1G, B.ln1B));
        const a = first ? X : ln1.map((c) => c.y);
        const K = a.map((t) => linear(B.Wk, B.bk, t));
        const V = a.map((t) => linear(B.Wv, B.bv, t));
        const qIdx = last ? [0] : Array.from({ length: n }, (_, i) => i);
        const rows = qIdx.map((i) => {
          const Q = linear(B.Wq, B.bq, a[i]);
          const S = [];
          const P = [];
          const Z = zeros(d);
          for (let h = 0; h < heads; h++) {
            const sh = new Array(n);
            for (let j = 0; j < n; j++) {
              let s = 0;
              for (let e = h * dh; e < (h + 1) * dh; e++) s += Q[e] * K[j][e];
              sh[j] = s * scale;
            }
            const ph = softmax(sh);
            for (let j = 0; j < n; j++) for (let e = h * dh; e < (h + 1) * dh; e++) Z[e] += ph[j] * V[j][e];
            S.push(sh);
            P.push(ph);
          }
          const O = linear(B.Wo, B.bo, Z);
          const U = X[i].map((v, e) => v + O[e]);
          const ln2 = layerNorm(U, B.ln2G, B.ln2B);
          const hpre = linear(B.W1, B.b1, ln2.y);
          const hid = hpre.map((v) => (v > 0 ? v : 0));
          const Fo = linear(B.W2, B.b2, hid);
          const Y = U.map((v, e) => v + Fo[e]);
          return { i, Q, S, P, Z, O, U, ln2, hpre, hid, F: Fo, Y };
        });
        blocks.push({ X, ln1, a, K, V, rows, first, last });
        X = rows.map((r) => r.Y);
      }
      const c = X[0];
      const lnh = layerNorm(c, p.head.lnG, p.head.lnB);
      const r = lnh.y.map((v) => (v > 0 ? v : 0));
      const z = linear(p.head.W, p.head.b, r);
      const probs = softmax(z);
      return { x, T, blocks, c, lnh, r, z, probs };
    }

    predict(x) {
      return this.forward(x).probs;
    }

    // ----------------------------------------------------------- backward
    /**
     * Backpropagate dL/dz (logit gradient) and accumulate parameter grads.
     * @returns {number[]} dL/dx (gradient wrt the standardized inputs)
     */
    backwardFromLogits(cache, dz, G) {
      const p = this.p;
      const { d, heads } = this.cfg;
      const dh = this.dh;
      const scale = 1 / Math.sqrt(dh);
      // Head
      const dr = zeros(d);
      linearBack(p.head.W, cache.r, dz, G.head.W, G.head.b, dr);
      const dlnh = dr.map((v, i) => (cache.lnh.y[i] > 0 ? v : 0));
      const dc = layerNormBack(cache.lnh, p.head.lnG, dlnh, G.head.lnG, G.head.lnB);
      // Blocks, last to first
      let dOut = [dc]; // gradients for the rows the last block produced
      for (let l = cache.blocks.length - 1; l >= 0; l--) {
        const Bc = cache.blocks[l];
        const B = p.blocks[l];
        const GB = G.blocks[l];
        const n = Bc.X.length;
        const dX = Bc.X.map(() => zeros(d));
        const da = Bc.a.map(() => zeros(d));
        const dK = Bc.a.map(() => zeros(d));
        const dV = Bc.a.map(() => zeros(d));
        Bc.rows.forEach((row, ri) => {
          const dY = dOut[ri];
          // Y = U + F
          const dU = dY.slice();
          const dhid = zeros(B.W1.length);
          linearBack(B.W2, row.hid, dY, GB.W2, GB.b2, dhid);
          const dhpre = dhid.map((v, k) => (row.hpre[k] > 0 ? v : 0));
          const dln2 = zeros(d);
          linearBack(B.W1, row.ln2.y, dhpre, GB.W1, GB.b1, dln2);
          const dU2 = layerNormBack(row.ln2, B.ln2G, dln2, GB.ln2G, GB.ln2B);
          for (let e = 0; e < d; e++) dU[e] += dU2[e];
          // U = X_i + O
          for (let e = 0; e < d; e++) dX[row.i][e] += dU[e];
          const dZ = zeros(d);
          linearBack(B.Wo, row.Z, dU, GB.Wo, GB.bo, dZ);
          const dQ = zeros(d);
          for (let h = 0; h < heads; h++) {
            const ph = row.P[h];
            const dP = new Array(n);
            for (let j = 0; j < n; j++) {
              let s = 0;
              for (let e = h * dh; e < (h + 1) * dh; e++) {
                s += dZ[e] * Bc.V[j][e];
                dV[j][e] += ph[j] * dZ[e];
              }
              dP[j] = s;
            }
            let dot = 0;
            for (let j = 0; j < n; j++) dot += ph[j] * dP[j];
            for (let j = 0; j < n; j++) {
              const ds = ph[j] * (dP[j] - dot) * scale;
              if (ds === 0) continue;
              for (let e = h * dh; e < (h + 1) * dh; e++) {
                dQ[e] += ds * Bc.K[j][e];
                dK[j][e] += ds * row.Q[e];
              }
            }
          }
          linearBack(B.Wq, Bc.a[row.i], dQ, GB.Wq, GB.bq, da[row.i]);
        });
        for (let j = 0; j < n; j++) {
          linearBack(B.Wk, Bc.a[j], dK[j], GB.Wk, GB.bk, da[j]);
          linearBack(B.Wv, Bc.a[j], dV[j], GB.Wv, GB.bv, da[j]);
          const dxa = Bc.first ? da[j] : layerNormBack(Bc.ln1[j], B.ln1G, da[j], GB.ln1G, GB.ln1B);
          for (let e = 0; e < d; e++) dX[j][e] += dxa[e];
        }
        dOut = dX;
      }
      // Tokenizer
      const dT = dOut;
      const dx = zeros(cache.x.length);
      for (let e = 0; e < d; e++) G.cls[e] += dT[0][e];
      for (let j = 0; j < cache.x.length; j++) {
        const t = dT[j + 1];
        for (let e = 0; e < d; e++) {
          G.tokW[j][e] += t[e] * cache.x[j];
          G.tokB[j][e] += t[e];
          dx[j] += t[e] * p.tokW[j][e];
        }
      }
      return dx;
    }

    /** Cross entropy backward for one sample (class weight w). */
    backward(cache, target, w, G) {
      const dz = cache.probs.map((pk, k) => (pk - (k === target ? 1 : 0)) * w);
      return this.backwardFromLogits(cache, dz, G);
    }

    zeroGrads() {
      return deepZero(this.p);
    }

    /**
     * gradient x input on the class logit (same method as the MLP).
     * Positive = pushed toward the class.
     */
    attribution(x, cls) {
      const cache = this.forward(x);
      const dz = cache.z.map((_, k) => (k === cls ? 1 : 0));
      const dx = this.backwardFromLogits(cache, dz, this.zeroGrads());
      return x.map((v, i) => v * dx[i]);
    }

    /** [CLS] attention of the last block: heads x 28 (index 0 = CLS itself). */
    clsAttention(cache) {
      const b = cache.blocks[cache.blocks.length - 1];
      return b.rows[0].P;
    }

    // ----------------------------------------------------------- training
    /**
     * Mini batch AdamW.
     * @param {number[][]} X standardized inputs
     * @param {number[]} Y labels
     * @param {Object} o { epochs, batchSize, lr, beta1, beta2, eps, weightDecay, classWeights, seed, onEpoch }
     */
    fit(X, Y, o) {
      o = Object.assign({ epochs: 60, batchSize: 64, lr: 1e-3, beta1: 0.9, beta2: 0.999, eps: 1e-8, weightDecay: 1e-4, classWeights: null, seed: 7, onEpoch: null }, o || {});
      const rand = rng(o.seed);
      const M = this.zeroGrads();
      const Vv = this.zeroGrads();
      const params = [];
      walk(this.p, (arr, decay) => params.push({ arr, decay }));
      const ms = [];
      walk(M, (arr) => ms.push(arr));
      const vs = [];
      walk(Vv, (arr) => vs.push(arr));
      const idx = X.map((_, i) => i);
      let t = 0;
      const history = [];
      for (let ep = 0; ep < o.epochs; ep++) {
        for (let i = idx.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [idx[i], idx[j]] = [idx[j], idx[i]];
        }
        let lossSum = 0;
        let correct = 0;
        for (let s = 0; s < idx.length; s += o.batchSize) {
          const batch = idx.slice(s, s + o.batchSize);
          const G = this.zeroGrads();
          for (const k of batch) {
            const w = o.classWeights ? o.classWeights[Y[k]] : 1;
            const cache = this.forward(X[k]);
            lossSum += -Math.log(Math.max(cache.probs[Y[k]], 1e-12)) * w;
            if (argmax(cache.probs) === Y[k]) correct++;
            this.backward(cache, Y[k], w, G);
          }
          const gs = [];
          walk(G, (arr) => gs.push(arr));
          t++;
          const n = batch.length;
          const c1 = 1 - Math.pow(o.beta1, t);
          const c2 = 1 - Math.pow(o.beta2, t);
          for (let q = 0; q < params.length; q++) {
            const { arr, decay } = params[q];
            const g = gs[q];
            const m = ms[q];
            const v = vs[q];
            for (let i = 0; i < arr.length; i++) {
              const gi = g[i] / n;
              m[i] = o.beta1 * m[i] + (1 - o.beta1) * gi;
              v[i] = o.beta2 * v[i] + (1 - o.beta2) * gi * gi;
              arr[i] -= o.lr * ((m[i] / c1) / (Math.sqrt(v[i] / c2) + o.eps) + (decay ? o.weightDecay * arr[i] : 0));
            }
          }
        }
        const rec = { epoch: ep + 1, loss: lossSum / X.length, acc: correct / X.length };
        history.push(rec);
        if (o.onEpoch && o.onEpoch(rec, this) === true) break;
      }
      return history;
    }

    toJSON() {
      return { type: 'ft-transformer', cfg: this.cfg, p: this.p };
    }
    static fromJSON(j) {
      const m = new FTTransformer(j.cfg);
      m.p = JSON.parse(JSON.stringify(j.p));
      return m;
    }
  }

  /**
   * Visit every numeric 1D array in a parameter tree.
   * decay = true for weight matrices and tokenizer weights (AdamW decay),
   * false for biases, LayerNorm parameters and the [CLS] token.
   */
  function walk(node, fn, name) {
    name = name || '';
    if (Array.isArray(node)) {
      if (node.length && typeof node[0] === 'number') {
        const leaf = name.split('.').pop();
        const isRowOfMatrix = /^\d+$/.test(leaf);
        const parent = isRowOfMatrix ? name.split('.').slice(-2, -1)[0] : leaf;
        const decay = /^(W|Wq|Wk|Wv|Wo|W1|W2|tokW)$/.test(parent);
        fn(node, decay, name);
      } else node.forEach((c, i) => walk(c, fn, name ? name + '.' + i : String(i)));
    } else if (node && typeof node === 'object') {
      for (const k of Object.keys(node)) walk(node[k], fn, name ? name + '.' + k : k);
    }
  }
  function deepZero(node) {
    if (Array.isArray(node)) return node.length && typeof node[0] === 'number' ? zeros(node.length) : node.map(deepZero);
    const o = {};
    for (const k of Object.keys(node)) o[k] = deepZero(node[k]);
    return o;
  }

  NS.transformer = { FTTransformer, layerNorm, softmax, argmax, walk };
  if (typeof module === 'object' && module.exports) module.exports = NS.transformer;
})(typeof globalThis !== 'undefined' ? globalThis : this);
