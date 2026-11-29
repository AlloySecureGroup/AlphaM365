/*
 * csv.js
 * ------
 * A small RFC 4180 compliant CSV parser and writer.
 *
 * Why not split on commas? The UAL export puts a full JSON document in the
 * AuditData column. That JSON contains commas, quotes (escaped as "") and
 * occasionally newlines, so a naive split breaks every row. This parser walks
 * the text one character at a time and tracks whether it is inside a quoted
 * field.
 *
 * Works in the browser (attaches to window.UALC.csv) and in Node
 * (module.exports).
 */
(function (global) {
  'use strict';
  const NS = (global.UALC = global.UALC || {});

  /**
   * Parse CSV text into an array of rows (each row an array of strings).
   * @param {string} text Raw CSV text.
   * @returns {string[][]}
   */
  function parseRows(text) {
    // Strip a UTF-8 byte order mark. Purview exports frequently include one.
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') {
            field += '"'; // escaped quote
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += c;
        }
        continue;
      }
      if (c === '"') {
        inQuotes = true;
      } else if (c === ',') {
        row.push(field);
        field = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += c;
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    // Drop fully empty lines.
    return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
  }

  /**
   * Parse CSV text into objects keyed by header name.
   * Header names are trimmed. Lookups elsewhere are case-insensitive.
   * @param {string} text
   * @returns {{headers: string[], records: Object[]}}
   */
  function parse(text) {
    const rows = parseRows(text);
    if (rows.length === 0) return { headers: [], records: [] };
    const headers = rows[0].map((h) => h.trim());
    const records = rows.slice(1).map((r) => {
      const o = {};
      headers.forEach((h, idx) => {
        o[h] = r[idx] !== undefined ? r[idx] : '';
      });
      return o;
    });
    return { headers, records };
  }

  /** Quote a value for CSV output when needed. */
  function quote(v) {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /**
   * Serialize an array of objects to CSV.
   * @param {string[]} headers
   * @param {Object[]} records
   */
  function stringify(headers, records) {
    const lines = [headers.map(quote).join(',')];
    for (const r of records) lines.push(headers.map((h) => quote(r[h])).join(','));
    return lines.join('\r\n') + '\r\n';
  }

  NS.csv = { parse, parseRows, stringify, quote };
  if (typeof module === 'object' && module.exports) module.exports = NS.csv;
})(typeof globalThis !== 'undefined' ? globalThis : this);
