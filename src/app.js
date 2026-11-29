/*
 * app.js
 * ------
 * UI wiring for the single page app. All model logic lives in model.js /
 * features.js; this file only reads files, calls the pipeline and renders.
 *
 * Security note: every value that comes from the CSV (user agents, IPs,
 * error strings, JSON) is untrusted. It is ALWAYS passed through esc()
 * before being placed in HTML.
 */
(function () {
  'use strict';
  const { csv, ual, geo, features: F, model: M, transformer: TF, pretrained, examples } = window.UALC;
  const CLASSES = pretrained.meta.classes;
  const net = TF.FTTransformer.fromJSON(pretrained.transformer); // primary model
  const mlp = M.MLP.fromJSON(pretrained.mlp); // baseline, shown for comparison
  const scaler = pretrained.scaler;
  const TOKENS = ['[CLS]'].concat(F.FEATURES.map((f) => f.name));

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (v) => (v * 100).toFixed(1) + '%';

  const state = { ualText: null, enrText: null, results: [], filter: 'all', selected: null };

  // ------------------------------------------------------------------ header
  $('modelInfo').textContent =
    'FT-Transformer · 27 feature tokens + [CLS], d=' + net.cfg.d + ', ' + net.cfg.heads + ' heads, ' + net.cfg.blocks + ' block · ' + net.paramCount() + ' parameters · MLP baseline alongside · trained ' + pretrained.meta.trainedAt.slice(0, 10) + ' on synthetic UAL data';

  // -------------------------------------------------------------------- tabs
  $('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b) return;
    document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    ['classify', 'network', 'docs'].forEach((t) => $('tab-' + t).classList.toggle('hidden', t !== b.dataset.tab));
    if (b.dataset.tab === 'network') renderNetwork();
  });

  // ------------------------------------------------------------- file input
  function wireDrop(dropId, inputId, nameId, key) {
    const drop = $(dropId);
    const input = $(inputId);
    const load = (file) => {
      const r = new FileReader();
      r.onload = () => {
        state[key] = r.result;
        $(nameId).textContent = file.name + ' (' + Math.round(file.size / 1024) + ' KB)';
        $('btnRun').disabled = !state.ualText;
      };
      r.readAsText(file);
    };
    drop.addEventListener('click', () => input.click());
    drop.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && input.click());
    input.addEventListener('change', () => input.files[0] && load(input.files[0]));
    drop.addEventListener('dragover', (e) => {
      e.preventDefault();
      drop.classList.add('over');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('over');
      if (e.dataTransfer.files[0]) load(e.dataTransfer.files[0]);
    });
  }
  wireDrop('dropUal', 'fileUal', 'ualName', 'ualText');
  wireDrop('dropEnr', 'fileEnr', 'enrName', 'enrText');

  $('btnExample').addEventListener('click', () => {
    state.ualText = examples.ual;
    state.enrText = examples.enrichment;
    $('ualName').textContent = 'examples/sample_ual_user01.csv';
    $('enrName').textContent = 'examples/sample_ip_enrichment.csv';
    $('tz').value = -8;
    $('btnRun').disabled = false;
    run();
  });
  $('btnRun').addEventListener('click', run);
  $('btnExport').addEventListener('click', exportCsv);

  // --------------------------------------------------------------- pipeline
  function classify(row) {
    const x = F.standardize(row.raw, scaler);
    const cache = net.forward(x);
    const cls = M.argmax(cache.probs);
    const mlpProbs = mlp.predict(x);
    return Object.assign(row, { x, cache, probs: cache.probs, cls, attr: net.attribution(x, cls), mlpProbs, mlpCls: M.argmax(mlpProbs) });
  }

  function run() {
    const msg = $('parseMsg');
    try {
      const parsed = ual.eventsFromCSV(state.ualText);
      if (parsed.events.length === 0) {
        msg.innerHTML = '<span class="err">No UserLoggedIn / UserLoginFailed records found. Check that the file is a UAL export with an AuditData column (or flattened AuditData columns).</span>';
        return;
      }
      const enrichment = state.enrText ? geo.buildEnrichment(state.enrText) : null;
      const tz = Number($('tz').value) || 0;
      const rows = F.extract(parsed.events, { enrichment, tzOffsetHours: tz }).map(classify);
      state.results = rows;
      state.selected = null;
      msg.innerHTML =
        esc(parsed.events.length) + ' login records parsed, ' + esc(parsed.skipped) + ' non login rows skipped' +
        (parsed.errors.length ? ', <span class="err">' + esc(parsed.errors.length) + ' rows had errors (first: row ' + esc(parsed.errors[0].rowIndex) + ': ' + esc(parsed.errors[0].error) + ')</span>' : '') +
        '. Users: ' + esc(parsed.users.join(', ')) +
        (enrichment ? '. Enrichment entries: ' + esc(enrichment.size) : '. <b>No enrichment loaded</b>: location features unavailable.');
      $('btnExport').disabled = false;
      ['resultsPanel', 'tablePanel'].forEach((id) => $(id).classList.remove('hidden'));
      $('detailPanel').classList.add('hidden');
      renderSummary();
      renderTable();
    } catch (e) {
      msg.innerHTML = '<span class="err">Failed: ' + esc(e.message) + '</span>';
      console.error(e);
    }
  }

  // ---------------------------------------------------------------- summary
  function renderSummary() {
    const r = state.results;
    const c = [0, 1, 2].map((k) => r.filter((x) => x.cls === k).length);
    const cold = r.filter((x) => x.coldStart).length;
    $('summary').innerHTML =
      '<div class="stat"><div class="v">' + r.length + '</div><div class="k">login records</div></div>' +
      '<div class="stat mal"><div class="v">' + c[2] + '</div><div class="k">malicious</div></div>' +
      '<div class="stat susp"><div class="v">' + c[1] + '</div><div class="k">suspicious</div></div>' +
      '<div class="stat benign"><div class="v">' + c[0] + '</div><div class="k">benign</div></div>' +
      '<div class="stat"><div class="v">' + cold + '</div><div class="k">cold start (baseline &lt; ' + F.COLD_START_MIN + ' logins)</div></div>';
    const t0 = r[0].event.time;
    const t1 = r[r.length - 1].event.time;
    const span = Math.max(t1 - t0, 1);
    $('timeline').innerHTML = r
      .map((x, i) => '<div class="tick c' + x.cls + '" data-i="' + i + '" style="left:' + ((100 * (x.event.time - t0)) / span).toFixed(3) + '%" title="' + esc(new Date(x.event.time).toISOString() + ' ' + CLASSES[x.cls]) + '"></div>')
      .join('');
    $('timelineAxis').innerHTML = '<span>' + esc(new Date(t0).toISOString().slice(0, 16).replace('T', ' ')) + '</span><span>' + esc(new Date(t1).toISOString().slice(0, 16).replace('T', ' ')) + ' UTC</span>';
    $('timeline').onclick = (e) => {
      const t = e.target.closest('.tick');
      if (t) select(Number(t.dataset.i), true);
    };
  }

  // ------------------------------------------------------------------ table
  function renderTable() {
    const r = state.results;
    const counts = [0, 1, 2].map((k) => r.filter((x) => x.cls === k).length);
    const chips = [['all', 'All (' + r.length + ')'], ['flagged', 'Flagged (' + (counts[1] + counts[2]) + ')'], ['2', 'Malicious (' + counts[2] + ')'], ['1', 'Suspicious (' + counts[1] + ')'], ['0', 'Benign (' + counts[0] + ')']];
    $('filters').innerHTML = chips.map(([k, l]) => '<button class="chip' + (state.filter === k ? ' active' : '') + '" data-f="' + k + '">' + l + '</button>').join('');
    $('filters').onclick = (e) => {
      const b = e.target.closest('[data-f]');
      if (!b) return;
      state.filter = b.dataset.f;
      renderTable();
    };
    const show = (x) => state.filter === 'all' || (state.filter === 'flagged' ? x.cls > 0 : String(x.cls) === state.filter);
    const html = [];
    r.forEach((x, i) => {
      if (!show(x)) return;
      const e = x.event;
      const loc = x.geo.known ? [x.geo.city, x.geo.country].filter(Boolean).join(', ') : 'unknown';
      const org = x.geo.asnOrg ? ' · ' + x.geo.asnOrg : '';
      const client = (e.device.os || '?') + ' / ' + (e.device.browser || '?');
      html.push(
        '<tr data-i="' + i + '"' + (state.selected === i ? ' class="sel"' : '') + '>' +
          '<td class="num">' + (i + 1) + '</td>' +
          '<td class="mono">' + esc(new Date(e.time).toISOString().slice(0, 19).replace('T', ' ')) + '</td>' +
          '<td>' + esc(e.operation) + (x.coldStart ? '<span class="cold" title="User baseline still learning">cold</span>' : '') + '</td>' +
          '<td class="mono">' + esc(e.errorNumber) + '</td>' +
          '<td><span class="mono">' + esc(e.ip) + '</span><br><span class="muted">' + esc(loc + org) + '</span></td>' +
          '<td>' + esc(client) + '<br><span class="muted mono" title="' + esc(e.userAgent) + '">' + esc(e.userAgent.slice(0, 38) || '(empty UA)') + '</span></td>' +
          '<td><span class="badge c' + x.cls + '">' + CLASSES[x.cls] + '</span> <span class="muted">' + pct(x.probs[x.cls]) + '</span>' + pbar(x.probs) + '<span class="muted" style="font-size:11px">MLP baseline: ' + CLASSES[x.mlpCls] + '</span></td>' +
          '<td class="reasons">' + (x.reasons.length ? '<ul>' + x.reasons.slice(0, 4).map((s) => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '') + '</td>' +
          '</tr>'
      );
    });
    $('rows').innerHTML = html.join('') || '<tr><td colspan="8" class="muted">No rows match this filter.</td></tr>';
    $('rows').onclick = (e) => {
      const tr = e.target.closest('tr[data-i]');
      if (tr) select(Number(tr.dataset.i), false);
    };
  }

  function pbar(p) {
    return '<div class="pbar" title="benign ' + pct(p[0]) + ', suspicious ' + pct(p[1]) + ', malicious ' + pct(p[2]) + '">' + p.map((v, k) => '<span class="p' + k + '" style="width:' + (v * 100).toFixed(2) + '%"></span>').join('') + '</div>';
  }

  // ----------------------------------------------------------------- detail
  function select(i, scroll) {
    state.selected = i;
    document.querySelectorAll('#rows tr').forEach((tr) => tr.classList.toggle('sel', Number(tr.dataset.i) === i));
    if (scroll) {
      const tr = document.querySelector('#rows tr[data-i="' + i + '"]');
      if (tr) tr.scrollIntoView({ block: 'center' });
    }
    renderDetail(state.results[i]);
    $('detailPanel').classList.remove('hidden');
  }

  function neuronCells(values) {
    const max = Math.max(1e-6, ...values.map(Math.abs));
    return values
      .map((v, j) => {
        const a = Math.min(1, Math.abs(v) / max);
        return '<div class="neuron" title="neuron ' + j + '" style="background:color-mix(in srgb, var(--accent) ' + Math.round(a * 70) + '%, transparent)">' + j + '<br>' + v.toFixed(2) + '</div>';
      })
      .join('');
  }

  function renderDetail(x) {
    const e = x.event;
    const names = F.FEATURES.map((f) => f.name);
    const maxA = Math.max(1e-6, ...x.attr.map(Math.abs));
    const order = x.attr.map((v, i) => i).sort((a, b) => Math.abs(x.attr[b]) - Math.abs(x.attr[a]));
    const attrRows = order
      .map((i) => {
        const v = x.attr[i];
        const w = (Math.abs(v) / maxA) * 50;
        const fill = v >= 0 ? 'left:50%;width:' + w + '%' : 'left:' + (50 - w) + '%;width:' + w + '%';
        return (
          '<div class="attr-row" title="' + esc(F.FEATURES[i].desc) + '"><span class="name">' + names[i] + '</span>' +
          '<span class="bar"><span class="mid"></span><span class="fill ' + (v >= 0 ? 'pos' : 'neg') + '" style="' + fill + '"></span></span>' +
          '<span class="v" title="raw value">' + fmtRaw(x.raw[i]) + '</span><span class="v" title="contribution">' + (v >= 0 ? '+' : '') + v.toFixed(3) + '</span></div>'
        );
      })
      .join('');
    const logits = x.cache.z;
    const blk = x.cache.blocks[x.cache.blocks.length - 1].rows[0];
    let raw = '';
    try {
      const rec = csv.parse(state.ualText).records[e.rowIndex - 1];
      const key = Object.keys(rec).find((k) => k.toLowerCase() === 'auditdata');
      raw = key ? JSON.stringify(JSON.parse(rec[key]), null, 2) : JSON.stringify(rec, null, 2);
    } catch (err) {
      raw = '(unavailable)';
    }
    $('detail').innerHTML =
      '<div class="detail"><div>' +
      '<p><span class="badge c' + x.cls + '">' + CLASSES[x.cls] + '</span> ' + CLASSES.map((c, k) => esc(c) + ' ' + pct(x.probs[k])).join(' · ') + '</p>' +
      '<p class="muted">Contribution of each feature to the <b>' + CLASSES[x.cls] + '</b> score (gradient x standardized input on the class logit). Red pushes toward the verdict, blue pushes away. Columns: raw value, contribution in logit units.</p>' +
      attrRows +
      '</div><div>' +
      '<div class="kv">' +
      kv('Time (UTC)', new Date(e.time).toISOString()) + kv('User', e.user) + kv('Operation', e.operation) + kv('ErrorNumber', e.errorNumber + (e.logonError ? ' (' + e.logonError + ')' : '')) +
      kv('RequestType', e.requestType) + kv('IP', e.ip) + kv('Location', x.geo.known ? [x.geo.city, x.geo.country].filter(Boolean).join(', ') : 'unknown') +
      kv('ASN', [x.geo.asn, x.geo.asnOrg].filter(Boolean).join(' ')) + kv('Travel', x.distKm ? Math.round(x.distKm) + ' km, ' + Math.round(x.speedKmh) + ' km/h since last success' : 'n/a') +
      kv('User agent', e.userAgent || '(empty)') + kv('Device', [e.device.os, e.device.browser, e.device.id ? 'Id ' + e.device.id : 'no device Id'].filter(Boolean).join(' / ')) +
      kv('ApplicationId', e.applicationId) + kv('SessionId', e.sessionId) + kv('Cold start', x.coldStart ? 'yes, novelty features forced to 0' : 'no') +
      '</div>' +
      '<h2 style="margin-top:16px">[CLS] attention: where the model looked</h2>' + attentionTable(blk.P) +
      '<h2 style="margin-top:16px">Attention output Z (16, concat of 4 heads)</h2><div class="neurons">' + neuronCells(blk.Z) + '</div>' +
      '<h2>After attention + residual, U = [CLS] + Wo Z + bo</h2><div class="neurons">' + neuronCells(blk.U) + '</div>' +
      '<h2>Feed forward hidden, ReLU (32)</h2><div class="neurons">' + neuronCells(blk.hid) + '</div>' +
      '<h2>Block output Y = U + FFN (16)</h2><div class="neurons">' + neuronCells(blk.Y) + '</div>' +
      '<h2>Head: ReLU(LayerNorm(Y)) (16)</h2><div class="neurons">' + neuronCells(x.cache.r) + '</div>' +
      '<h2>Output logits z and softmax</h2><div class="kv">' + CLASSES.map((c, k) => kv(c, 'z=' + logits[k].toFixed(3) + '  p=' + x.probs[k].toFixed(4))).join('') +
      kv('MLP baseline', CLASSES[x.mlpCls] + ' (' + CLASSES.map((c, k) => c + ' ' + pct(x.mlpProbs[k])).join(', ') + ')') + '</div>' +
      '<h2 style="margin-top:16px">Raw AuditData</h2><pre class="json">' + esc(raw) + '</pre>' +
      '</div></div>';
    if (!$('tab-network').classList.contains('hidden')) renderNetwork();
  }
  /** Heads x tokens attention table, tokens sorted by mean attention. */
  function attentionTable(P) {
    const mean = TOKENS.map((_, j) => P.reduce((s, h) => s + h[j], 0) / P.length);
    const order = mean.map((_, j) => j).sort((a, b) => mean[b] - mean[a]);
    const max = Math.max(...P.flat());
    const cell = (v) => '<td style="background:color-mix(in srgb, var(--accent) ' + Math.round((v / max) * 75) + '%, transparent)">' + (v * 100).toFixed(1) + '%</td>';
    return '<p class="muted">Softmax weights of the [CLS] query over the 28 tokens, per head, sorted by mean. Attention shows where information was gathered; the contribution bars show what drove the verdict.</p>' +
      '<div style="max-height:260px;overflow:auto"><table class="heat"><thead><tr><th style="text-align:left">token</th>' + P.map((_, h) => '<th>head ' + h + '</th>').join('') + '<th>mean</th></tr></thead><tbody>' +
      order.map((j) => '<tr><th style="text-align:left">' + esc(TOKENS[j]) + '</th>' + P.map((h) => cell(h[j])).join('') + cell(mean[j]) + '</tr>').join('') + '</tbody></table></div>';
  }
  const kv = (k, v) => '<span class="k">' + esc(k) + '</span><span class="v">' + esc(v === '' ? '(none)' : v) + '</span>';
  const fmtRaw = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(2));

  // ----------------------------------------------------------------- export
  function exportCsv() {
    const headers = ['RowIndex', 'CreationTimeUTC', 'User', 'Operation', 'ErrorNumber', 'IP', 'Country', 'ASNOrg', 'UserAgent', 'Verdict', 'P_benign', 'P_suspicious', 'P_malicious', 'MLP_Verdict', 'MLP_P_malicious', 'ColdStart', 'Reasons'].concat(F.FEATURES.map((f) => 'f_' + f.name));
    const recs = state.results.map((x) => {
      const o = {
        RowIndex: x.event.rowIndex, CreationTimeUTC: new Date(x.event.time).toISOString(), User: x.event.user, Operation: x.event.operation, ErrorNumber: x.event.errorNumber,
        IP: x.event.ip, Country: x.geo.country || '', ASNOrg: x.geo.asnOrg || '', UserAgent: x.event.userAgent, Verdict: CLASSES[x.cls],
        P_benign: x.probs[0].toFixed(5), P_suspicious: x.probs[1].toFixed(5), P_malicious: x.probs[2].toFixed(5), MLP_Verdict: CLASSES[x.mlpCls], MLP_P_malicious: x.mlpProbs[2].toFixed(5), ColdStart: x.coldStart, Reasons: x.reasons.join('; '),
      };
      F.FEATURES.forEach((f, i) => (o['f_' + f.name] = x.raw[i]));
      return o;
    });
    const blob = new Blob([csv.stringify(headers, recs)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'alpham365_results.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------------------------------------------------------------- network
  /** Block diagram of the FT-Transformer, annotated with live values for the selected login. */
  function renderNetwork() {
    const sel = state.selected !== null ? state.results[state.selected] : null;
    const c = net.cfg;
    const boxes = [
      ['Input', '27 raw features x', 'from UAL + history'],
      ['Standardize', "x' = (x - mean) / std", 'training set scaler'],
      ['Feature tokenizer', "T_j = x'_j Wtok[j] + btok[j]", '27 tokens x ' + c.d + ', + [CLS] = 28 tokens'],
      ['Multi-head self-attention', c.heads + ' heads x ' + net.dh + ' dims, [CLS] query', 'softmax(QK^T / sqrt(' + net.dh + ')) V, then Wo'],
      ['Add (residual)', 'U = [CLS] + attention', ''],
      ['LayerNorm + FFN', c.d + ' -> ' + c.ffn + ' ReLU -> ' + c.d, 'Y = U + FFN(LN(U))'],
      ['Head', 'ReLU(LayerNorm(Y_[CLS]))', 'Wh: ' + c.d + ' -> 3'],
      ['Softmax', 'benign / suspicious / malicious', sel ? CLASSES.map((k, i) => k + ' ' + pct(sel.probs[i])).join(', ') : ''],
    ];
    const W = 1100;
    const bw = 300;
    const bh = 58;
    const gap = 22;
    const x0 = 60;
    const parts = [];
    boxes.forEach((b, i) => {
      const y = 20 + i * (bh + gap);
      const inBlock = i >= 3 && i <= 5;
      parts.push('<rect x="' + x0 + '" y="' + y + '" width="' + bw + '" height="' + bh + '" rx="8" fill="' + (inBlock ? 'color-mix(in srgb, var(--accent) 14%, transparent)' : 'var(--bg)') + '" stroke="var(--line)"/>');
      parts.push('<text x="' + (x0 + 12) + '" y="' + (y + 20) + '" font-size="13" font-weight="600" fill="var(--ink)">' + esc(b[0]) + '</text>');
      parts.push('<text x="' + (x0 + 12) + '" y="' + (y + 37) + '" font-size="11" font-family="ui-monospace,monospace" fill="var(--ink)">' + esc(b[1]) + '</text>');
      parts.push('<text x="' + (x0 + 12) + '" y="' + (y + 51) + '" font-size="10.5" fill="var(--muted)">' + esc(b[2]) + '</text>');
      if (i < boxes.length - 1) parts.push('<line x1="' + (x0 + bw / 2) + '" y1="' + (y + bh) + '" x2="' + (x0 + bw / 2) + '" y2="' + (y + bh + gap) + '" stroke="var(--muted)" stroke-width="1.5" marker-end="url(#arr)"/>');
    });
    const by = 20 + 3 * (bh + gap) - 10;
    parts.push('<rect x="' + (x0 - 14) + '" y="' + by + '" width="' + (bw + 28) + '" height="' + (3 * (bh + gap) - gap + 20) + '" rx="10" fill="none" stroke="var(--accent)" stroke-dasharray="5 4"/>');
    parts.push('<text x="' + (x0 + bw + 22) + '" y="' + (by + 16) + '" font-size="12" fill="var(--accent)">Transformer block x ' + c.blocks + '</text>');
    // Right side: attention heat map for the selected login, or mean attention
    const ax = 480;
    const P = sel ? sel.cache.blocks[sel.cache.blocks.length - 1].rows[0].P : null;
    parts.push('<text x="' + ax + '" y="30" font-size="13" font-weight="600" fill="var(--ink)">' + (P ? '[CLS] attention for row #' + (state.selected + 1) : 'Select a login on the Classify tab to see its attention map') + '</text>');
    if (P) {
      const cw = 60;
      const rh = 18;
      const max = Math.max(...P.flat());
      P.forEach((_, h) => parts.push('<text x="' + (ax + 200 + h * cw + cw / 2) + '" y="52" text-anchor="middle" font-size="11" fill="var(--muted)">head ' + h + '</text>'));
      TOKENS.forEach((t, j) => {
        const y = 60 + j * rh;
        parts.push('<text x="' + (ax + 192) + '" y="' + (y + 13) + '" text-anchor="end" font-size="11" font-family="ui-monospace,monospace" fill="var(--ink)">' + esc(t) + '</text>');
        P.forEach((row, h) => {
          const v = row[j];
          parts.push('<rect x="' + (ax + 200 + h * cw) + '" y="' + y + '" width="' + (cw - 2) + '" height="' + (rh - 2) + '" fill="var(--accent)" fill-opacity="' + (0.05 + 0.9 * (v / max)).toFixed(3) + '"><title>' + esc(t) + ' head ' + h + ': ' + (v * 100).toFixed(2) + '%</title></rect>');
        });
      });
    }
    const H = Math.max(20 + boxes.length * (bh + gap), P ? 60 + TOKENS.length * 18 + 10 : 0);
    $('netSvg').innerHTML =
      '<svg class="netsvg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="FT-Transformer diagram"><defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--muted)"/></marker></defs>' +
      parts.join('') + '</svg>';
    const tokParams = 2 * F.N_FEATURES * c.d + c.d;
    const attnParams = 4 * c.d * c.d + 4 * c.d;
    const ffnParams = 2 * c.d + c.ffn * c.d + c.ffn + c.d * c.ffn + c.d;
    const headParams = 2 * c.d + 3 * c.d + 3;
    $('archText').innerHTML =
      '<p>FT-Transformer (Gorishniy et al., 2021). Parameters: tokenizer ' + tokParams + ', attention ' + attnParams + ', feed forward ' + ffnParams + ', head ' + headParams + '. Total <b>' + net.paramCount() + '</b>. The MLP baseline (' + mlp.paramCount() + ' parameters) runs alongside for comparison.</p>';
    renderHeat();
  }

  /** Every parameter matrix of both models, selectable. */
  function paramList() {
    const p = net.p;
    const B = p.blocks[p.blocks.length - 1];
    const d = net.cfg.d;
    const dims = Array.from({ length: d }, (_, e) => 'e' + e);
    const hid = Array.from({ length: net.cfg.ffn }, (_, k) => 'f' + k);
    const feats = F.FEATURES.map((f) => f.name);
    const withBias = (Wm, b) => Wm.map((r, i) => r.concat([b[i]]));
    const list = [
      ['Tokenizer Wtok (27 x ' + d + ')', p.tokW, feats, dims],
      ['Tokenizer btok (27 x ' + d + ')', p.tokB, feats, dims],
      ['[CLS] token (' + d + ')', [p.cls], ['cls'], dims],
    ];
    ['Wq', 'Wk', 'Wv', 'Wo'].forEach((w) => list.push(['Attention ' + w + ' + bias (' + d + ' x ' + d + ')', withBias(B[w], B['b' + w.slice(1)]), dims.map((e, i) => w.slice(1) + i + ' h' + Math.floor(i / net.dh)), dims.concat(['bias'])]));
    list.push(['FFN LayerNorm gain / bias', [B.ln2G, B.ln2B], ['gain', 'bias'], dims]);
    list.push(['FFN W1 + b1 (' + net.cfg.ffn + ' x ' + d + ')', withBias(B.W1, B.b1), hid, dims.concat(['bias'])]);
    list.push(['FFN W2 + b2 (' + d + ' x ' + net.cfg.ffn + ')', withBias(B.W2, B.b2), dims, hid.concat(['bias'])]);
    list.push(['Head LayerNorm gain / bias', [p.head.lnG, p.head.lnB], ['gain', 'bias'], dims]);
    list.push(['Head Wh + bh (3 x ' + d + ')', withBias(p.head.W, p.head.b), CLASSES, dims.concat(['bias'])]);
    mlp.W.forEach((Wl, l) => {
      const inN = l === 0 ? feats : Wl[0].map((_, i) => 'H' + l + '_' + i);
      const outN = l === mlp.W.length - 1 ? CLASSES : Wl.map((_, j) => 'H' + (l + 1) + '_' + j);
      list.push(['MLP baseline W' + (l + 1) + ' + b' + (l + 1) + ' (' + Wl.length + ' x ' + Wl[0].length + ')', withBias(Wl, mlp.b[l]), outN, inN.concat(['bias'])]);
    });
    return list;
  }

  function renderHeat() {
    const sel = $('layerSel');
    const list = paramList();
    if (!sel.options.length) {
      sel.innerHTML = list.map((it, i) => '<option value="' + i + '">' + esc(it[0]) + '</option>').join('');
      sel.onchange = renderHeat;
    }
    const [, Mx, rowN, colN] = list[Number(sel.value)];
    let max = 0;
    Mx.forEach((r) => r.forEach((w) => (max = Math.max(max, Math.abs(w)))));
    const cell = (w) => '<td style="background:color-mix(in srgb, ' + (w >= 0 ? 'var(--pos)' : 'var(--neg)') + ' ' + Math.round((Math.abs(w) / max) * 60) + '%, transparent)">' + w.toFixed(3) + '</td>';
    let h = '<table class="heat"><thead><tr><th>row \\ col</th>' + colN.map((n) => '<th>' + esc(n) + '</th>').join('') + '</tr></thead><tbody>';
    Mx.forEach((r, i) => (h += '<tr><th style="text-align:left">' + esc(rowN[i]) + '</th>' + r.map(cell).join('') + '</tr>'));
    $('heat').innerHTML = h + '</tbody></table>';
  }

  // ------------------------------------------------------------------- docs
  (function renderDocs() {
    let h = '<table class="doc-table"><thead><tr><th>#</th><th>Feature (token)</th><th>Group</th><th>Type</th><th>Train mean</th><th>Train std</th><th>Definition</th></tr></thead><tbody>';
    F.FEATURES.forEach((f, i) => {
      h += '<tr><td>' + i + '</td><td class="mono">' + esc(f.name) + '</td><td>' + esc(f.group) + '</td><td>' + esc(f.kind) + '</td><td class="num">' + scaler.mean[i].toFixed(4) + '</td><td class="num">' + scaler.std[i].toFixed(4) + '</td><td>' + esc(f.desc) + '</td></tr>';
    });
    $('featDoc').innerHTML = '<div class="table-wrap" style="max-height:none">' + h + '</tbody></table></div>';
    const m = pretrained.meta;
    const t = m.transformer;
    const rows = Object.values(m.comparison)
      .map((c) => '<tr><td>' + esc(c.label) + '</td><td class="num">' + c.params + '</td><td class="num">' + c.valMacroF1.toFixed(4) + '</td><td class="num">' + c.testMacroF1.toFixed(4) + '</td><td class="num">' + c.testAcc.toFixed(4) + '</td></tr>')
      .join('');
    $('trainDoc').innerHTML =
      '<div class="kv">' +
      kv('Data', m.data.samples + ' synthetic UAL sign-ins (benign ' + m.data.byClass[0] + ', suspicious ' + m.data.byClass[1] + ', malicious ' + m.data.byClass[2] + ')') +
      kv('Split', 'by user: train ' + m.data.train + ', validation ' + m.data.val + ', test ' + m.data.test) +
      kv('Transformer optimizer', 'AdamW lr=' + m.config.lr + ' beta1=0.9 beta2=0.999 weight decay=' + m.config.weightDecay + ' batch=' + m.config.batchSize) +
      kv('Early stopping', 'validation macro F1, patience ' + m.config.patience + ', best epoch ' + t.bestEpoch) +
      kv('Class weights', m.classWeights.map((w, k) => CLASSES[k] + ' ' + w.toFixed(3)).join(', ')) +
      kv('Confusion (rows=actual)', t.confusion.map((r, k) => CLASSES[k] + ': ' + r.join(' / ')).join('   ')) +
      '</div><div class="table-wrap" style="max-height:none;margin-top:12px"><table><thead><tr><th>Model</th><th>Params</th><th>Val macro F1</th><th>Test macro F1</th><th>Test acc</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<p class="note" style="margin-top:12px">These scores measure agreement with synthetic scenario labels. They are not a measure of real world detection. Retrain on analyst labeled data from your tenant before operational use (docs/TRAINING.md).</p>';
  })();
})();
