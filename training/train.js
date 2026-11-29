#!/usr/bin/env node
/*
 * train.js
 * --------
 * End to end training pipeline:
 *
 *   1. Generate labeled synthetic UAL records           (training/synthetic.js)
 *   2. Serialize to CSV and parse back with ual.js       (proves the parser)
 *   3. Extract features with features.js                 (same code as the SPA)
 *   4. Split BY USER into train / validation / test 70/15/15 (no user leakage)
 *   5. Fit a standard scaler on TRAIN only
 *   6. Train, on identical splits:
 *        a. FT-Transformer, 1 block   (MAIN model, shipped in the app and Excel)
 *        b. FT-Transformer, 2 blocks  (depth comparison)
 *        c. MLP 27-16-8-3             (baseline, shipped as secondary verdict)
 *        d. Logistic regression       (baseline)
 *      All with balanced class weights and early stopping on validation
 *      macro F1 (best weights restored).
 *   7. Write:
 *        src/weights.js          trained Transformer + MLP, scaler, metadata
 *        docs/WEIGHTS.md         every Transformer parameter, human readable
 *        docs/WEIGHTS_MLP.md     every MLP parameter
 *        docs/EVALUATION.md      metrics for all four models, per scenario recall
 *        examples/*.csv          demo UAL export + enrichment + answer key
 *
 * Usage:  node training/train.js [--users 300] [--seed 1337] [--epochs 80] [--skip-deep 1]
 */
'use strict';

const fs = require('fs');
const path = require('path');

globalThis.UALC = globalThis.UALC || {};
const csv = require('../src/csv.js');
const geo = require('../src/geo.js');
const ual = require('../src/ual.js');
const F = require('../src/features.js');
const { MLP, argmax, rng } = require('../src/model.js');
const { FTTransformer } = require('../src/transformer.js');
const S = require('./synthetic.js');

const ROOT = path.join(__dirname, '..');
const CLASSES = ['benign', 'suspicious', 'malicious'];
const ARCH = [F.N_FEATURES, 16, 8, 3]; // MLP baseline
const TCFG = { nFeatures: F.N_FEATURES, d: 16, heads: 4, ffn: 32, blocks: 1, classes: 3 }; // main model

const args = process.argv.slice(2);
const arg = (k, d) => {
  const i = args.indexOf('--' + k);
  return i >= 0 ? Number(args[i + 1]) : d;
};
const CFG = {
  users: arg('users', 300),
  seed: arg('seed', 1337),
  epochs: arg('epochs', 80),
  patience: 10,
  lr: 0.001,
  batchSize: 64,
  l2: 1e-4, // MLP L2
  dropout: 0.1, // MLP dropout
  weightDecay: 1e-4, // Transformer AdamW decoupled weight decay
  skipDeep: arg('skip-deep', 0),
};

function log(...a) {
  console.log(...a);
}

// -------------------------------------------------------------------------
// 1-3. Data
// -------------------------------------------------------------------------
function buildDataset(opts) {
  const data = S.generate(opts);
  const ualText = csv.stringify(S.UAL_HEADERS, data.records.map((r) => r.row));
  const enrichText = csv.stringify(S.ENRICH_HEADERS, data.enrichment);
  const enrichment = geo.buildEnrichment(enrichText);
  const parsed = ual.eventsFromCSV(ualText);
  if (parsed.errors.length) throw new Error('Parser errors: ' + JSON.stringify(parsed.errors.slice(0, 3)));
  // Labels are keyed by IntraSystemId (record Id), which ual.js does not need, so read it from the row.
  const labelById = new Map();
  for (const r of data.records) {
    const a = JSON.parse(r.row.AuditData);
    labelById.set(a.Id, { label: r.label, scenario: r.scenario });
  }
  // ual.js sorted events; recover ids from the CSV row order.
  const { records: rawRows } = csv.parse(ualText);
  // Synthetic users live in many time zones. Hour features are computed in
  // each user's LOCAL zone so the network learns "working hours", not
  // "UTC hours". In the SPA the analyst sets the user's UTC offset.
  const rows = F.extract(parsed.events, { enrichment, tzByUser: data.tzByUser });
  const samples = rows.map((r) => {
    const id = JSON.parse(rawRows[r.event.rowIndex - 1].AuditData).Id;
    const meta = labelById.get(id);
    return { raw: r.raw, user: r.event.user, label: meta.label, scenario: meta.scenario, reasons: r.reasons };
  });
  return { samples, ualText, enrichText, data };
}

