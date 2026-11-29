/*
 * synthetic.js
 * ------------
 * Generates realistic looking, LABELED Unified Audit Log sign-in records.
 *
 * Why synthetic? Public, labeled UAL datasets with attacker activity do not
 * exist (tenant logs are sensitive). The generator simulates ordinary user
 * behavior and injects attack patterns described in public incident
 * response research (Proofpoint, Elastic, Huntress, Splunk, Expel, Microsoft).
 * See docs/TRAINING.md for the scenario catalogue and its sources.
 *
 * IMPORTANT LIMITATION: a network trained on this data learns these
 * scenarios. Retrain or fine tune on your own analyst labeled data before
 * relying on it.
 *
 * Output records are in the native export layout
 *   CreationDate, UserIds, Operations, RecordType, AuditData
 * with AuditData as JSON, so they flow through ual.js exactly like a real
 * export. IP enrichment is produced as a separate table.
 */
'use strict';
const { rng } = require('../src/model.js');

// ------------------------------------------------------------------------
// World model
// ------------------------------------------------------------------------
const CITIES = [
  { city: 'Seattle', country: 'US', lat: 47.61, lon: -122.33, tz: -8 },
  { city: 'New York', country: 'US', lat: 40.71, lon: -74.0, tz: -5 },
  { city: 'Dallas', country: 'US', lat: 32.78, lon: -96.8, tz: -6 },
  { city: 'Chicago', country: 'US', lat: 41.88, lon: -87.63, tz: -6 },
  { city: 'Toronto', country: 'CA', lat: 43.65, lon: -79.38, tz: -5 },
  { city: 'London', country: 'GB', lat: 51.51, lon: -0.13, tz: 0 },
  { city: 'Frankfurt', country: 'DE', lat: 50.11, lon: 8.68, tz: 1 },
  { city: 'Amsterdam', country: 'NL', lat: 52.37, lon: 4.9, tz: 1 },
  { city: 'Sydney', country: 'AU', lat: -33.87, lon: 151.21, tz: 10 },
  { city: 'Singapore', country: 'SG', lat: 1.35, lon: 103.82, tz: 8 },
  { city: 'Mumbai', country: 'IN', lat: 19.08, lon: 72.88, tz: 5.5 },
];
const ATTACKER_CITIES = [
  { city: 'Lagos', country: 'NG', lat: 6.52, lon: 3.38 },
  { city: 'Moscow', country: 'RU', lat: 55.76, lon: 37.62 },
  { city: 'Bucharest', country: 'RO', lat: 44.43, lon: 26.1 },
  { city: 'Sao Paulo', country: 'BR', lat: -23.55, lon: -46.63 },
  { city: 'Jakarta', country: 'ID', lat: -6.21, lon: 106.85 },
  { city: 'Ho Chi Minh City', country: 'VN', lat: 10.82, lon: 106.63 },
  { city: 'Amsterdam', country: 'NL', lat: 52.37, lon: 4.9 },
  { city: 'Frankfurt', country: 'DE', lat: 50.11, lon: 8.68 },
  { city: 'Ashburn', country: 'US', lat: 39.04, lon: -77.49 },
];
const RESIDENTIAL = {
  US: ['AS7922 Comcast Cable', 'AS701 Verizon Business', 'AS20115 Charter Communications'],
  CA: ['AS812 Rogers Communications', 'AS577 Bell Canada'],
  GB: ['AS2856 British Telecommunications', 'AS5089 Virgin Media'],
  DE: ['AS3320 Deutsche Telekom', 'AS3209 Vodafone GmbH'],
  NL: ['AS1136 KPN', 'AS33915 Vodafone Libertel'],
  AU: ['AS1221 Telstra', 'AS4804 Optus'],
  SG: ['AS9506 Singtel', 'AS4773 MobileOne'],
  IN: ['AS55836 Reliance Jio', 'AS9829 BSNL'],
  NG: ['AS29465 MTN Nigeria'], RU: ['AS12389 Rostelecom'], RO: ['AS8708 RCS & RDS'], BR: ['AS28573 Claro'],
  ID: ['AS7713 Telkom Indonesia'], VN: ['AS7552 Viettel'],
};
const HOSTING = ['AS14061 DigitalOcean', 'AS20473 Vultr (Choopa)', 'AS9009 M247', 'AS16276 OVH', 'AS24940 Hetzner Online',
  'AS400940 Railway', 'AS399629 BL Networks', 'AS22612 Namecheap', 'AS16509 Amazon AWS EC2'];
