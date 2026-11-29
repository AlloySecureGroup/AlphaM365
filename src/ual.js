/*
 * ual.js
 * ------
 * Turns rows from a Microsoft 365 Unified Audit Log (UAL) CSV export into
 * normalized login events.
 *
 * Scope: ONLY UAL sign-in records, i.e. RecordType 15
 * (AzureActiveDirectoryStsLogon) with Operation UserLoggedIn or
 * UserLoginFailed. Entra ID sign-in logs are a different schema and are not
 * handled here. See docs/UAL_SCHEMA.md for the full field reference.
 *
 * Accepted CSV layouts
 *   1. Native export (Purview portal or Search-UnifiedAuditLog | Export-Csv):
 *      CreationDate, UserIds, Operations, AuditData  (+ optional RecordType,
 *      RecordId, Operation, UserId ...). AuditData is a JSON string.
 *   2. Flattened export (for example Excel Power Query "expanded" AuditData):
 *      columns such as ClientIP, ActorIpAddress, UserAgent, RequestType,
 *      ErrorNumber, DeviceProperties.OS ... Lookups are case-insensitive and
 *      ignore an "AuditData." prefix.
 *   3. Either layout plus optional enrichment columns added by an analyst:
 *      Country, City, Latitude, Longitude, ASN, ASNOrg, IsHosting, IsVPN, IsTor
 *
 * Field quirks handled (documented by Microsoft Q&A samples, Sekoia, Elastic):
 *   - Real records use ErrorNumber (docs say ErrorCode), TrustType (docs say
 *     DeviceTrustType), BrowserType (docs say Browser).
 *   - ExtendedProperties and DeviceProperties are arrays of {Name, Value}
 *     and every Value is a string.
 *   - ActorIpAddress is preferred, ClientIP is the fallback.
 *   - AuditData.CreationTime is UTC without a trailing "Z".
 *   - ResultStatus "Success" only means the call was logged. A UserLoggedIn
 *     record can still carry a non zero ErrorNumber / LogonError.
 */