// -------------------------------------------------------------------------
// Metrics
// -------------------------------------------------------------------------
function confusion(model, X, Y) {
  const M = CLASSES.map(() => CLASSES.map(() => 0));
  const preds = [];
  for (let i = 0; i < X.length; i++) {
    const p = argmax(model.predict(X[i]));
    preds.push(p);
    M[Y[i]][p]++;
  }
  return { M, preds };
}
function metrics(M) {
  const per = CLASSES.map((_, k) => {
    const tp = M[k][k];
    const fp = M.reduce((s, row, i) => s + (i !== k ? row[k] : 0), 0);
    const fn = M[k].reduce((s, v, j) => s + (j !== k ? v : 0), 0);
    const precision = tp + fp ? tp / (tp + fp) : 0;
    const recall = tp + fn ? tp / (tp + fn) : 0;
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    return { precision, recall, f1, support: tp + fn };
  });
  const total = M.flat().reduce((a, b) => a + b, 0);
  const acc = CLASSES.reduce((s, _, k) => s + M[k][k], 0) / total;
  const macroF1 = per.reduce((s, p) => s + p.f1, 0) / per.length;
  return { per, acc, macroF1 };
}


// -------------------------------------------------------------------------
// Main
// -------------------------------------------------------------------------
function main() {
  log('Config', CFG, 'Transformer', TCFG);
  const { samples } = buildDataset({ users: CFG.users, seed: CFG.seed });
  const counts = CLASSES.map((_, k) => samples.filter((s) => s.label === k).length);
  log('Samples', samples.length, 'by class', counts);

  // 4. Split by user
  const users = Array.from(new Set(samples.map((s) => s.user)));
  const r = rng(CFG.seed + 1);
  for (let i = users.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [users[i], users[j]] = [users[j], users[i]];
  }
  const nTr = Math.floor(users.length * 0.7);
  const nVa = Math.floor(users.length * 0.15);
  const split = new Map();
  users.forEach((u, i) => split.set(u, i < nTr ? 'train' : i < nTr + nVa ? 'val' : 'test'));
  const part = (name) => samples.filter((s) => split.get(s.user) === name);
  const tr = part('train');
  const va = part('val');
  const te = part('test');

  // 5. Scaler on train only
  const scaler = F.fitScaler(tr.map((s) => s.raw));
  const prep = (arr) => ({ X: arr.map((s) => F.standardize(s.raw, scaler)), Y: arr.map((s) => s.label) });
  const TR = prep(tr);
  const VA = prep(va);
  const TE = prep(te);

  // Balanced class weights: n / (k * n_c)  (scikit-learn "balanced")
  const trCounts = CLASSES.map((_, k) => TR.Y.filter((y) => y === k).length);
  const classWeights = trCounts.map((c) => TR.Y.length / (CLASSES.length * Math.max(c, 1)));
  log('Train/val/test sizes', TR.X.length, VA.X.length, TE.X.length, 'class weights', classWeights.map((w) => w.toFixed(3)));

  // 6. Generic trainer with early stopping on validation macro F1
  function train(label, model, fitOpts, restore) {
    const t0 = Date.now();
    let best = { f1: -1, epoch: 0, json: null };
    const history = [];
    model.fit(TR.X, TR.Y, Object.assign({
      epochs: CFG.epochs, batchSize: CFG.batchSize, lr: CFG.lr, classWeights, seed: CFG.seed,
      onEpoch(rec, m) {
        const vm = metrics(confusion(m, VA.X, VA.Y).M);
        history.push(Object.assign({}, rec, { valMacroF1: vm.macroF1 }));
        if (vm.macroF1 > best.f1 + 1e-4) best = { f1: vm.macroF1, epoch: rec.epoch, json: JSON.stringify(m.toJSON()) };
        if (rec.epoch % 5 === 0) log(label, 'epoch', rec.epoch, 'loss', rec.loss.toFixed(4), 'trainAcc', rec.acc.toFixed(4), 'valMacroF1', vm.macroF1.toFixed(4));
        return rec.epoch - best.epoch >= CFG.patience;
      },
    }, fitOpts));
    const m = restore(JSON.parse(best.json));
    const ev = (D) => {
      const c = confusion(m, D.X, D.Y);
      return Object.assign({ M: c.M, preds: c.preds }, metrics(c.M));
    };
    const out = { label, model: m, bestEpoch: best.epoch, history, val: ev(VA), test: ev(TE), seconds: (Date.now() - t0) / 1000, params: m.paramCount() };
    log(label, 'best epoch', out.bestEpoch, 'test macroF1', out.test.macroF1.toFixed(4), 'acc', out.test.acc.toFixed(4), 'params', out.params, 'time', out.seconds.toFixed(0) + 's');
    return out;
  }
  const tOpts = { weightDecay: CFG.weightDecay };
  const runs = {};
  runs.ft1 = train('FT-Transformer (1 block)', new FTTransformer(Object.assign({}, TCFG, { seed: CFG.seed })), tOpts, (j) => FTTransformer.fromJSON(j));
  if (!CFG.skipDeep) runs.ft2 = train('FT-Transformer (2 blocks)', new FTTransformer(Object.assign({}, TCFG, { blocks: 2, seed: CFG.seed })), tOpts, (j) => FTTransformer.fromJSON(j));
  runs.mlp = train('MLP 27-16-8-3', new MLP({ sizes: ARCH, hiddenActivation: 'relu', seed: CFG.seed }), { l2: CFG.l2, dropout: CFG.dropout }, (j) => MLP.fromJSON(j));
  runs.lr = train('Logistic regression', new MLP({ sizes: [F.N_FEATURES, 3], seed: CFG.seed }), { l2: CFG.l2, dropout: 0 }, (j) => MLP.fromJSON(j));

  const main = runs.ft1;
  // Per scenario results on test (main model and MLP)
  const scen = {};
  te.forEach((s, i) => {
    const k = s.scenario;
    scen[k] = scen[k] || { n: 0, label: s.label, ft: [0, 0, 0], mlp: [0, 0, 0] };
    scen[k].n++;
    scen[k].ft[main.test.preds[i]]++;
    scen[k].mlp[runs.mlp.test.preds[i]]++;
  });

  // Global importance (gradient x input on the predicted logit) and mean [CLS] attention per token.
  const impFT = new Array(F.N_FEATURES).fill(0);
  const impMLP = new Array(F.N_FEATURES).fill(0);
  const attn = Array.from({ length: TCFG.heads }, () => new Array(F.N_FEATURES + 1).fill(0));
  TE.X.forEach((x) => {
    const cache = main.model.forward(x);
    const p = argmax(cache.probs);
    main.model.attribution(x, p).forEach((v, i) => (impFT[i] += Math.abs(v) / TE.X.length));
    main.model.clsAttention(cache).forEach((row, h) => row.forEach((v, j) => (attn[h][j] += v / TE.X.length)));
    const pm = argmax(runs.mlp.model.predict(x));
    runs.mlp.model.attribution(x, pm).forEach((v, i) => (impMLP[i] += Math.abs(v) / TE.X.length));
  });

  // 7. Outputs
  const summary = (run) => ({ macroF1: run.test.macroF1, accuracy: run.test.acc, confusion: run.test.M, bestEpoch: run.bestEpoch, params: run.params });
  const meta = {
    version: '2.0.0',
    trainedAt: new Date().toISOString(),
    classes: CLASSES,
    features: F.FEATURES.map((f) => f.name),
    primary: 'transformer',
    transformer: Object.assign({ name: 'FT-Transformer', config: main.model.cfg }, summary(main)),
    mlp: Object.assign({ name: 'MLP', architecture: ARCH }, summary(runs.mlp)),
    comparison: Object.fromEntries(Object.entries(runs).map(([k, v]) => [k, { label: v.label, params: v.params, testMacroF1: v.test.macroF1, testAcc: v.test.acc, valMacroF1: v.val.macroF1 }])),
    config: CFG,
    classWeights,
    data: { samples: samples.length, byClass: counts, train: TR.X.length, val: VA.X.length, test: TE.X.length },
  };
  const weightsObj = { meta, scaler, transformer: main.model.toJSON(), mlp: runs.mlp.model.toJSON() };
  const round = (k, v) => (typeof v === 'number' ? Math.round(v * 1e8) / 1e8 : v);
  fs.writeFileSync(
    path.join(ROOT, 'src', 'weights.js'),
    '/*\n * weights.js (GENERATED by training/train.js, do not edit by hand)\n * Trained FT-Transformer (primary), MLP baseline, input scaler and metadata.\n * Human readable tables: docs/WEIGHTS.md (Transformer), docs/WEIGHTS_MLP.md (MLP)\n */\n' +
      '(function (global) {\n  \'use strict\';\n  const NS = (global.UALC = global.UALC || {});\n  NS.pretrained = ' +
      JSON.stringify(weightsObj, round, 0) +
      ';\n  if (typeof module === \'object\' && module.exports) module.exports = NS.pretrained;\n})(typeof globalThis !== \'undefined\' ? globalThis : this);\n'
  );
  fs.writeFileSync(path.join(ROOT, 'docs', 'WEIGHTS.md'), weightsDocTransformer(main.model, scaler, meta, impFT, attn));
  fs.writeFileSync(path.join(ROOT, 'docs', 'WEIGHTS_MLP.md'), weightsDocMLP(runs.mlp.model, scaler, Object.assign({}, meta, { architecture: ARCH, paramCount: runs.mlp.params, bestEpoch: runs.mlp.bestEpoch }), impMLP));
  fs.writeFileSync(path.join(ROOT, 'docs', 'EVALUATION.md'), evalDoc(runs, scen, meta, impFT, impMLP, attn));
  writeExamples();
  log('Wrote src/weights.js, docs/WEIGHTS.md, docs/WEIGHTS_MLP.md, docs/EVALUATION.md, examples/');
}