const VPN = ['AS212238 Datacamp (NordVPN egress)', 'AS9009 M247 (ExpressVPN egress)', 'AS39351 31173 Services (Mullvad)'];
const CORP = 'AS65010 Example Corp';

const APPS = {
  officeWeb: '4765445b-32c6-49b0-83e6-1d93765276ca',
  outlook: 'd3590ed6-52b3-4102-aeff-aad2292ab01c',
  teams: '1fec8e78-bce4-4aaf-ab1b-5451cc387264',
  owa: '00000002-0000-0ff1-ce00-000000000000',
  broker: '29d9ed98-a469-4536-ade2-f981bc1d605e',
  azurePs: '1950a258-227b-4e31-a9cf-717495945fc2',
};
const RESOURCES = { graph: '00000003-0000-0000-c000-000000000000', exo: '00000002-0000-0ff1-ce00-000000000000', aadGraph: '00000002-0000-0000-c000-000000000000' };

const UA = {
  edgeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  chromeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  chromeMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  safariIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  outlookAndroid: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
  axios: 'axios/1.7.7',
  axiosOld: 'axios/0.21.4',
  nodeFetch: 'node-fetch/1.0 (+https://github.com/bitinn/node-fetch)',
  node: 'node',
  pyRequests: 'python-requests/2.32.3',
  goHttp: 'Go-http-client/1.1',
  okhttp: 'okhttp/4.12.0',
  bav2ropc: 'BAV2ROPC',
  azsdk: 'azsdk-python-identity/1.17.1 Python/3.11.9 (Linux)',
  empty: '',
};

// ------------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------------
function makeGen(seed) {
  const r = rng(seed);
  const G = {
    r,
    int: (a, b) => a + Math.floor(r() * (b - a + 1)),
    pick: (arr) => arr[Math.floor(r() * arr.length)],
    chance: (p) => r() < p,
    hex: (n) => {
      let s = '';
      for (let i = 0; i < n; i++) s += '0123456789abcdef'[Math.floor(r() * 16)];
      return s;
    },
  };
  G.guid = () => G.hex(8) + '-' + G.hex(4) + '-4' + G.hex(3) + '-' + '89ab'[G.int(0, 3)] + G.hex(3) + '-' + G.hex(12);
  return G;
}

/** IP allocator: each (org, city) pair gets its own /16, addresses drawn inside it. */
function makeNet(G) {
  const blocks = new Map();
  const enrichment = new Map();
  let nextA = 11;
  let nextB = 0;
  function block(org, place) {
    const key = org + '|' + place.city;
    if (!blocks.has(key)) {
      blocks.set(key, nextA + '.' + nextB);
      nextB++;
      if (nextB > 255) {
        nextB = 0;
        nextA++;
        if (nextA === 127 || nextA === 10) nextA++;
      }
    }
    return blocks.get(key);
  }
  function ip(org, place, kind, fixedC) {
    const base = block(org, place);
    const c = fixedC !== undefined ? fixedC : G.int(0, 255);
    const addr = base + '.' + c + '.' + G.int(1, 254);
    if (!enrichment.has(addr)) {
      const [asn, ...rest] = org.split(' ');
      enrichment.set(addr, {
        ip: addr, country: place.country, city: place.city,
        latitude: (place.lat + (G.r() - 0.5) * 0.2).toFixed(4), longitude: (place.lon + (G.r() - 0.5) * 0.2).toFixed(4),
        asn, asn_org: rest.join(' '),
        is_hosting: kind === 'hosting' ? 'true' : 'false', is_vpn: kind === 'vpn' ? 'true' : 'false', is_tor: kind === 'tor' ? 'true' : 'false',
      });
    }
    return addr;
  }
  return { ip, enrichment };
}

function iso(ms) {
  return new Date(ms).toISOString().slice(0, 19); // UAL style, UTC, no Z
}

