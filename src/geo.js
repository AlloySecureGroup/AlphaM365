/*
 * geo.js
 * ------
 * IP enrichment and distance math.
 *
 * The UAL does NOT contain location. Location, ASN and hosting/VPN/Tor flags
 * must come from an IP intelligence source (MaxMind GeoLite2, ipinfo,
 * IP2Location, your SIEM's enrichment, ...). This app is fully offline, so
 * enrichment is supplied by the user in one of two ways:
 *
 *   a) Extra columns on the UAL CSV rows (Country, Latitude, Longitude, ASN,
 *      ASNOrg, IsHosting, IsVPN, IsTor). See ual.js.
 *   b) A separate enrichment CSV with header:
 *        ip,country,city,latitude,longitude,asn,asn_org,is_hosting,is_vpn,is_tor
 *      Exact IPs or CIDR ranges (IPv4) are accepted in the ip column.
 *
 * When both exist, row columns win. When neither exists the location
 * features are zeroed and the geo_unknown feature is set to 1 so the network
 * knows the signal is missing rather than benign.
 */
(function (global) {
  'use strict';
  const NS = (global.UALC = global.UALC || {});

  /**
   * Organizations commonly seen as attacker infrastructure in M365 intrusions
   * (cloud VPS, bulletproof hosting, commercial VPN egress). Used ONLY when
   * the enrichment source gives an org name but no explicit hosting flag.
   * Sources: Proofpoint (axios / node-fetch campaigns), Elastic and
   * Huntress device code and AiTM reports. This list is intentionally short;
   * replace it with a real ASN classification feed in production.
   */
  const HOSTING_ORG_PATTERNS = [
    /digitalocean/i, /linode|akamai connected cloud/i, /vultr|choopa|constant company/i,
    /\bovh/i, /hetzner/i, /m247/i, /leaseweb/i, /contabo/i, /namecheap/i, /baxet/i,
    /\bmt6\b/i, /railway/i, /hz hosting/i, /bl networks/i, /datacamp/i, /packethub/i,
    /amazon|aws|ec2/i, /google cloud/i, /oracle cloud/i, /alibaba/i, /tencent cloud/i,
    /hostinger/i, /ionos/i, /scaleway/i, /psychz/i, /quadranet/i, /colocrossing/i,
  ];
  const VPN_ORG_PATTERNS = [/nordvpn|tefincom/i, /expressvpn/i, /surfshark/i, /private internet access/i, /mullvad/i, /proton/i, /cyberghost/i];

  function toBool(v) {
    if (v === undefined || v === null || v === '') return null;
    const s = String(v).trim().toLowerCase();
    if (['true', '1', 'yes', 'y'].includes(s)) return true;
    if (['false', '0', 'no', 'n'].includes(s)) return false;
    return null;
  }

  function ipv4ToInt(ip) {
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
    if (!m) return null;
    return ((+m[1] << 24) >>> 0) + (+m[2] << 16) + (+m[3] << 8) + +m[4];
  }

  /** Build a lookup function from enrichment CSV text. */
  function buildEnrichment(text) {
    const exact = new Map();
    const ranges = [];
    if (!text) return { lookup: () => null, size: 0 };
    const { records } = NS.csv.parse(text);
    for (const r of records) {
      const lc = {};
      for (const k of Object.keys(r)) lc[k.toLowerCase().trim()] = r[k];
      const ip = (lc.ip || lc.network || lc.cidr || '').trim();
      if (!ip) continue;
      const num = (v) => (v === undefined || v === '' ? null : Number(v));
      const info = {
        country: lc.country || lc.country_code || undefined,
        city: lc.city || undefined,
        lat: num(lc.latitude || lc.lat),
        lon: num(lc.longitude || lc.lon || lc.lng),
        asn: lc.asn || undefined,
        asnOrg: lc.asn_org || lc.org || lc.isp || undefined,
        isHosting: toBool(lc.is_hosting),
        isVpn: toBool(lc.is_vpn || lc.is_proxy),
        isTor: toBool(lc.is_tor),
      };
      if (ip.includes('/')) {
        const [base, bits] = ip.split('/');
        const b = ipv4ToInt(base);
        const n = Number(bits);
        if (b !== null && n >= 0 && n <= 32) {
          const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
          ranges.push({ start: (b & mask) >>> 0, mask, bits: n, info });
        }
      } else {
        exact.set(ip.toLowerCase(), info);
      }
    }
    ranges.sort((a, b) => b.bits - a.bits); // most specific first
    return {
      size: exact.size + ranges.length,
      lookup(ip) {
        if (!ip) return null;
        const hit = exact.get(ip.toLowerCase());
        if (hit) return hit;
        const v = ipv4ToInt(ip);
        if (v === null) return null;
        for (const r of ranges) if (((v & r.mask) >>> 0) === r.start) return r.info;
        return null;
      },
    };
  }

  /** Merge row level geo (wins) with enrichment lookup, then infer flags from org name. */
  function resolve(event, enrichment) {
    const fromTable = enrichment ? enrichment.lookup(event.ip) : null;
    const row = event.rowGeo || {};
    const t = fromTable || {};
    const pick = (k) => (row[k] !== undefined && row[k] !== null ? row[k] : t[k] !== undefined ? t[k] : null);
    const g = {
      country: pick('country'),
      city: pick('city'),
      lat: pick('lat'),
      lon: pick('lon'),
      asn: pick('asn'),
      asnOrg: pick('asnOrg'),
      isHosting: pick('isHosting'),
      isVpn: pick('isVpn'),
      isTor: pick('isTor'),
    };
    if (g.asnOrg) {
      if (g.isHosting === null && HOSTING_ORG_PATTERNS.some((p) => p.test(g.asnOrg))) g.isHosting = true;
      if (g.isVpn === null && VPN_ORG_PATTERNS.some((p) => p.test(g.asnOrg))) g.isVpn = true;
    }
    g.known = g.country !== null || (g.lat !== null && g.lon !== null);
    return g;
  }

  /** Great circle distance in kilometres (haversine, Earth radius 6371 km). */
  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  NS.geo = { buildEnrichment, resolve, haversineKm, HOSTING_ORG_PATTERNS, VPN_ORG_PATTERNS };
  if (typeof module === 'object' && module.exports) module.exports = NS.geo;
})(typeof globalThis !== 'undefined' ? globalThis : this);