// -------------------------------------------------------------------------
// Transformer weights document
// -------------------------------------------------------------------------
function mdMatrix(M, rowNames, colNames, corner) {
  const L = ['| ' + (corner || '') + ' | ' + colNames.join(' | ') + ' |', '|---|' + colNames.map(() => '---:').join('|') + '|'];
  M.forEach((row, i) => L.push('| `' + rowNames[i] + '` | ' + row.map(fmt).join(' | ') + ' |'));
  return L.join('\n');
}
function mdVector(v, names, label) {
  return mdMatrix([v], [label], names, '');
}

function weightsDocTransformer(model, scaler, meta, imp, attn) {
  const names = F.FEATURES.map((f) => f.name);
  const { d, heads, ffn } = model.cfg;
  const dh = d / heads;
  const dims = Array.from({ length: d }, (_, e) => 'e' + e);
  const hid = Array.from({ length: ffn }, (_, k) => 'f' + k);
  const p = model.p;
  const B = p.blocks[0];
  const L = [];
  L.push('# FT-Transformer weights and biases');
  L.push('');
  L.push('> GENERATED by `node training/train.js`. Regenerate after retraining. Values rounded to 4 decimals here; `src/weights.js` holds 8.');
  L.push('');
  L.push('Trained ' + meta.trainedAt + ', best epoch ' + meta.transformer.bestEpoch + ', **' + meta.transformer.params + ' trainable parameters**. Configuration: d = ' + d + ', heads = ' + heads + ' (head size ' + dh + '), FFN width = ' + ffn + ', blocks = ' + model.cfg.blocks + '. The MLP baseline weights are in [WEIGHTS_MLP.md](WEIGHTS_MLP.md).');
  L.push('');
  L.push('## How to read this file');
  L.push('');
  L.push('Every matrix is stored `W[out][in]`: row = output unit, column = input unit, and `y_o = b_o + sum_i W[o][i] * x_i`. Columns `e0..e15` are the dimensions of the model width d; `f0..f31` are FFN hidden units.');
  L.push('');
  L.push('```');
  L.push('x\'_j   = (x_j - mean_j) / std_j                        standardize (scaler below)');
  L.push('T_0    = cls                                          [CLS] token');
  L.push('T_j    = x\'_j * Wtok[j] + btok[j]                     feature token j = 1..27');
  L.push('Q_0    = Wq T_0 + bq        K_j = Wk T_j + bk        V_j = Wv T_j + bv     (no LayerNorm before attention in block 1)');
  L.push('P_h,j  = softmax_j( Q_0,h . K_j,h / sqrt(' + dh + ') )         head h uses dimensions 4h..4h+3');
  L.push('Z_h    = sum_j P_h,j V_j,h                            concat over heads -> Z (16)');
  L.push('U      = T_0 + Wo Z + bo                              residual');
  L.push('Y      = U + W2 ReLU( W1 LN2(U) + b1 ) + b2            feed forward + residual');
  L.push('z      = Wh ReLU( LNh(Y) ) + bh                       3 logits');
  L.push('p      = softmax(z)');
  L.push('```');
  L.push('');
  L.push('Only the [CLS] row is computed in the last (here: only) block because only [CLS] is read out. This is the FT-Transformer reference behaviour and gives identical results to computing all 28 rows.');
  L.push('');
  L.push('## Input scaler (fit on the training split only)');
  L.push('');
  L.push('| # | Feature | Mean | Std | Importance (mean abs grad x input) | Mean [CLS] attention, heads 0..' + (heads - 1) + ' |');
  L.push('|---|---|---|---|---|---|');
  names.forEach((n, i) => L.push('| ' + i + ' | `' + n + '` | ' + scaler.mean[i].toFixed(4) + ' | ' + scaler.std[i].toFixed(4) + ' | ' + imp[i].toFixed(4) + ' | ' + attn.map((a) => a[i + 1].toFixed(3)).join(' / ') + ' |'));
  L.push('| | `[CLS]` (self) | | | | ' + attn.map((a) => a[0].toFixed(3)).join(' / ') + ' |');
  L.push('');
  L.push('## Layer 1: feature tokenizer (' + (2 * names.length * d + d) + ' parameters)');
  L.push('');
  L.push('### Wtok: token weight per feature (27 x ' + d + ')');
  L.push('');
  L.push(mdMatrix(p.tokW, names, dims, 'feature \\ dim'));
  L.push('');
  L.push('### btok: token bias per feature (27 x ' + d + ')');
  L.push('');
  L.push(mdMatrix(p.tokB, names, dims, 'feature \\ dim'));
  L.push('');
  L.push('### [CLS] token (' + d + ')');
  L.push('');
  L.push(mdVector(p.cls, dims, 'cls'));
  L.push('');
  const qn = (pfx) => Array.from({ length: d }, (_, e) => pfx + e + ' (h' + Math.floor(e / dh) + ')');
  L.push('## Layer 2: multi-head self-attention (' + (4 * d * d + 4 * d) + ' parameters)');
  L.push('');
  [['Wq', 'bq', 'q'], ['Wk', 'bk', 'k'], ['Wv', 'bv', 'v'], ['Wo', 'bo', 'o']].forEach(([w, b, pf]) => {
    L.push('### ' + w + ' (' + d + ' x ' + d + ') and ' + b);
    L.push('');
    L.push(mdMatrix(B[w].map((row, i) => row.concat([B[b][i]])), w === 'Wo' ? dims.map((x) => 'o_' + x) : qn(pf), w === 'Wo' ? qn('z').concat(['**bias**']) : dims.concat(['**bias**']), 'out \\ in'));
    L.push('');
  });
  L.push('## Layer 3: position wise feed forward with LayerNorm (' + (2 * d + ffn * d + ffn + d * ffn + d) + ' parameters)');
  L.push('');
  L.push('### LN2 gain and bias');
  L.push('');
  L.push(mdMatrix([B.ln2G, B.ln2B], ['gain', 'bias'], dims, ''));
  L.push('');
  L.push('### W1 (' + ffn + ' x ' + d + ') and b1');
  L.push('');
  L.push(mdMatrix(B.W1.map((row, i) => row.concat([B.b1[i]])), hid, dims.concat(['**bias**']), 'hidden \\ in'));
  L.push('');
  L.push('### W2 (' + d + ' x ' + ffn + ') and b2');
  L.push('');
  L.push(mdMatrix(B.W2.map((row, i) => row.concat([B.b2[i]])), dims, hid.concat(['**bias**']), 'out \\ hidden'));
  L.push('');
  L.push('## Layer 4: classification head (' + (2 * d + 3 * d + 3) + ' parameters)');
  L.push('');
  L.push('### LNh gain and bias');
  L.push('');
  L.push(mdMatrix([p.head.lnG, p.head.lnB], ['gain', 'bias'], dims, ''));
  L.push('');
  L.push('### Wh (3 x ' + d + ') and bh');
  L.push('');
  L.push(mdMatrix(p.head.W.map((row, i) => row.concat([p.head.b[i]])), CLASSES, dims.concat(['**bias**']), 'class \\ in'));
  L.push('');
  return L.join('\n');
}

