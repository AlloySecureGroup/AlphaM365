#!/usr/bin/env node
/*
 * run-tests.js : dependency free test suite.  Usage: node tests/run-tests.js
 *  1. Backprop gradients match numerical (finite difference) gradients.
 *  2. Attribution (gradient x input on the class logit) matches finite differences.
 *  3. CSV parser handles quoted JSON with commas, quotes and newlines.
 *  4. UAL parser reads native and flattened layouts.
 *  5. FT-Transformer backprop (1 and 2 blocks) matches finite differences.
 *  6. The pretrained FT-Transformer and MLP classify the example file in line with its answer key.
 */
'use strict';
const fs = require('fs');
const path = require('path');
globalThis.UALC = {};
const csv = require('../src/csv.js');
const geo = require('../src/geo.js');
const ual = require('../src/ual.js');
const F = require('../src/features.js');
const { MLP, argmax } = require('../src/model.js');
const { FTTransformer, walk } = require('../src/transformer.js');
const W = require('../src/weights.js');

let fails = 0;
function check(name, ok, info) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (info ? '  (' + info + ')' : ''));
  if (!ok) fails++;
}

// 1 + 2. Gradient checks
{
  const m = new MLP({ sizes: [6, 5, 4, 3], seed: 3 });
  const x = [0.3, -1, 2, 0.5, -0.2, 1.1];
  const y = 2;
  const g = m.zeroGrads();
  m.backward(m.forward(x), y, 1, g);
  const loss = () => -Math.log(m.forward(x).probs[y]);
  let maxd = 0;
  for (let l = 0; l < m.W.length; l++)
    for (let j = 0; j < m.W[l].length; j++)
      for (let i = 0; i < m.W[l][j].length; i++) {
        const o = m.W[l][j][i];
        m.W[l][j][i] = o + 1e-5; const a = loss();
        m.W[l][j][i] = o - 1e-5; const b = loss();
        m.W[l][j][i] = o;
        maxd = Math.max(maxd, Math.abs((a - b) / 2e-5 - g.gW[l][j][i]));
      }
  check('backprop matches numerical gradient', maxd < 1e-6, 'max diff ' + maxd.toExponential(2));
  const at = m.attribution(x, 1);
  let md = 0;
  for (let i = 0; i < x.length; i++) {
    const xp = x.slice(); xp[i] += 1e-5;
    const xm = x.slice(); xm[i] -= 1e-5;
    const zl = (v) => { const z = m.forward(v).z; return z[z.length - 1][1]; };
    md = Math.max(md, Math.abs(((zl(xp) - zl(xm)) / 2e-5) * x[i] - at[i]));
  }
  check('attribution matches finite differences', md < 1e-6, 'max diff ' + md.toExponential(2));
}

// 3. CSV
{
  const t = 'a,b\r\n1,"{""k"":""v, w"",""n"":""line1\nline2""}"\r\n';
  const r = csv.parse(t).records;
  check('CSV quoted JSON with comma/newline', r.length === 1 && r[0].b === '{"k":"v, w","n":"line1\nline2"}');
}

// 4. UAL layouts
{
  const audit = { CreationTime: '2026-10-01T10:00:00', Operation: 'UserLoggedIn', RecordType: 15, UserId: 'a@b.com', ActorIpAddress: '1.2.3.4', ClientIP: '9.9.9.9', ErrorNumber: '0',
    ExtendedProperties: [{ Name: 'UserAgent', Value: 'axios/1.7.7' }, { Name: 'RequestType', Value: 'Cmsi:Cmsi' }], DeviceProperties: [{ Name: 'OS', Value: 'Windows10' }] };
  const native = csv.stringify(['CreationDate', 'UserIds', 'Operations', 'AuditData'], [{ CreationDate: '2026-10-01T10:00:00Z', UserIds: 'a@b.com', Operations: 'UserLoggedIn', AuditData: JSON.stringify(audit) }]);
  const e1 = ual.eventsFromCSV(native).events[0];
  check('native layout: ActorIpAddress preferred, ext props read', e1 && e1.ip === '1.2.3.4' && e1.userAgent === 'axios/1.7.7' && e1.requestType === 'Cmsi:Cmsi');
  const flat = 'CreationTime,UserId,Operation,ClientIP,UserAgent,RequestType,ErrorNumber,DeviceProperties.OS,Country\r\n2026-10-01T10:00:00,a@b.com,UserLoginFailed,5.6.7.8,python-requests/2.32.3,Login:login,50126,Linux,RU\r\n';
  const e2 = ual.eventsFromCSV(flat).events[0];
  check('flattened layout with enrichment column', e2 && e2.ip === '5.6.7.8' && e2.errorNumber === 50126 && e2.device.os === 'Linux' && e2.rowGeo.country === 'RU');
  const other = csv.stringify(['CreationDate', 'UserIds', 'Operations', 'AuditData'], [{ CreationDate: '2026-10-01', UserIds: 'a', Operations: 'FileAccessed', AuditData: '{"Operation":"FileAccessed","RecordType":6}' }]);
  check('non login records are skipped', ual.eventsFromCSV(other).skipped === 1);
}