(function (global) {
  'use strict';
  const NS = (global.UALC = global.UALC || {});

  const LOGIN_OPERATIONS = ['userloggedin', 'userloginfailed'];

  /** Build a case-insensitive key lookup for a flat object. */
  function ciIndex(obj) {
    const idx = {};
    for (const k of Object.keys(obj || {})) {
      const norm = k.toLowerCase().replace(/^auditdata\./, '').replace(/[\s_]/g, '');
      if (!(norm in idx)) idx[norm] = k;
    }
    return idx;
  }

  function ciGet(obj, idx, names) {
    for (const n of names) {
      const key = idx[n.toLowerCase().replace(/[\s_]/g, '')];
      if (key !== undefined) {
        const v = obj[key];
        if (v !== undefined && v !== null && String(v).trim() !== '') return v;
      }
    }
    return undefined;
  }

  /** Convert a UAL [{Name, Value}] array to a plain object. */
  function nameValueToObject(arr) {
    const o = {};
    if (Array.isArray(arr)) {
      for (const p of arr) if (p && p.Name !== undefined) o[p.Name] = p.Value;
    }
    return o;
  }

  /** Parse UAL timestamps. AuditData.CreationTime has no zone and is UTC. */
  function parseTime(v) {
    if (v === undefined || v === null || v === '') return NaN;
    let s = String(v).trim();
    // ISO without zone -> treat as UTC.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s += 'Z';
    // "2024-05-01 10:31:42" -> ISO UTC
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(' ', 'T') + 'Z';
    const t = Date.parse(s);
    return t;
  }

  function toBool(v) {
    if (v === undefined || v === null || v === '') return null;
    const s = String(v).trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes') return true;
    if (s === 'false' || s === '0' || s === 'no') return false;
    return null;
  }

  function toNum(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Normalize one CSV record into a login event, or return null if the row is
   * not a UAL login record.
   * @param {Object} rec CSV record (header -> string)
   * @param {number} rowIndex original row number (1 based, excludes header)
   */
  function normalize(rec, rowIndex) {
    const idx = ciIndex(rec);
    let ad = {};
    const rawAudit = ciGet(rec, idx, ['AuditData']);
    if (rawAudit !== undefined) {
      try {
        ad = JSON.parse(rawAudit);
      } catch (e) {
        return { error: 'AuditData is not valid JSON', rowIndex };
      }
    }
    const adIdx = ciIndex(ad);
    // get(): AuditData first, then flat CSV columns.
    const get = (...names) => {
      const v = ciGet(ad, adIdx, names);
      return v !== undefined ? v : ciGet(rec, idx, names);
    };

    const operation = String(get('Operation', 'Operations') || '').trim();
    const recordType = String(get('RecordType') || '').trim();
    const isLogin =
      LOGIN_OPERATIONS.includes(operation.toLowerCase()) ||
      recordType === '15' ||
      recordType.toLowerCase() === 'azureactivedirectorystslogon';
    if (!isLogin) return null;

    // ExtendedProperties / DeviceProperties: arrays in native JSON, or flattened columns.
    const ext = nameValueToObject(ad.ExtendedProperties);
    const dev = nameValueToObject(ad.DeviceProperties);
    const extIdx = ciIndex(ext);
    const devIdx = ciIndex(dev);
    const getExt = (...names) => {
      const v = ciGet(ext, extIdx, names);
      if (v !== undefined) return v;
      return get(...names, ...names.map((n) => 'ExtendedProperties.' + n));
    };
    const getDev = (...names) => {
      const v = ciGet(dev, devIdx, names);
      if (v !== undefined) return v;
      return ciGet(rec, idx, names.map((n) => 'DeviceProperties.' + n));
    };

    const time = parseTime(get('CreationTime', 'CreationDate', 'TimeGenerated', 'Timestamp'));
    const errorRaw = get('ErrorNumber', 'ErrorCode');
    let errorNumber = toNum(errorRaw);
    if (errorNumber === null) errorNumber = operation.toLowerCase() === 'userloginfailed' ? -1 : 0;

    const ip = String(get('ActorIpAddress', 'ClientIP', 'ClientIPAddress', 'IPAddress', 'IP') || '')
      .trim()
      // strip IPv4 port suffix "1.2.3.4:5678" and IPv6 brackets "[::1]:443"
      .replace(/^\[(.*)\](:\d+)?$/, '$1')
      .replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');

    const geo = {
      country: get('Country', 'CountryCode', 'GeoCountry'),
      city: get('City', 'GeoCity'),
      lat: toNum(get('Latitude', 'Lat')),
      lon: toNum(get('Longitude', 'Lon', 'Lng')),
      asn: get('ASN', 'AsNumber'),
      asnOrg: get('ASNOrg', 'Org', 'ISP', 'AsOrg'),
      isHosting: toBool(get('IsHosting', 'Hosting', 'IsDatacenter')),
      isVpn: toBool(get('IsVPN', 'VPN', 'IsProxy')),
      isTor: toBool(get('IsTor', 'Tor')),
    };
    const hasRowGeo = Object.values(geo).some((v) => v !== undefined && v !== null);

    return {
      rowIndex,
      time,
      user: String(get('UserId', 'UserIds', 'UserPrincipalName') || '').trim(),
      operation,
      ip,
      userAgent: String(getExt('UserAgent') || get('UserAgent', 'ClientInfoString') || ''),
      requestType: String(getExt('RequestType') || ''),
      resultStatusDetail: String(getExt('ResultStatusDetail') || ''),
      authMethod: toNum(getExt('UserAuthenticationMethod')),
      keepMeSignedIn: toBool(getExt('KeepMeSignedIn')),
      errorNumber,
      logonError: String(get('LogonError') || ''),
      applicationId: String(get('ApplicationId', 'AppId') || '').toLowerCase(),
      objectId: String(get('ObjectId') || '').toLowerCase(),
      correlationId: String(get('InterSystemsId') || ''),
      device: {
        id: String(getDev('Id', 'DeviceId') || ''),
        name: String(getDev('DisplayName') || ''),
        os: String(getDev('OS') || ''),
        browser: String(getDev('BrowserType', 'Browser') || ''),
        isCompliant: toBool(getDev('IsCompliant')),
        isCompliantAndManaged: toBool(getDev('IsCompliantAndManaged')),
        trustType: String(getDev('TrustType', 'DeviceTrustType') || ''),
      },
      sessionId: String(getDev('SessionId') || get('SessionId') || ''),
      rowGeo: hasRowGeo ? geo : null,
    };
  }

  /**
   * Parse a CSV text into sorted login events.
   * @returns {{events: Object[], skipped: number, errors: Object[], users: string[]}}
   */
  function eventsFromCSV(text) {
    const { records } = NS.csv.parse(text);
    const events = [];
    const errors = [];
    let skipped = 0;
    records.forEach((r, i) => {
      const e = normalize(r, i + 1);
      if (e === null) skipped++;
      else if (e.error) errors.push(e);
      else if (!Number.isFinite(e.time)) errors.push({ rowIndex: i + 1, error: 'Unparseable timestamp' });
      else events.push(e);
    });
    events.sort((a, b) => a.time - b.time);
    const users = Array.from(new Set(events.map((e) => e.user.toLowerCase()).filter(Boolean)));
    return { events, skipped, errors, users };
  }

  NS.ual = { normalize, eventsFromCSV, parseTime, nameValueToObject };
  if (typeof module === 'object' && module.exports) module.exports = NS.ual;
})(typeof globalThis !== 'undefined' ? globalThis : this);