// -------------------------------------------------------------------------
// Evaluation document
// -------------------------------------------------------------------------
function evalDoc(runs, scen, meta, impFT, impMLP, attn) {
  const names = F.FEATURES.map((f) => f.name);
  const L = [];
  L.push('# Evaluation');
  L.push('');
  L.push('> GENERATED by `node training/train.js`. Numbers describe agreement with the synthetic scenario labels, not real world detection performance. See Limitations in the README.');
  L.push('');
  L.push('Dataset: ' + meta.data.samples + ' sign-in records (benign ' + meta.data.byClass[0] + ', suspicious ' + meta.data.byClass[1] + ', malicious ' + meta.data.byClass[2] + '), split **by user** 70/15/15 into ' + meta.data.train + ' / ' + meta.data.val + ' / ' + meta.data.test + ' records. All models use the same splits, scaler, class weights and early stopping rule.');
  L.push('');
  L.push('## Model comparison (test set)');
  L.push('');
  L.push('| Model | Parameters | Best epoch | Val macro F1 | Test macro F1 | Test accuracy | Train time |');
  L.push('|---|---:|---:|---:|---:|---:|---:|');
  Object.values(runs).forEach((r) => L.push('| ' + r.label + (r === runs.ft1 ? ' **(primary)**' : '') + ' | ' + r.params + ' | ' + r.bestEpoch + ' | ' + r.val.macroF1.toFixed(4) + ' | ' + r.test.macroF1.toFixed(4) + ' | ' + r.test.acc.toFixed(4) + ' | ' + r.seconds.toFixed(0) + ' s |'));
  L.push('');
  L.push('Research on tabular data (Gorishniy et al., 2021; Grinsztajn et al., 2022) finds FT-Transformer competitive with strong MLPs, with no architecture winning everywhere and simple baselines often close. Keep the simplest model that meets your needs once retrained on real data.');
  L.push('');
  Object.values(runs).forEach((r) => {
    L.push('## ' + r.label);
    L.push('');
    L.push('### Test set');
    L.push('');
    L.push(perTable(r.test));
    L.push('');
    L.push(cmTable(r.test.M));
    L.push('');
  });
  L.push('## Per scenario results on the test set');
  L.push('');
  L.push('Counts are predicted benign / suspicious / malicious.');
  L.push('');
  L.push('| Scenario | Intended class | Records | FT-Transformer correct | FT-Transformer predictions | MLP correct | MLP predictions |');
  L.push('|---|---|---:|---:|---|---:|---|');
  Object.keys(scen).sort().forEach((k) => {
    const s = scen[k];
    L.push('| `' + k + '` | ' + CLASSES[s.label] + ' | ' + s.n + ' | ' + ((100 * s.ft[s.label]) / s.n).toFixed(1) + '% | ' + s.ft.join(' / ') + ' | ' + ((100 * s.mlp[s.label]) / s.n).toFixed(1) + '% | ' + s.mlp.join(' / ') + ' |');
  });
  L.push('');
  L.push('## Global feature importance (test set, mean |gradient x input| on the predicted class logit)');
  L.push('');
  L.push('| Rank | Feature | FT-Transformer | Mean [CLS] attention (avg of heads) | MLP |');
  L.push('|---:|---|---:|---:|---:|');
  impFT.map((v, i) => ({ v, i })).sort((a, b) => b.v - a.v).forEach((x, r) => {
    const a = attn.reduce((s, h) => s + h[x.i + 1], 0) / attn.length;
    L.push('| ' + (r + 1) + ' | `' + names[x.i] + '` | ' + x.v.toFixed(4) + ' | ' + a.toFixed(3) + ' | ' + impMLP[x.i].toFixed(4) + ' |');
  });
  L.push('');
  L.push('Attention weight is not the same as importance: a token can receive little attention yet carry a large value vector. Use gradient x input for "why", attention for "where the model looked".');
  L.push('');
  L.push('## Training curve (FT-Transformer, 1 block)');
  L.push('');
  L.push('| Epoch | Weighted train loss | Train acc | Val macro F1 |');
  L.push('|---:|---:|---:|---:|');
  runs.ft1.history.forEach((h) => L.push('| ' + h.epoch + ' | ' + h.loss.toFixed(4) + ' | ' + h.acc.toFixed(4) + ' | ' + h.valMacroF1.toFixed(4) + ' |'));
  L.push('');
  return L.join('\n');
}