/** Build one UAL sign-in record in native export layout. */
function record(G, o) {
  const failed = o.error !== 0 && ![50140, 50074, 50076, 50072, 50079, 50199, 50125, 50158].includes(o.error);
  const op = o.forceOp || (failed ? 'UserLoginFailed' : 'UserLoggedIn');
  const id = G.guid();
  const ext = [
    { Name: 'ResultStatusDetail', Value: o.error === 0 ? 'Success' : failed ? 'UserError' : 'Redirect' },
    { Name: 'UserAgent', Value: o.ua },
    { Name: 'RequestType', Value: o.requestType || 'Login:login' },
  ];
  if (o.authMethod !== undefined) ext.splice(2, 0, { Name: 'UserAuthenticationMethod', Value: String(o.authMethod) });
  if (o.kmsi) ext.push({ Name: 'KeepMeSignedIn', Value: 'True' });
  const dev = [];
  if (o.device && o.device.id) dev.push({ Name: 'Id', Value: o.device.id }, { Name: 'DisplayName', Value: o.device.name });
  dev.push({ Name: 'OS', Value: (o.device && o.device.os) || 'Windows10' });
  dev.push({ Name: 'BrowserType', Value: (o.device && o.device.browser) || 'Other' });
  if (o.device && o.device.managed !== undefined) dev.push({ Name: 'IsCompliantAndManaged', Value: o.device.managed ? 'True' : 'False' });
  if (o.device && o.device.trustType !== undefined) dev.push({ Name: 'TrustType', Value: String(o.device.trustType) });
  dev.push({ Name: 'SessionId', Value: o.sessionId || G.guid() });

  const audit = {
    CreationTime: iso(o.time), Id: id, Operation: op, OrganizationId: 'b0b0c0de-0000-4000-8000-c0ffee000001', RecordType: 15,
    ResultStatus: failed ? 'Failed' : 'Success', UserKey: o.user.key, UserType: 0, Version: 1, Workload: 'AzureActiveDirectory',
    ClientIP: o.ip, ObjectId: o.resource || RESOURCES.exo, UserId: o.user.upn, AzureActiveDirectoryEventType: 1,
    ExtendedProperties: ext, ModifiedProperties: [],
    Actor: [{ ID: o.user.key, Type: 0 }, { ID: o.user.upn, Type: 5 }],
    ActorContextId: 'b0b0c0de-0000-4000-8000-c0ffee000001', ActorIpAddress: o.ip,
    InterSystemsId: o.correlationId || G.guid(), IntraSystemId: id, SupportTicketId: '',
    Target: [{ ID: o.resource || RESOURCES.exo, Type: 0 }], TargetContextId: 'b0b0c0de-0000-4000-8000-c0ffee000001',
    ApplicationId: o.app || APPS.officeWeb, DeviceProperties: dev, ErrorNumber: String(o.error),
  };
  if (failed && o.logonError) audit.LogonError = o.logonError;
  return {
    row: {
      CreationDate: new Date(o.time).toISOString().replace('.000', ''), UserIds: o.user.upn, Operations: op, RecordType: 'AzureActiveDirectoryStsLogon',
      AuditData: JSON.stringify(audit),
    },
    label: o.label,
    scenario: o.scenario,
    time: o.time,
  };
}

// ------------------------------------------------------------------------
// Users and benign behavior
// ------------------------------------------------------------------------

