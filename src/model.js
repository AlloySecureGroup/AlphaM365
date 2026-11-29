/*
 * model.js
 * --------
 * A dependency free multilayer perceptron (MLP), written so every number can
 * be inspected.
 *
 * Network used by this project (see docs/ARCHITECTURE.md):
 *
 *   input (N_FEATURES)  ->  Dense 16, ReLU  ->  Dense 8, ReLU  ->  Dense 3, Softmax
 *
 * Notation used throughout the code and docs:
 *   x        input vector (already standardized, see features.js)
 *   W[l]     weight matrix of layer l, shape [outSize][inSize]
 *            W[l][j][i] is the weight from input i to neuron j
 *   b[l]     bias vector of layer l, shape [outSize]
 *   z[l]     pre-activation:  z[l] = W[l] . a[l-1] + b[l]
 *   a[l]     activation:      a[l] = f(z[l]),  a[0] = x
 *
 * Training: softmax + categorical cross entropy, mini batch Adam
 * (Kingma and Ba, 2014), optional per class weights, L2 weight decay
 * (biases are not decayed), inverted dropout on hidden layers, early stopping
 * is handled by the caller (training/train.js).
 */
(function (global) {
  'use strict';
  const NS = (global.UALC = global.UALC || {});

  // ---------------------------------------------------------------------
  // Deterministic PRNG so training runs are reproducible (mulberry32).
  // ---------------------------------------------------------------------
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

  /** Standard normal sample via Box Muller. */
  function gaussian(rand) {
    let u = 0;
    let v = 0;
    while (u === 0) u = rand();
    while (v === 0) v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  // ---------------------------------------------------------------------
  // Activations
  // ---------------------------------------------------------------------
  const ACT = {
    relu: { f: (z) => (z > 0 ? z : 0), df: (z) => (z > 0 ? 1 : 0) },
    tanh: { f: (z) => Math.tanh(z), df: (z) => 1 - Math.tanh(z) ** 2 },
    linear: { f: (z) => z, df: () => 1 },
  };

  /** Numerically stable softmax (subtract the max before exponentiating). */
  function softmax(z) {
    const m = Math.max.apply(null, z);
    const e = z.map((v) => Math.exp(v - m));
    const s = e.reduce((p, c) => p + c, 0);
    return e.map((v) => v / s);
  }

  // ---------------------------------------------------------------------
  // MLP
  // ---------------------------------------------------------------------
  class MLP {
    /**
     * @param {Object} cfg
     * @param {number[]} cfg.sizes  Layer sizes including input and output, e.g. [26,16,8,3]
     * @param {string}   cfg.hiddenActivation 'relu' (default) or 'tanh'
     * @param {number}   cfg.seed  PRNG seed for initialization
     */
    constructor(cfg) {
      this.sizes = cfg.sizes.slice();
      this.hiddenActivation = cfg.hiddenActivation || 'relu';
      this.W = [];
      this.b = [];
      const rand = rng(cfg.seed || 42);
      for (let l = 1; l < this.sizes.length; l++) {
        const fanIn = this.sizes[l - 1];
        const fanOut = this.sizes[l];
        const isOutput = l === this.sizes.length - 1;
        // He initialization for ReLU layers: N(0, 2/fanIn).
        // Glorot (Xavier) for the softmax output and tanh: N(0, 2/(fanIn+fanOut)).
        const std =
          !isOutput && this.hiddenActivation === 'relu'
            ? Math.sqrt(2 / fanIn)
            : Math.sqrt(2 / (fanIn + fanOut));
        const Wl = [];
        for (let j = 0; j < fanOut; j++) {
          const row = new Array(fanIn);
          for (let i = 0; i < fanIn; i++) row[i] = gaussian(rand) * std;
          Wl.push(row);
        }
        this.W.push(Wl);
        // Small positive bias on ReLU units reduces "dead ReLU" at start.
        this.b.push(new Array(fanOut).fill(!isOutput && this.hiddenActivation === 'relu' ? 0.01 : 0));
      }
    }

    get numLayers() {
      return this.W.length;
    }

    /** Total trainable parameter count. */
    paramCount() {
      let n = 0;
      for (let l = 0; l < this.W.length; l++) n += this.W[l].length * this.W[l][0].length + this.b[l].length;
      return n;
    }

    /**
     * Forward pass.
     * @param {number[]} x standardized input
     * @param {Object} [opts] { dropout: p, rand: fn } dropout only during training
     * @returns {{z: number[][], a: number[][], masks: number[][], probs: number[]}}
     */
    forward(x, opts) {
      const dropout = (opts && opts.dropout) || 0;
      const rand = opts && opts.rand;
      const a = [x];
      const z = [];
      const masks = [];
      const act = ACT[this.hiddenActivation];
      for (let l = 0; l < this.W.length; l++) {
        const Wl = this.W[l];
        const bl = this.b[l];
        const prev = a[l];
        const zl = new Array(Wl.length);
        for (let j = 0; j < Wl.length; j++) {
          let s = bl[j];
          const row = Wl[j];
          for (let i = 0; i < row.length; i++) s += row[i] * prev[i];
          zl[j] = s;
        }
        z.push(zl);
        const isOutput = l === this.W.length - 1;
        if (isOutput) {
          a.push(softmax(zl));
          masks.push(null);
        } else {
          let al = zl.map(act.f);
          let mask = null;
          if (dropout > 0 && rand) {
            // Inverted dropout: scale kept units by 1/(1-p) so inference needs no change.
            mask = al.map(() => (rand() < dropout ? 0 : 1 / (1 - dropout)));
            al = al.map((v, k) => v * mask[k]);
          }
          masks.push(mask);
          a.push(al);
        }
      }
      return { z, a, masks, probs: a[a.length - 1] };
    }

    /** Convenience: class probabilities for one input. */
    predict(x) {
      return this.forward(x).probs;
    }

    /**
     * Backpropagation for one sample. Accumulates into grads.
     * For softmax + cross entropy the output delta is simply (p - y).
     * @param {Object} cache output of forward()
     * @param {number} target class index
     * @param {number} weight sample (class) weight
     * @param {Object} grads {gW, gb}
     */
    backward(cache, target, weight, grads) {
      const L = this.W.length;
      const act = ACT[this.hiddenActivation];
      let delta = cache.probs.map((p, k) => (p - (k === target ? 1 : 0)) * weight);
      for (let l = L - 1; l >= 0; l--) {
        const prev = cache.a[l];
        const gWl = grads.gW[l];
        const gbl = grads.gb[l];
        for (let j = 0; j < delta.length; j++) {
          gbl[j] += delta[j];
          const row = gWl[j];
          for (let i = 0; i < prev.length; i++) row[i] += delta[j] * prev[i];
        }
        if (l > 0) {
          const zPrev = cache.z[l - 1];
          const mask = cache.masks[l - 1];
          const next = new Array(prev.length).fill(0);
          for (let i = 0; i < prev.length; i++) {
            let s = 0;
            for (let j = 0; j < delta.length; j++) s += this.W[l][j][i] * delta[j];
            let d = s * act.df(zPrev[i]);
            if (mask) d *= mask[i];
            next[i] = d;
          }
          delta = next;
        }
      }
    }

    zeroGrads() {
      return {
        gW: this.W.map((Wl) => Wl.map((r) => new Array(r.length).fill(0))),
        gb: this.b.map((bl) => new Array(bl.length).fill(0)),
      };
    }

    /**
     * Train with mini batch Adam.
     * @param {number[][]} X
     * @param {number[]} Y class indices
     * @param {Object} o options, see defaults below
     * @returns {Object[]} per epoch history (loss, acc)
     */
    fit(X, Y, o) {
      o = Object.assign(
        {
          epochs: 60,
          batchSize: 32,
          lr: 0.001, // Adam default learning rate
          beta1: 0.9,
          beta2: 0.999,
          eps: 1e-8,
          l2: 1e-4, // weight decay coefficient (lambda)
          dropout: 0.1,
          classWeights: null,
          seed: 7,
          onEpoch: null, // (epoch, model) => boolean (return true to stop)
        },
        o || {}
      );
      const rand = rng(o.seed);
      const m = this.zeroGrads();
      const v = this.zeroGrads();
      let t = 0;
      const idx = X.map((_, i) => i);
      const history = [];
      for (let ep = 0; ep < o.epochs; ep++) {
        // Fisher Yates shuffle each epoch.
        for (let i = idx.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          const tmp = idx[i];
          idx[i] = idx[j];
          idx[j] = tmp;
        }
        let lossSum = 0;
        let correct = 0;
        for (let s = 0; s < idx.length; s += o.batchSize) {
          const batch = idx.slice(s, s + o.batchSize);
          const g = this.zeroGrads();
          for (const k of batch) {
            const cw = o.classWeights ? o.classWeights[Y[k]] : 1;
            const cache = this.forward(X[k], { dropout: o.dropout, rand });
            lossSum += -Math.log(Math.max(cache.probs[Y[k]], 1e-12)) * cw;
            if (argmax(cache.probs) === Y[k]) correct++;
            this.backward(cache, Y[k], cw, g);
          }
          t++;
          const n = batch.length;
          for (let l = 0; l < this.W.length; l++) {
            for (let j = 0; j < this.W[l].length; j++) {
              for (let i = 0; i < this.W[l][j].length; i++) {
                const grad = g.gW[l][j][i] / n + o.l2 * this.W[l][j][i];
                m.gW[l][j][i] = o.beta1 * m.gW[l][j][i] + (1 - o.beta1) * grad;
                v.gW[l][j][i] = o.beta2 * v.gW[l][j][i] + (1 - o.beta2) * grad * grad;
                const mh = m.gW[l][j][i] / (1 - Math.pow(o.beta1, t));
                const vh = v.gW[l][j][i] / (1 - Math.pow(o.beta2, t));
                this.W[l][j][i] -= (o.lr * mh) / (Math.sqrt(vh) + o.eps);
              }
              const gradb = g.gb[l][j] / n; // no weight decay on biases
              m.gb[l][j] = o.beta1 * m.gb[l][j] + (1 - o.beta1) * gradb;
              v.gb[l][j] = o.beta2 * v.gb[l][j] + (1 - o.beta2) * gradb * gradb;
              const mh = m.gb[l][j] / (1 - Math.pow(o.beta1, t));
              const vh = v.gb[l][j] / (1 - Math.pow(o.beta2, t));
              this.b[l][j] -= (o.lr * mh) / (Math.sqrt(vh) + o.eps);
            }
          }
        }
        const rec = { epoch: ep + 1, loss: lossSum / X.length, acc: correct / X.length };
        history.push(rec);
        if (o.onEpoch && o.onEpoch(rec, this) === true) break;
      }
      return history;
    }

    /**
     * Per feature attribution for one class using gradient x input on the
     * class LOGIT z_cls (not the probability). Probabilities saturate near
     * 0 or 1, which drives probability gradients to ~0 exactly for the most
     * confident (and most interesting) verdicts; logits do not saturate.
     * Because inputs are standardized (0 = training mean), x_i * dz_cls/dx_i
     * approximates how far feature i pushed the class score away from an
     * "average" login. Positive = pushed toward the class.
     * For a stricter, baseline anchored method see Integrated Gradients
     * (Sundararajan et al., 2017); docs/ARCHITECTURE.md discusses both.
     * @param {number[]} x standardized input
     * @param {number} cls class index to explain
     * @returns {number[]} attribution per input feature
     */
    attribution(x, cls) {
      const cache = this.forward(x);
      const L = this.W.length;
      const act = ACT[this.hiddenActivation];
      // d z_cls / d z_out = one hot vector for cls
      let delta = cache.probs.map((_, k) => (k === cls ? 1 : 0));
      for (let l = L - 1; l >= 0; l--) {
        const prevLen = cache.a[l].length;
        const next = new Array(prevLen).fill(0);
        for (let i = 0; i < prevLen; i++) {
          let s = 0;
          for (let j = 0; j < delta.length; j++) s += this.W[l][j][i] * delta[j];
          next[i] = l > 0 ? s * act.df(cache.z[l - 1][i]) : s;
        }
        delta = next;
      }
      return x.map((xi, i) => xi * delta[i]);
    }

    toJSON() {
      return { sizes: this.sizes, hiddenActivation: this.hiddenActivation, W: this.W, b: this.b };
    }

    static fromJSON(j) {
      const m = new MLP({ sizes: j.sizes, hiddenActivation: j.hiddenActivation });
      m.W = j.W.map((Wl) => Wl.map((r) => r.slice()));
      m.b = j.b.map((bl) => bl.slice());
      return m;
    }
  }

  function argmax(arr) {
    let best = 0;
    for (let i = 1; i < arr.length; i++) if (arr[i] > arr[best]) best = i;
    return best;
  }

  NS.model = { MLP, softmax, argmax, rng, gaussian, ACT };
  if (typeof module === 'object' && module.exports) module.exports = NS.model;
})(typeof globalThis !== 'undefined' ? globalThis : this);