// -------------------------------------------------------------------------
// Example data for the SPA: one user, 30 days, known scenarios on known days
// -------------------------------------------------------------------------
function writeExamples() {
  const scenarioList = [
    { name: 'benign_new_phone', day: 14 },
    { name: 'susp_few_bad_passwords', day: 16 },
    { name: 'benign_business_trip', day: 18 },
    { name: 'susp_offhours_new_device', day: 20 },
    { name: 'mal_password_spray', day: 21 },
    { name: 'mal_aitm_token_replay', day: 23 },
    { name: 'susp_vpn_known_device', day: 24 },
    { name: 'mal_device_code_phish', day: 26 },
    { name: 'mal_impossible_travel', day: 27 },
    { name: 'mal_mfa_fatigue', day: 29 },
  ];
  const data = S.generate({
    users: 1, seed: 2026, days: 31, dropGeoRate: 0,
    fixedUsers: [{ upn: 'user01@example.com', home: S.CITIES[0] }],
    scenarioList,
  });
  const ex = path.join(ROOT, 'examples');
  fs.writeFileSync(path.join(ex, 'sample_ual_user01.csv'), csv.stringify(S.UAL_HEADERS, data.records.map((r) => r.row)));
  fs.writeFileSync(path.join(ex, 'sample_ip_enrichment.csv'), csv.stringify(S.ENRICH_HEADERS, data.enrichment));
  const key = data.records.map((r) => {
    const a = JSON.parse(r.row.AuditData);
    return { RecordId: a.Id, CreationTime: a.CreationTime, Operation: a.Operation, ErrorNumber: a.ErrorNumber, ClientIP: a.ActorIpAddress, ExpectedLabel: CLASSES[r.label], Scenario: r.scenario };
  });
  fs.writeFileSync(path.join(ex, 'sample_answer_key.csv'), csv.stringify(Object.keys(key[0]), key));
}