function makeUser(G, net, i, fixed) {
  const home = fixed && fixed.home ? fixed.home : G.pick(CITIES);
  if (!(fixed && fixed.upn)) {
    G.r();
    G.r(); // two draws kept so the seeded data stream (and the trained model) stays reproducible
  }
  const upn = fixed && fixed.upn ? fixed.upn : 'user' + String(i + 1).padStart(4, '0') + '@example.com';
  const resOrg = G.pick(RESIDENTIAL[home.country]);
  const laptopWin = G.chance(0.7);
  const devices = {
    laptop: { id: G.guid(), name: 'CORP-' + G.hex(6).toUpperCase(), os: laptopWin ? 'Windows10' : 'MacOs', browser: laptopWin ? (G.chance(0.6) ? 'Edge' : 'Chrome') : 'Chrome', managed: true, trustType: laptopWin ? G.pick([1, 2]) : 0, ua: laptopWin ? (G.chance(0.6) ? UA.edgeWin : UA.chromeWin) : UA.chromeMac },
    phone: G.chance(0.5)
      ? { id: G.guid(), name: 'iPhone', os: 'Ios', browser: 'Safari', managed: G.chance(0.5), trustType: 0, ua: UA.safariIos }
      : { id: G.guid(), name: 'Pixel 8', os: 'Android', browser: 'Chrome', managed: G.chance(0.5), trustType: 0, ua: UA.outlookAndroid },
    homePc: G.chance(0.3) ? { id: '', os: 'Windows10', browser: 'Chrome', ua: UA.chromeWin } : null,
  };
  const officeC = G.int(0, 255);
  return {
    upn, key: '1003' + G.hex(12).toUpperCase() + '@example.com', home, tz: home.tz, resOrg, devices,
    officeIp: net.ip(CORP, home, 'corp', officeC),
    homeIp: net.ip(resOrg, home, 'res'),
    mobileOrg: G.pick(RESIDENTIAL[home.country]),
    startHour: G.int(7, 10), endHour: G.int(16, 19), mfaRate: G.pick([0.1, 0.2, 0.35]),
  };
}

/** Emit a normal successful sign-in, sometimes with an MFA step, KMSI prompt or typo. */
function benignLogin(G, user, t, ip, device, out, opts) {
  opts = opts || {};
  const corr = G.guid();
  const session = G.guid();
  const app = G.pick([APPS.officeWeb, APPS.outlook, APPS.teams, APPS.owa]);
  const label = opts.label !== undefined ? opts.label : 0;
  const scen = opts.scenario || 'benign_normal';
  const base = { user, ip, device, ua: device.ua, app, label, scenario: scen, sessionId: session };
  if (G.chance(0.04)) {
    out.push(record(G, Object.assign({}, base, { time: t - G.int(20, 90) * 1000, error: 50126, logonError: 'InvalidUserNameOrPassword', authMethod: 1, scenario: 'benign_typo' })));
  }
  const mfa = opts.forceMfa || G.chance(user.mfaRate);
  if (mfa) {
    out.push(record(G, Object.assign({}, base, { time: t - G.int(10, 40) * 1000, error: G.pick([50074, 50076]), correlationId: corr, authMethod: 16 })));
    out.push(record(G, Object.assign({}, base, { time: t, error: 0, requestType: G.pick(['SAS:EndAuth', 'SAS:ProcessAuth']), correlationId: corr, authMethod: 16 })));
  } else {
    out.push(record(G, Object.assign({}, base, { time: t, error: 0, requestType: G.pick(['Login:login', 'Login:login', 'Kmsi:kmsi', 'OAuth2:Authorize', 'Login:reprocess']), correlationId: corr, authMethod: G.pick([1, 16, 16, 262144]), kmsi: G.chance(0.3) })));
  }
  if (G.chance(0.05)) {
    out.push(record(G, Object.assign({}, base, { time: t + G.int(2, 8) * 1000, error: 50140, correlationId: corr, requestType: 'Kmsi:kmsi', scenario: 'benign_kmsi' })));
  }
}

function dayStart(ms) {
  return Math.floor(ms / 86400000) * 86400000;
}