// 5. Transformer gradient checks
for (const blocks of [1, 2]) {
  const m = new FTTransformer({ nFeatures: 5, d: 8, heads: 2, ffn: 6, blocks, classes: 3, seed: blocks + 3 });
  walk(m.p, (a) => { for (let i = 0; i < a.length; i++) a[i] += Math.sin(i * 7.3 + a.length) * 0.1; });
  const x = [0.3, -1.2, 2, 0.5, -0.7];
  const y = 1;
  const G = m.zeroGrads();
  const dx = m.backward(m.forward(x), y, 1, G);
  const loss = (v) => -Math.log(m.forward(v || x).probs[y]);
  const ps = [];
  const gs = [];
  walk(m.p, (a) => ps.push(a));
  walk(G, (a) => gs.push(a));
  let maxd = 0;
  ps.forEach((a, q) => {
    for (let i = 0; i < a.length; i++) {
      const o = a[i];
      a[i] = o + 1e-6; const l1 = loss();
      a[i] = o - 1e-6; const l2 = loss();
      a[i] = o;
      maxd = Math.max(maxd, Math.abs((l1 - l2) / 2e-6 - gs[q][i]));
    }
  });
  let mx = 0;
  for (let i = 0; i < x.length; i++) {
    const xp = x.slice(); xp[i] += 1e-6;
    const xm = x.slice(); xm[i] -= 1e-6;
    mx = Math.max(mx, Math.abs((loss(xp) - loss(xm)) / 2e-6 - dx[i]));
  }
  check('FT-Transformer ' + blocks + ' block backprop matches numerical gradient', maxd < 1e-6 && mx < 1e-6, 'params ' + maxd.toExponential(2) + ', inputs ' + mx.toExponential(2));
}

// 6. Example file vs answer key
{
  const ex = path.join(__dirname, '..', 'examples');
  const parsed = ual.eventsFromCSV(fs.readFileSync(path.join(ex, 'sample_ual_user01.csv'), 'utf8'));
  const enr = geo.buildEnrichment(fs.readFileSync(path.join(ex, 'sample_ip_enrichment.csv'), 'utf8'));
  const key = csv.parse(fs.readFileSync(path.join(ex, 'sample_answer_key.csv'), 'utf8')).records;
  const raw = csv.parse(fs.readFileSync(path.join(ex, 'sample_ual_user01.csv'), 'utf8')).records;
  const labelById = new Map(key.map((k) => [k.RecordId, k]));
  const net = FTTransformer.fromJSON(W.transformer);
  const mlp = MLP.fromJSON(W.mlp);
  let okMlp = 0;
  const rows = F.extract(parsed.events, { enrichment: enr, tzOffsetHours: -8 });
  const C = ['benign', 'suspicious', 'malicious'];
  let ok = 0;
  const byScen = {};
  for (const r of rows) {
    const id = JSON.parse(raw[r.event.rowIndex - 1].AuditData).Id;
    const k = labelById.get(id);
    const xs = F.standardize(r.raw, W.scaler);
    const p = C[argmax(net.predict(xs))];
    if (p === k.ExpectedLabel) ok++;
    if (C[argmax(mlp.predict(xs))] === k.ExpectedLabel) okMlp++;
    if (k.Scenario !== 'benign_normal') {
      byScen[k.Scenario] = byScen[k.Scenario] || [];
      byScen[k.Scenario].push(p);
    }
  }
  const acc = ok / rows.length;
  check('FT-Transformer example accuracy vs answer key >= 0.95', acc >= 0.95, (100 * acc).toFixed(1) + '% of ' + rows.length);
  check('MLP baseline example accuracy vs answer key >= 0.95', okMlp / rows.length >= 0.95, (100 * okMlp / rows.length).toFixed(1) + '%');
  for (const [s, ps] of Object.entries(byScen)) console.log('      ' + s.padEnd(30) + ps.join(', '));
}

console.log(fails ? fails + ' test(s) failed' : 'All tests passed');
process.exit(fails ? 1 : 0);