// -------------------------------------------------------------------------
// MLP weights document and shared tables
// -------------------------------------------------------------------------
const fmt = (v) => (v >= 0 ? ' ' : '') + v.toFixed(4);

function weightsDocMLP(model, scaler, meta, imp) {
  const names = F.FEATURES.map((f) => f.name);
  const L = [];
  L.push('# MLP baseline: weights and biases');
  L.push('');
  L.push('> GENERATED by `node training/train.js`. Regenerate after retraining. Values are rounded to 4 decimals here; `src/weights.js` (field `mlp`) holds 8. The primary model is the FT-Transformer, see [WEIGHTS.md](WEIGHTS.md).');
  L.push('');
  L.push('Trained ' + meta.trainedAt + ', best epoch ' + meta.bestEpoch + ', ' + meta.paramCount + ' trainable parameters.');
  L.push('');
  L.push('## How to read this file');
  L.push('');
  L.push('For layer `l`, neuron `j` computes');
  L.push('');
  L.push('```');
  L.push('z_j = b_j + sum_i ( W[j][i] * a_i )');
  L.push('a_j = ReLU(z_j) = max(0, z_j)        (hidden layers)');
  L.push('p   = softmax(z) = exp(z_k) / sum exp (output layer)');
  L.push('```');
  L.push('');
  L.push('`a_i` for the first layer is the **standardized** feature `(raw_i - mean_i) / std_i` using the scaler below. Row = receiving neuron, column = sending input. A large positive weight means "this input excites this neuron".');
  L.push('');
  L.push('## Input scaler (fit on the training split only)');
  L.push('');
  L.push('| # | Feature | Mean | Std | Global importance (mean abs grad x input) |');
  L.push('|---|---|---|---|---|');
  names.forEach((n, i) => L.push('| ' + i + ' | `' + n + '` | ' + scaler.mean[i].toFixed(4) + ' | ' + scaler.std[i].toFixed(4) + ' | ' + imp[i].toFixed(4) + ' |'));
  L.push('');
  const layerNames = ['Layer 1: input (' + meta.architecture[0] + ') to hidden H1 (16, ReLU)', 'Layer 2: H1 (16) to hidden H2 (8, ReLU)', 'Layer 3: H2 (8) to output (3, softmax)'];
  for (let l = 0; l < model.W.length; l++) {
    const inNames = l === 0 ? names : Array.from({ length: model.W[l][0].length }, (_, i) => 'H' + l + '_' + i);
    const outNames = l === model.W.length - 1 ? CLASSES : Array.from({ length: model.W[l].length }, (_, j) => 'H' + (l + 1) + '_' + j);
    L.push('## ' + layerNames[l]);
    L.push('');
    L.push('Shape `W' + (l + 1) + '`: ' + model.W[l].length + ' x ' + model.W[l][0].length + ', bias `b' + (l + 1) + '`: ' + model.b[l].length + '. Parameters: ' + (model.W[l].length * model.W[l][0].length + model.b[l].length) + '.');
    L.push('');
    if (l === 0) {
      // Transposed: features as rows is easier to read (27 rows x 16 cols)
      L.push('Transposed for readability: each row is an input feature, each column a hidden neuron of H1.');
      L.push('');
      L.push('| Input \\ Neuron | ' + outNames.join(' | ') + ' |');
      L.push('|---|' + outNames.map(() => '---:').join('|') + '|');
      inNames.forEach((n, i) => L.push('| `' + n + '` | ' + model.W[l].map((row) => fmt(row[i])).join(' | ') + ' |'));
      L.push('| **bias** | ' + model.b[l].map(fmt).join(' | ') + ' |');
    } else {
      L.push('| Neuron \\ Input | ' + inNames.join(' | ') + ' | **bias** |');
      L.push('|---|' + inNames.map(() => '---:').join('|') + '|---:|');
      outNames.forEach((n, j) => L.push('| `' + n + '` | ' + model.W[l][j].map(fmt).join(' | ') + ' | ' + fmt(model.b[l][j]) + ' |'));
    }
    L.push('');
  }
  L.push('## What the first hidden layer learned (top 4 inputs per neuron by |weight|)');
  L.push('');
  L.push('| Neuron | Strongest inputs |');
  L.push('|---|---|');
  model.W[0].forEach((row, j) => {
    const top = row.map((w, i) => ({ w, n: names[i] })).sort((a, b) => Math.abs(b.w) - Math.abs(a.w)).slice(0, 4);
    L.push('| H1_' + j + ' | ' + top.map((t) => '`' + t.n + '` (' + t.w.toFixed(2) + ')').join(', ') + ' |');
  });
  L.push('');
  return L.join('\n');
}


function cmTable(M) {
  const L = ['| Actual \\ Predicted | benign | suspicious | malicious |', '|---|---:|---:|---:|'];
  M.forEach((row, i) => L.push('| ' + CLASSES[i] + ' | ' + row.join(' | ') + ' |'));
  return L.join('\n');
}
function perTable(m) {
  const L = ['| Class | Precision | Recall | F1 | Support |', '|---|---:|---:|---:|---:|'];
  m.per.forEach((p, k) => L.push('| ' + CLASSES[k] + ' | ' + p.precision.toFixed(3) + ' | ' + p.recall.toFixed(3) + ' | ' + p.f1.toFixed(3) + ' | ' + p.support + ' |'));
  L.push('| **macro avg** | | | **' + m.macroF1.toFixed(3) + '** | |');
  return L.join('\n');
}


if (require.main === module) main();
module.exports = { buildDataset, metrics, confusion, writeExamples, CLASSES, ARCH, TCFG };