/** Simulate N days of ordinary activity. Returns records. */
function simulateBaseline(G, net, user, startMs, days, out) {
  for (let d = 0; d < days; d++) {
    const day0 = dayStart(startMs) + d * 86400000;
    const localDow = new Date(day0 + 12 * 3600000).getUTCDay();
    const weekend = localDow === 0 || localDow === 6;
    const n = weekend ? (G.chance(0.3) ? 1 : 0) : G.int(1, 4);
    for (let k = 0; k < n; k++) {
      const localHour = weekend ? G.int(9, 21) + G.r() : user.startHour + G.r() * (user.endHour - user.startHour);
      const t = day0 + (localHour - user.tz) * 3600000 + G.int(0, 3599) * 1000;
      const where = G.r();
      let ip;
      let dev;
      if (!weekend && where < 0.55) {
        ip = user.officeIp;
        dev = user.devices.laptop;
      } else if (where < 0.8) {
        ip = G.chance(0.97) ? user.homeIp : (user.homeIp = net.ip(user.resOrg, user.home, 'res')); // occasional DHCP change
        dev = user.devices.homePc && G.chance(0.4) ? user.devices.homePc : user.devices.laptop;
      } else {
        ip = net.ip(user.mobileOrg, user.home, 'res', G.int(0, 3)); // carrier NAT pool, few /24s
        dev = user.devices.phone;
      }
      benignLogin(G, user, t, ip, dev, out);
    }
    // Rare late night work from home on a known device (benign, unusual hour)
    if (G.chance(0.02)) {
      const t = day0 + (G.int(22, 23) + G.r() - user.tz) * 3600000;
      benignLogin(G, user, t, user.homeIp, user.devices.laptop, out, { scenario: 'benign_late_night' });
    }
  }
}

// ------------------------------------------------------------------------
// Injected scenarios. Each returns records with labels.
//   0 = benign, 1 = suspicious, 2 = malicious
// ------------------------------------------------------------------------
function attackerInfra(G, net, kind) {
  const place = G.pick(ATTACKER_CITIES);
  if (kind === 'res') {
    const orgs = RESIDENTIAL[place.country] || RESIDENTIAL.US;
    return { place, ip: net.ip(G.pick(orgs), place, 'res') };
  }
  if (kind === 'vpn') return { place, ip: net.ip(G.pick(VPN), place, 'vpn') };
  if (kind === 'tor') return { place, ip: net.ip('AS60729 Tor exit relay', place, 'tor') };
  return { place, ip: net.ip(G.pick(HOSTING), place, 'hosting') };
}
const unregisteredDevice = (G, ua) => ({ id: '', os: G.pick(['Windows10', 'Windows10', 'MacOs', 'Linux']), browser: G.pick(['Chrome', 'Edge', 'Other']), ua });

