/*
 * features.js
 * -----------
 * Converts normalized UAL login events (see ual.js) into the numeric input
 * vector consumed by the neural network.
 *
 * Design principles (see docs/FEATURES.md for the long form):
 *   - High cardinality strings (IP, user agent, device id, country) are never
 *     fed in raw. They become BEHAVIORAL NOVELTY signals relative to the
 *     user's own history ("first time this /24 has been seen"), which
 *     generalizes across users and tenants.
 *   - Cyclical time is encoded with sin/cos so 23:00 and 00:00 are close.
 *   - Counts and speeds are log1p transformed, then clipped.
 *   - Every feature is standardized with the mean / std of the TRAINING set
 *     (stored with the weights) so the browser applies identical scaling.
 *   - History is built only from earlier SUCCESSFUL logins of the same user,
 *     so an attacker's failed attempts cannot "teach" the baseline.
 *   - Cold start: while a user has fewer than COLD_START_MIN prior successful
 *     logins, novelty features are forced to 0 (similar in spirit to Defender
 *     for Cloud Apps' learning period). Events in this state are flagged.
 */
(function (global) {
  'use strict';
  const NS = (global.UALC = global.UALC || {});
  const geo = NS.geo || (typeof require === 'function' ? require('./geo.js') : null);

  const COLD_START_MIN = 5;
  const IMPOSSIBLE_KMH = 800; // Elastic prebuilt rule threshold
  const IMPOSSIBLE_MIN_KM = 500; // ignore short hops (GeoIP error, metro areas)
  const GEO_NOISE_KM = 100; // distances below this are treated as 0

  // ---------------------------------------------------------------------
  // Error code groups (AADSTS numbers carried in AuditData.ErrorNumber).
  // ---------------------------------------------------------------------
  const ERR = {
    SUCCESS: [0],
    // Flow interrupts: not a failure, the user is being asked for something.
    INTERRUPT: [50140 /* KMSI prompt */, 50158 /* external challenge */, 50125 /* sign-in interrupted (reset/registration) */,
      50072 /* MFA registration required */, 50079 /* MFA registration required */, 50074 /* strong auth required */,
      50076 /* MFA required by policy/location */, 50199 /* CMSI / device code confirmation */, 81010, 81012 /* Seamless SSO */],
    MFA_INTERRUPT: [50074, 50076, 50072, 50079],
    BAD_CREDENTIAL: [50126 /* invalid username or password */, 50034 /* user does not exist */, 50020, 50056 /* no password stored */],
    LOCKOUT: [50053 /* account locked or sign-in from malicious IP */],
    MFA_FAILED: [500121 /* strong auth request failed (denied / timed out) */],
    CA_BLOCK: [53003 /* blocked by Conditional Access: password WAS correct */, 530032, 53000, 53001, 53002],
  };

  // Microsoft first party apps abused for device code and OAuth phishing.
  const APP = {
    AUTH_BROKER: '29d9ed98-a469-4536-ade2-f981bc1d605e',
    VSCODE: 'aebc6443-996d-45c2-90f0-388ff96faa56',
  };

  // HTTP libraries and tools that do not belong in an interactive user sign-in.
  const SCRIPTED_UA =
    /(axios|node-fetch|undici|^node(\/[\d.]+)?$|python-requests|python-urllib|aiohttp|httpx|go-http-client|go-resty|okhttp|curl\/|wget|powershell|azsdk-python|libwww|^java\/|apache-httpclient|postmanruntime|insomnia|evilginx|headlesschrome|phantomjs)/i;
  // Legacy / basic authentication clients (no MFA possible). BAV2ROPC is
  // Microsoft's label for Basic Auth to ROPC conversion.
  const LEGACY_UA = /(BAV2ROPC|CBAInPROD|MSRPC|\bIMAP|\bPOP3?\b|\bSMTP|ActiveSync|Microsoft Office\/1[2-5]\.|Outlook-Express)/i;

  /**
   * Feature catalogue. ORDER MATTERS: index i is network input i.
   * Each entry: name, group, kind (binary | continuous), description.
   */
  const FEATURES = [
    // ---- Time -----------------------------------------------------------
    { name: 'hour_sin', group: 'time', kind: 'continuous', desc: 'sin(2*pi*localHour/24). With hour_cos encodes time of day on a circle.' },
    { name: 'hour_cos', group: 'time', kind: 'continuous', desc: 'cos(2*pi*localHour/24).' },
    { name: 'is_weekend', group: 'time', kind: 'binary', desc: '1 if local day is Saturday or Sunday.' },
    { name: 'hour_rarity', group: 'time', kind: 'continuous', desc: '1 minus the share of the user\'s prior successful logins within +/-1 hour of this hour. 1 = never logs in at this time.' },
    // ---- Authentication outcome ------------------------------------------
    { name: 'login_failed', group: 'auth', kind: 'binary', desc: 'ErrorNumber is not 0 and not a benign flow interrupt (KMSI, MFA required, etc.), or Operation is UserLoginFailed.' },
    { name: 'err_bad_credential', group: 'auth', kind: 'binary', desc: 'ErrorNumber 50126 / 50034 / 50020 / 50056 or LogonError InvalidUserNameOrPassword / UserAccountNotFound.' },
    { name: 'err_lockout', group: 'auth', kind: 'binary', desc: 'ErrorNumber 50053: smart lockout or sign-in from an IP Microsoft considers malicious.' },
    { name: 'err_mfa_failed', group: 'auth', kind: 'binary', desc: 'ErrorNumber 500121: MFA denied or not completed.' },
    { name: 'mfa_interrupt', group: 'auth', kind: 'binary', desc: 'ErrorNumber 50074 / 50076 / 50072 / 50079: an MFA prompt was triggered.' },
    { name: 'mfa_completed', group: 'auth', kind: 'binary', desc: 'Successful record with RequestType SAS:EndAuth or SAS:ProcessAuth, or a success in an InterSystemsId group that contained an MFA interrupt.' },
    { name: 'ca_blocked', group: 'auth', kind: 'binary', desc: 'ErrorNumber 53003 family: Conditional Access block. The password was correct.' },
    // ---- Client / protocol -----------------------------------------------
    { name: 'legacy_auth', group: 'client', kind: 'binary', desc: 'User agent indicates legacy / basic auth (BAV2ROPC, IMAP, POP, SMTP, ActiveSync, Office 2013 or older). Bypasses MFA.' },
    { name: 'device_code_flow', group: 'client', kind: 'binary', desc: 'RequestType Cmsi:Cmsi, or Microsoft Authentication Broker / VS Code ApplicationId from an unregistered device.' },
    { name: 'ua_scripted', group: 'client', kind: 'binary', desc: 'User agent is empty or an HTTP library / tool (axios, node-fetch, python-requests, Go-http-client, okhttp, curl, PowerShell ...).' },
    // ---- Device ---------------------------------------------------------
    { name: 'device_unregistered', group: 'device', kind: 'binary', desc: 'DeviceProperties has no Id: the device is not Entra registered/joined.' },
    { name: 'device_unmanaged', group: 'device', kind: 'binary', desc: 'Neither IsCompliant nor IsCompliantAndManaged is True and there is no TrustType.' },
    { name: 'device_new', group: 'device', kind: 'binary', desc: 'Device Id (or OS|Browser pair when no Id) not seen in the user\'s prior successful logins. 0 during cold start.' },
    // ---- Network / location ----------------------------------------------
    { name: 'ip_prefix_new', group: 'network', kind: 'binary', desc: 'IPv4 /24 (IPv6 /48) not seen in the user\'s prior successful logins. 0 during cold start.' },
    { name: 'country_new', group: 'network', kind: 'binary', desc: 'Country (from enrichment) not seen in prior successful logins. 0 if unknown or cold start.' },
    { name: 'ip_anonymizer', group: 'network', kind: 'binary', desc: 'Enrichment marks the IP as hosting / datacenter, VPN or Tor (or ASN org matches the known hosting list).' },
    { name: 'geo_unknown', group: 'network', kind: 'binary', desc: '1 if no country or coordinates are available for this IP. Lets the network tell "missing" from "normal".' },
    { name: 'travel_speed_log', group: 'network', kind: 'continuous', desc: 'log1p(km/h) from the previous successful login with coordinates. Distances < 100 km count as 0. Clipped at 20000 km/h.' },
    { name: 'impossible_travel', group: 'network', kind: 'binary', desc: 'Speed > 800 km/h AND distance > 500 km (Elastic rule thresholds).' },
    // ---- Velocity / sequence ---------------------------------------------
    { name: 'failures_60m_log', group: 'velocity', kind: 'continuous', desc: 'log1p(number of failed logins for this user in the preceding 60 minutes). Clipped at log1p(200).' },
    { name: 'distinct_ips_24h_log', group: 'velocity', kind: 'continuous', desc: 'log1p(distinct IPs used by this user in the preceding 24 hours, excluding the current one).' },
    { name: 'mfa_challenges_10m_log', group: 'velocity', kind: 'continuous', desc: 'log1p(MFA interrupts + MFA failures in the preceding 10 minutes). MFA fatigue proxy.' },
    { name: 'session_multi_ip', group: 'velocity', kind: 'binary', desc: 'Same SessionId seen from a different IP within 24h, or another successful login from a different /24 within 5 minutes. AiTM / token replay signal.' },
  ];
  const N_FEATURES = FEATURES.length;

  function ipPrefix(ip) {
    if (!ip) return '';
    const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip);
    if (m) return m[1] + '.0/24';
    if (ip.includes(':')) return ip.toLowerCase().split(':').slice(0, 3).join(':') + '::/48';
    return ip;
  }

  function isSuccess(e) {
    return e.errorNumber === 0 && e.operation.toLowerCase() !== 'userloginfailed';
  }
  function isInterrupt(e) {
    return ERR.INTERRUPT.includes(e.errorNumber);
  }
  function isFailure(e) {
    if (e.operation.toLowerCase() === 'userloginfailed' && !isInterrupt(e)) return true;
    return e.errorNumber !== 0 && !isInterrupt(e);
  }

  function localTime(ms, tzOffsetHours) {
    const d = new Date(ms + tzOffsetHours * 3600 * 1000);
    return { hour: d.getUTCHours() + d.getUTCMinutes() / 60, day: d.getUTCDay() };
  }

  function circularHourDiff(a, b) {
    const d = Math.abs(a - b) % 24;
    return Math.min(d, 24 - d);
  }

  /**
   * Extract features for every event. Events may contain multiple users;
   * history is tracked per user.
   * @param {Object[]} events normalized events (any order, will be sorted)
   * @param {Object} [opts] { tzOffsetHours: number, tzByUser: {upnLower: hours}, enrichment: lookup object }
   * @returns {Object[]} rows { event, geo, raw: number[], named: {}, reasons: string[], coldStart }
   */
  function extract(events, opts) {
    opts = opts || {};
    const tzDefault = opts.tzOffsetHours || 0;
    const tzByUser = opts.tzByUser || {};
    const sorted = events.slice().sort((a, b) => a.time - b.time);

    // Pre pass: correlation groups (InterSystemsId) that contained an MFA interrupt.
    const mfaGroups = new Set();
    for (const e of sorted) if (e.correlationId && ERR.MFA_INTERRUPT.includes(e.errorNumber)) mfaGroups.add(e.correlationId);

    const state = new Map(); // user -> history
    const out = [];
    for (const e of sorted) {
      const key = e.user.toLowerCase();
      if (!state.has(key)) {
        state.set(key, { successes: [], all: [], ipPrefixes: new Set(), countries: new Set(), devices: new Set(), lastGeoSuccess: null });
      }
      const h = state.get(key);
      const tz = tzByUser[key] !== undefined ? tzByUser[key] : tzDefault;
      const g = geo.resolve(e, opts.enrichment);
      const success = isSuccess(e);
      const failure = isFailure(e);
      const cold = h.successes.length < COLD_START_MIN;
      const f = {};
      const reasons = [];

      // ---- Time
      const lt = localTime(e.time, tz);
      f.hour_sin = Math.sin((2 * Math.PI * lt.hour) / 24);
      f.hour_cos = Math.cos((2 * Math.PI * lt.hour) / 24);
      f.is_weekend = lt.day === 0 || lt.day === 6 ? 1 : 0;
      if (cold) f.hour_rarity = 0;
      else {
        const near = h.successes.filter((p) => circularHourDiff(localTime(p.e.time, tz).hour, lt.hour) <= 1).length;
        f.hour_rarity = 1 - near / h.successes.length;
      }
      if (f.hour_rarity > 0.95) reasons.push('Unusual hour for this user');

      // ---- Auth outcome
      const le = e.logonError.toLowerCase();
      f.login_failed = failure ? 1 : 0;
      f.err_bad_credential = ERR.BAD_CREDENTIAL.includes(e.errorNumber) || /invalidusernameorpassword|useraccountnotfound/.test(le) ? 1 : 0;
      f.err_lockout = ERR.LOCKOUT.includes(e.errorNumber) || /idsLocked|locked/i.test(le) ? 1 : 0;
      f.err_mfa_failed = ERR.MFA_FAILED.includes(e.errorNumber) ? 1 : 0;
      f.mfa_interrupt = ERR.MFA_INTERRUPT.includes(e.errorNumber) ? 1 : 0;
      f.mfa_completed = success && (/^SAS:(EndAuth|ProcessAuth)$/i.test(e.requestType) || (e.correlationId && mfaGroups.has(e.correlationId))) ? 1 : 0;
      f.ca_blocked = ERR.CA_BLOCK.includes(e.errorNumber) ? 1 : 0;
      if (f.err_bad_credential) reasons.push('Bad password / unknown user (' + e.errorNumber + ')');
      if (f.err_lockout) reasons.push('Account lockout or malicious IP (50053)');
      if (f.err_mfa_failed) reasons.push('MFA failed or denied (500121)');
      if (f.ca_blocked) reasons.push('Blocked by Conditional Access: password was correct');

      // ---- Client
      const ua = e.userAgent.trim();
      f.legacy_auth = LEGACY_UA.test(ua) ? 1 : 0;
      const brokerish = (e.applicationId === APP.AUTH_BROKER || e.applicationId === APP.VSCODE) && !e.device.id;
      f.device_code_flow = /^cmsi:cmsi$/i.test(e.requestType) || brokerish ? 1 : 0;
      f.ua_scripted = ua === '' || SCRIPTED_UA.test(ua) ? 1 : 0;
      if (f.legacy_auth) reasons.push('Legacy / basic auth client');
      if (f.device_code_flow) reasons.push('Device code flow (Cmsi:Cmsi or broker app on unregistered device)');
      if (f.ua_scripted) reasons.push(ua === '' ? 'Empty user agent' : 'Scripted user agent: ' + ua.slice(0, 40));

      // ---- Device
      const d = e.device;
      const deviceKey = d.id ? 'id:' + d.id.toLowerCase() : 'ob:' + (d.os + '|' + d.browser).toLowerCase();
      f.device_unregistered = d.id ? 0 : 1;
      f.device_unmanaged = d.isCompliant !== true && d.isCompliantAndManaged !== true && !d.trustType ? 1 : 0;
      f.device_new = !cold && !h.devices.has(deviceKey) ? 1 : 0;
      if (f.device_new) reasons.push('New device for this user');

      // ---- Network
      const prefix = ipPrefix(e.ip);
      f.ip_prefix_new = !cold && prefix && !h.ipPrefixes.has(prefix) ? 1 : 0;
      f.country_new = !cold && g.country && !h.countries.has(String(g.country).toUpperCase()) ? 1 : 0;
      f.ip_anonymizer = g.isHosting || g.isVpn || g.isTor ? 1 : 0;
      f.geo_unknown = g.known ? 0 : 1;
      let speed = 0;
      let dist = 0;
      if (g.lat !== null && g.lon !== null && h.lastGeoSuccess) {
        const p = h.lastGeoSuccess;
        dist = geo.haversineKm(p.lat, p.lon, g.lat, g.lon);
        const hours = Math.max((e.time - p.time) / 3600000, 1 / 60);
        speed = dist < GEO_NOISE_KM ? 0 : Math.min(dist / hours, 20000);
      }
      f.travel_speed_log = Math.log1p(speed);
      f.impossible_travel = speed > IMPOSSIBLE_KMH && dist > IMPOSSIBLE_MIN_KM ? 1 : 0;
      if (f.ip_prefix_new) reasons.push('New IP range ' + prefix);
      if (f.country_new) reasons.push('New country ' + g.country);
      if (f.ip_anonymizer) reasons.push('Hosting / VPN / Tor IP' + (g.asnOrg ? ' (' + g.asnOrg + ')' : ''));
      if (f.impossible_travel) reasons.push('Impossible travel: ' + Math.round(dist) + ' km at ' + Math.round(speed) + ' km/h');

      // ---- Velocity (look back over all prior events of this user)
      const t = e.time;
      let fails60 = 0;
      let mfa10 = 0;
      const ips24 = new Set();
      let multi = 0;
      for (let i = h.all.length - 1; i >= 0; i--) {
        const p = h.all[i];
        const dt = t - p.e.time;
        if (dt > 24 * 3600000) break;
        if (p.e.ip && p.e.ip !== e.ip) ips24.add(p.e.ip);
        if (dt <= 3600000 && p.failure) fails60++;
        if (dt <= 600000 && (ERR.MFA_INTERRUPT.includes(p.e.errorNumber) || ERR.MFA_FAILED.includes(p.e.errorNumber))) mfa10++;
        if (e.sessionId && p.e.sessionId === e.sessionId && p.e.ip && e.ip && p.e.ip !== e.ip) multi = 1;
        if (success && p.success && dt <= 300000 && ipPrefix(p.e.ip) !== prefix) multi = 1;
      }
      f.failures_60m_log = Math.log1p(Math.min(fails60, 200));
      f.distinct_ips_24h_log = Math.log1p(ips24.size);
      f.mfa_challenges_10m_log = Math.log1p(mfa10);
      f.session_multi_ip = multi;
      if (fails60 >= 5) reasons.push(fails60 + ' failed logins in previous hour');
      if (mfa10 >= 3) reasons.push(mfa10 + ' MFA challenges in previous 10 min (fatigue?)');
      if (multi) reasons.push('Session or parallel login from a different IP (token replay?)');

      const raw = FEATURES.map((ft) => f[ft.name]);
      out.push({ event: e, geo: g, raw, named: f, reasons, coldStart: cold, speedKmh: speed, distKm: dist });

      // ---- Update history AFTER computing features (no leakage of current event)
      const rec = { e, success, failure };
      h.all.push(rec);
      if (success) {
        h.successes.push(rec);
        if (prefix) h.ipPrefixes.add(prefix);
        if (g.country) h.countries.add(String(g.country).toUpperCase());
        h.devices.add(deviceKey);
        if (g.lat !== null && g.lon !== null) h.lastGeoSuccess = { lat: g.lat, lon: g.lon, time: e.time };
      }
    }
    return out;
  }

  /** Standardize a raw vector: (x - mean) / std. */
  function standardize(raw, scaler) {
    return raw.map((v, i) => (v - scaler.mean[i]) / scaler.std[i]);
  }

  /** Fit a standard scaler on training rows. std floor avoids divide by zero for constant features. */
  function fitScaler(rows) {
    const n = rows.length;
    const mean = new Array(N_FEATURES).fill(0);
    const std = new Array(N_FEATURES).fill(0);
    for (const r of rows) r.forEach((v, i) => (mean[i] += v / n));
    for (const r of rows) r.forEach((v, i) => (std[i] += (v - mean[i]) ** 2 / n));
    return { mean, std: std.map((s) => Math.max(Math.sqrt(s), 1e-3)) };
  }

  NS.features = { FEATURES, N_FEATURES, extract, standardize, fitScaler, ERR, APP, SCRIPTED_UA, LEGACY_UA, COLD_START_MIN, ipPrefix };
  if (typeof module === 'object' && module.exports) module.exports = NS.features;
})(typeof globalThis !== 'undefined' ? globalThis : this);
