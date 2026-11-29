#!/usr/bin/env node
/*
 * export_features.js
 * ------------------
 * Runs the example UAL export through the parser + feature extractor and
 * writes one row per login with the 27 RAW feature values, plus the
 * FT-Transformer (JS_P_*) and MLP baseline (MLP_P_*) probabilities. This file feeds the Excel workbook
 * (training/export_excel.py) and is the reference used to prove the
 * spreadsheet computes exactly what the web app computes.
 *
 * Output: examples/sample_features.csv
 * Usage:  node training/export_features.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
globalThis.UALC = {};
const csv = require('../src/csv.js');
const geo = require('../src/geo.js');
const ual = require('../src/ual.js');
const F = require('../src/features.js');
const { MLP } = require('../src/model.js');
const { FTTransformer } = require('../src/transformer.js');
const W = require('../src/weights.js');

const ex = path.join(__dirname, '..', 'examples');
const text = fs.readFileSync(path.join(ex, 'sample_ual_user01.csv'), 'utf8');
const rawRows = csv.parse(text).records;
const key = new Map(csv.parse(fs.readFileSync(path.join(ex, 'sample_answer_key.csv'), 'utf8')).records.map((k) => [k.RecordId, k]));
const enr = geo.buildEnrichment(fs.readFileSync(path.join(ex, 'sample_ip_enrichment.csv'), 'utf8'));
const rows = F.extract(ual.eventsFromCSV(text).events, { enrichment: enr, tzOffsetHours: -8 });
const net = FTTransformer.fromJSON(W.transformer);
const mlp = MLP.fromJSON(W.mlp);
const headers = ['RowID', 'CreationTimeUTC', 'User', 'IP', 'ExpectedLabel', 'Scenario', 'JS_P_benign', 'JS_P_suspicious', 'JS_P_malicious', 'MLP_P_benign', 'MLP_P_suspicious', 'MLP_P_malicious'].concat(F.FEATURES.map((f) => 'f_' + f.name));
const out = rows.map((r, i) => {
  const id = JSON.parse(rawRows[r.event.rowIndex - 1].AuditData).Id;
  const k = key.get(id);
  const xs = F.standardize(r.raw, W.scaler);
  const p = net.predict(xs);
  const q = mlp.predict(xs);
  const o = { RowID: i + 1, CreationTimeUTC: new Date(r.event.time).toISOString().slice(0, 19).replace('T', ' '), User: r.event.user, IP: r.event.ip,
    ExpectedLabel: k.ExpectedLabel, Scenario: k.Scenario, JS_P_benign: p[0], JS_P_suspicious: p[1], JS_P_malicious: p[2], MLP_P_benign: q[0], MLP_P_suspicious: q[1], MLP_P_malicious: q[2] };
  F.FEATURES.forEach((f, j) => (o['f_' + f.name] = r.raw[j]));
  return o;
});
fs.writeFileSync(path.join(ex, 'sample_features.csv'), csv.stringify(headers, out));
console.log('Wrote examples/sample_features.csv with', out.length, 'rows');