const SCENARIOS = {
  // ---------- benign hard cases -----------------------------------------
  benign_business_trip(G, net, user, t) {
    const dest = G.pick(CITIES.filter((c) => c.country !== user.home.country));
    const ip = net.ip(G.pick(RESIDENTIAL[dest.country]), dest, 'res');
    const out = [];
    // arrives >= 22 h after last activity, uses the corporate laptop, completes MFA
    benignLogin(G, user, t + 22 * 3600000, ip, user.devices.laptop, out, { forceMfa: true, scenario: 'benign_business_trip' });
    return out;
  },
  benign_new_phone(G, net, user, t) {
    const out = [];
    const phone = { id: G.guid(), name: 'iPhone', os: 'Ios', browser: 'Safari', managed: true, trustType: 0, ua: UA.safariIos };
    user.devices.phone = phone;
    benignLogin(G, user, t, user.homeIp, phone, out, { forceMfa: true, scenario: 'benign_new_phone' });
    return out;
  },
  // ---------- suspicious ------------------------------------------------
  susp_new_country_mfa(G, net, user, t) {
    const dest = G.pick(ATTACKER_CITIES.filter((c) => c.country !== user.home.country));
    const ip = net.ip(G.pick(RESIDENTIAL[dest.country] || RESIDENTIAL.US), dest, 'res');
    const out = [];
    benignLogin(G, user, t + 16 * 3600000, ip, unregisteredDevice(G, UA.chromeWin), out, { forceMfa: true, label: 1, scenario: 'susp_new_country_mfa' });
    return out;
  },
  susp_offhours_new_device(G, net, user, t) {
    const ip = net.ip(G.pick(RESIDENTIAL[user.home.country]), user.home, 'res');
    const tt = dayStart(t) + (G.int(1, 4) - user.tz) * 3600000 + 86400000;
    return [record(G, { user, ip, device: unregisteredDevice(G, G.pick([UA.chromeWin, UA.firefoxLinux])), ua: G.pick([UA.chromeWin, UA.firefoxLinux]), time: tt, error: 0, app: APPS.officeWeb, authMethod: 1, label: 1, scenario: 'susp_offhours_new_device' })];
  },
  susp_vpn_known_device(G, net, user, t) {
    const inf = attackerInfra(G, net, 'vpn');
    return [record(G, { user, ip: inf.ip, device: user.devices.laptop, ua: user.devices.laptop.ua, time: t + 20 * 3600000, error: 0, authMethod: 16, label: 1, scenario: 'susp_vpn_known_device' })];
  },
  susp_few_bad_passwords(G, net, user, t) {
    const ip = net.ip(G.pick(RESIDENTIAL[user.home.country]), user.home, 'res');
    const out = [];
    const n = G.int(2, 4);
    for (let i = 0; i < n; i++) out.push(record(G, { user, ip, device: unregisteredDevice(G, UA.chromeWin), ua: UA.chromeWin, time: t + i * G.int(30, 300) * 1000, error: 50126, logonError: 'InvalidUserNameOrPassword', label: 1, scenario: 'susp_few_bad_passwords' }));
    return out;
  },
  susp_legacy_auth_fail(G, net, user, t) {
    const inf = attackerInfra(G, net, G.pick(['res', 'hosting']));
    return [record(G, { user, ip: inf.ip, device: { id: '', os: '', browser: 'Other' }, ua: UA.bav2ropc, time: t, error: G.pick([50126, 53003]), logonError: 'InvalidUserNameOrPassword', app: APPS.outlook, label: 1, scenario: 'susp_legacy_auth_fail' })];
  },
  susp_mfa_denied(G, net, user, t) {
    const ip = net.ip(G.pick(RESIDENTIAL[user.home.country]), user.home, 'res');
    const corr = G.guid();
    const dev = unregisteredDevice(G, UA.chromeWin);
    return [
      record(G, { user, ip, device: dev, ua: UA.chromeWin, time: t, error: 50074, correlationId: corr, label: 1, scenario: 'susp_mfa_denied' }),
      record(G, { user, ip, device: dev, ua: UA.chromeWin, time: t + 40000, error: 500121, correlationId: corr, label: 1, scenario: 'susp_mfa_denied' }),
    ];
  },
  susp_ca_block_new_country(G, net, user, t) {
    const inf = attackerInfra(G, net, 'res');
    return [record(G, { user, ip: inf.ip, device: unregisteredDevice(G, UA.chromeWin), ua: UA.chromeWin, time: t + 18 * 3600000, error: 53003, logonError: 'BlockedByConditionalAccess', label: 1, scenario: 'susp_ca_block_new_country' })];
  },
  susp_device_code_home_country(G, net, user, t) {
    const ip = net.ip(G.pick(RESIDENTIAL[user.home.country]), user.home, 'res');
    return [record(G, { user, ip, device: unregisteredDevice(G, UA.edgeWin), ua: UA.edgeWin, time: t, error: 0, requestType: 'Cmsi:Cmsi', app: APPS.broker, resource: RESOURCES.graph, label: 1, scenario: 'susp_device_code_home_country' })];
  },
  // ---------- malicious -------------------------------------------------
  mal_impossible_travel(G, net, user, t) {
    const inf = attackerInfra(G, net, G.pick(['hosting', 'hosting', 'res']));
    const ua = G.pick([UA.chromeWin, UA.axios, UA.chromeMac]);
    return [record(G, { user, ip: inf.ip, device: unregisteredDevice(G, ua), ua, time: t + G.int(5, 60) * 60000, error: 0, authMethod: 1, label: 2, scenario: 'mal_impossible_travel' })];
  },
  mal_aitm_token_replay(G, net, user, t) {
    // Victim completes MFA through the phishing proxy; proxy relays from hosting IP.
    const out = [];
    const session = G.guid();
    const corr = G.guid();
    const inf = attackerInfra(G, net, 'hosting');
    const proxyUa = G.pick([UA.axios, UA.axiosOld, UA.node, UA.nodeFetch, user.devices.laptop.ua]);
    out.push(record(G, { user, ip: user.homeIp, device: user.devices.laptop, ua: user.devices.laptop.ua, time: t, error: 50074, correlationId: corr, sessionId: session, label: 0, scenario: 'benign_victim_side' }));
    out.push(record(G, { user, ip: inf.ip, device: unregisteredDevice(G, proxyUa), ua: proxyUa, time: t + G.int(15, 120) * 1000, error: 0, requestType: 'SAS:EndAuth', correlationId: corr, sessionId: session, authMethod: 16, label: 2, scenario: 'mal_aitm_token_replay' }));
    if (G.chance(0.6)) out.push(record(G, { user, ip: inf.ip, device: unregisteredDevice(G, proxyUa), ua: proxyUa, time: t + G.int(3, 30) * 60000, error: 0, requestType: 'OAuth2:Token', sessionId: session, resource: RESOURCES.graph, label: 2, scenario: 'mal_aitm_token_replay' }));
    return out;
  },
  mal_device_code_phish(G, net, user, t) {
    const inf = attackerInfra(G, net, 'hosting');
    const corr = G.guid();
    const ua = G.pick([UA.edgeWin, UA.chromeWin, UA.pyRequests, UA.node]);
    const out = [];
    if (G.chance(0.6)) out.push(record(G, { user, ip: inf.ip, device: unregisteredDevice(G, ua), ua, time: t, error: 50199, correlationId: corr, requestType: 'Cmsi:Cmsi', app: APPS.broker, resource: RESOURCES.graph, label: 2, scenario: 'mal_device_code_phish' }));
    out.push(record(G, { user, ip: inf.ip, device: unregisteredDevice(G, ua), ua, time: t + G.int(30, 280) * 1000, error: 0, correlationId: corr, requestType: 'Cmsi:Cmsi', app: APPS.broker, resource: RESOURCES.graph, label: 2, scenario: 'mal_device_code_phish' }));
    return out;
  },
  mal_password_spray(G, net, user, t) {
    const out = [];
    const ua = G.pick([UA.pyRequests, UA.nodeFetch, UA.goHttp, UA.okhttp, UA.bav2ropc, UA.azsdk, UA.empty]);
    const n = G.int(6, 40);
    let ip = attackerInfra(G, net, 'hosting').ip;
    for (let i = 0; i < n; i++) {
      if (G.chance(0.15)) ip = attackerInfra(G, net, 'hosting').ip; // rotating egress
      const err = i > 10 && G.chance(0.3) ? 50053 : 50126;
      out.push(record(G, { user, ip, device: { id: '', os: '', browser: 'Other' }, ua, time: t + i * G.int(5, 90) * 1000, error: err, logonError: err === 50053 ? 'IdsLocked' : 'InvalidUserNameOrPassword', app: G.pick([APPS.azurePs, APPS.outlook, APPS.officeWeb]), label: 2, scenario: 'mal_password_spray' }));
    }
    return out;
  },
  mal_bruteforce_success(G, net, user, t) {
    const out = SCENARIOS.mal_password_spray(G, net, user, t).slice(0, G.int(5, 12));
    const last = JSON.parse(out[out.length - 1].row.AuditData);
    const ua = last.ExtendedProperties.find((p) => p.Name === 'UserAgent').Value;
    out.push(record(G, { user, ip: last.ActorIpAddress, device: { id: '', os: '', browser: 'Other' }, ua, time: out[out.length - 1].time + 60000, error: 0, authMethod: 1, label: 2, scenario: 'mal_bruteforce_success' }));
    return out;
  },
  mal_mfa_fatigue(G, net, user, t) {
    const inf = attackerInfra(G, net, G.pick(['hosting', 'res', 'vpn']));
    const dev = unregisteredDevice(G, UA.chromeWin);
    const out = [];
    const n = G.int(4, 12);
    const corr = G.guid();
    for (let i = 0; i < n; i++) out.push(record(G, { user, ip: inf.ip, device: dev, ua: UA.chromeWin, time: t + i * G.int(20, 60) * 1000, error: i % 2 === 0 ? 50074 : 500121, correlationId: corr, label: 2, scenario: 'mal_mfa_fatigue' }));
    if (G.chance(0.7)) out.push(record(G, { user, ip: inf.ip, device: dev, ua: UA.chromeWin, time: t + (n + 1) * 45000, error: 0, requestType: 'SAS:EndAuth', correlationId: corr, label: 2, scenario: 'mal_mfa_fatigue' }));
    return out;
  },
  mal_legacy_auth_success(G, net, user, t) {
    const inf = attackerInfra(G, net, G.pick(['hosting', 'res']));
    return [record(G, { user, ip: inf.ip, device: { id: '', os: '', browser: 'Other' }, ua: UA.bav2ropc, time: t, error: 0, app: APPS.outlook, authMethod: 1, label: 2, scenario: 'mal_legacy_auth_success' })];
  },
  mal_tor_login(G, net, user, t) {
    const inf = attackerInfra(G, net, 'tor');
    return [record(G, { user, ip: inf.ip, device: unregisteredDevice(G, UA.firefoxLinux), ua: UA.firefoxLinux, time: t + 3 * 3600000, error: 0, authMethod: 1, label: 2, scenario: 'mal_tor_login' })];
  },
};

const SCENARIO_WEIGHTS = {
  benign_business_trip: 3, benign_new_phone: 2,
  susp_new_country_mfa: 2, susp_offhours_new_device: 2, susp_vpn_known_device: 2, susp_few_bad_passwords: 2,
  susp_legacy_auth_fail: 2, susp_mfa_denied: 2, susp_ca_block_new_country: 2, susp_device_code_home_country: 1,
  mal_impossible_travel: 2, mal_aitm_token_replay: 2, mal_device_code_phish: 2, mal_password_spray: 1,
  mal_bruteforce_success: 1, mal_mfa_fatigue: 1, mal_legacy_auth_success: 1, mal_tor_login: 1,
};

function pickScenario(G) {
  const entries = Object.entries(SCENARIO_WEIGHTS);
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let x = G.r() * total;
  for (const [k, w] of entries) {
    if ((x -= w) < 0) return k;
  }
  return entries[0][0];
}

/** Find a plausible injection time: a weekday working hour after the baseline period. */
function injectionTime(G, user, startMs, dayIdx) {
  const day0 = dayStart(startMs) + dayIdx * 86400000;
  return day0 + (G.int(user.startHour, user.endHour - 1) + G.r() - user.tz) * 3600000;
}

/**
 * Generate a full dataset.
 * @param {Object} o { seed, users, days, attacksPerUser, dropGeoRate }
 * @returns {{records: Object[], enrichment: Object[]}} records sorted by time
 */
function generate(o) {
  o = Object.assign({ seed: 1337, users: 300, days: 35, attacksPerUser: 3, dropGeoRate: 0.05, start: Date.UTC(2026, 8, 1) }, o || {});
  const G = makeGen(o.seed);
  const net = makeNet(G);
  const all = [];
  const tzByUser = {};
  for (let u = 0; u < o.users; u++) {
    const user = makeUser(G, net, u, o.fixedUsers && o.fixedUsers[u]);
    const recs = [];
    simulateBaseline(G, net, user, o.start, o.days, recs);
    const k = o.scenarioList ? o.scenarioList.length : G.int(1, o.attacksPerUser);
    for (let a = 0; a < k; a++) {
      const name = o.scenarioList ? o.scenarioList[a].name : pickScenario(G);
      const day = o.scenarioList ? o.scenarioList[a].day : G.int(12, o.days - 1); // after a 12 day learning period
      const t = injectionTime(G, user, o.start, day);
      for (const r of SCENARIOS[name](G, net, user, t)) recs.push(r);
    }
    for (const r of recs) r.user = user.upn;
    tzByUser[user.upn.toLowerCase()] = user.tz;
    all.push(...recs);
  }
  all.sort((a, b) => a.time - b.time);
  const enrichment = [];
  for (const e of net.enrichment.values()) if (!G.chance(o.dropGeoRate)) enrichment.push(e);
  return { records: all, enrichment, tzByUser };
}

const ENRICH_HEADERS = ['ip', 'country', 'city', 'latitude', 'longitude', 'asn', 'asn_org', 'is_hosting', 'is_vpn', 'is_tor'];
const UAL_HEADERS = ['CreationDate', 'UserIds', 'Operations', 'RecordType', 'AuditData'];

module.exports = { generate, SCENARIOS, SCENARIO_WEIGHTS, CITIES, ENRICH_HEADERS, UAL_HEADERS, UA, APPS };
