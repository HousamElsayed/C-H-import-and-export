/* Elite+ CRM — minimal spreadsheet reader for lead imports (no dependencies).
   .xlsx: unzips with the browser's DecompressionStream and reads the first worksheet.
   .csv:  UTF-8 (with or without BOM), falls back to Windows-1256 (Arabic Excel); comma, semicolon or tab.
   Returns { rows: string[][] } with every cell as text; Excel date cells come back as YYYY-MM-DD. */
(() => {
  'use strict';
  const MAX_BYTES = 10 * 1024 * 1024;

  async function inflate(bytes) {
    const ds = new DecompressionStream('deflate-raw');
    const out = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(out).arrayBuffer());
  }

  // Reads the zip central directory → Map(name → {method, offset, size}).
  function zipIndex(buf) {
    const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('NOT_XLSX');
    const n = v.getUint16(eocd + 10, true); let p = v.getUint32(eocd + 16, true);
    const files = new Map(); const dec = new TextDecoder();
    for (let k = 0; k < n; k++) {
      if (v.getUint32(p, true) !== 0x02014b50) throw new Error('NOT_XLSX');
      const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true);
      const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true);
      const off = v.getUint32(p + 42, true);
      files.set(dec.decode(buf.subarray(p + 46, p + 46 + nl)), { method, off, size });
      p += 46 + nl + xl + cl;
    }
    return { v, files };
  }
  async function zipText(buf, z, name) {
    const f = z.files.get(name); if (!f) return null;
    const nl = z.v.getUint16(f.off + 26, true), xl = z.v.getUint16(f.off + 28, true);
    const start = f.off + 30 + nl + xl; const raw = buf.subarray(start, start + f.size);
    if (f.method === 0) return new TextDecoder().decode(raw);
    if (f.method === 8) return new TextDecoder().decode(await inflate(raw));
    throw new Error('NOT_XLSX');
  }
  const xml = (s) => new DOMParser().parseFromString(s, 'application/xml');
  const kids = (el, name) => Array.from(el.getElementsByTagNameNS('*', name));
  const colIndex = (ref) => { let n = 0; for (const ch of ref.replace(/[0-9]/g, '')) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
  const serialToISO = (n) => new Date(Math.round((n - 25569) * 86400e3)).toISOString().slice(0, 10);
  const DATE_FMT_IDS = new Set([14, 15, 16, 17, 22, 27, 30, 36, 50, 57]);

  async function readXlsx(buf) {
    const z = zipIndex(buf);
    // First sheet in workbook order.
    const wb = xml(await zipText(buf, z, 'xl/workbook.xml') || '');
    const first = kids(wb, 'sheet')[0]; if (!first) throw new Error('EMPTY');
    const rid = first.getAttribute('r:id') || first.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
    let path = 'xl/worksheets/sheet1.xml';
    const rels = await zipText(buf, z, 'xl/_rels/workbook.xml.rels');
    if (rels && rid) {
      const r = kids(xml(rels), 'Relationship').find((x) => x.getAttribute('Id') === rid);
      if (r) { const t = r.getAttribute('Target').replace(/^\//, ''); path = t.startsWith('xl/') ? t : 'xl/' + t; }
    }
    const sstXml = await zipText(buf, z, 'xl/sharedStrings.xml');
    const sst = sstXml ? kids(xml(sstXml), 'si').map((si) => kids(si, 't').map((t) => t.textContent).join('')) : [];
    // Which cell styles are dates (built-in date formats or custom formats containing d/m/y).
    const dateStyles = new Set();
    const stylesXml = await zipText(buf, z, 'xl/styles.xml');
    if (stylesXml) {
      const st = xml(stylesXml); const custom = new Map();
      kids(st, 'numFmt').forEach((f) => custom.set(+f.getAttribute('numFmtId'), f.getAttribute('formatCode') || ''));
      const xfs = kids(st, 'cellXfs')[0];
      if (xfs) Array.from(xfs.children).forEach((xf, i) => {
        const id = +xf.getAttribute('numFmtId');
        const code = custom.get(id);
        if (DATE_FMT_IDS.has(id) || (code && /[dy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]/g, '')) && !/^[#0.,%\s]+$/.test(code))) dateStyles.add(i);
      });
    }
    const sheet = await zipText(buf, z, path); if (!sheet) throw new Error('EMPTY');
    const rows = [];
    kids(xml(sheet), 'row').forEach((row) => {
      const r = +row.getAttribute('r') - 1; const out = [];
      kids(row, 'c').forEach((c) => {
        const ref = c.getAttribute('r'); const i = ref ? colIndex(ref) : out.length;
        const t = c.getAttribute('t'); const s = +(c.getAttribute('s') || 0);
        const vEl = kids(c, 'v')[0]; const raw = vEl ? vEl.textContent : '';
        let val = '';
        if (t === 's') val = sst[+raw] ?? '';
        else if (t === 'inlineStr') val = kids(c, 't').map((x) => x.textContent).join('');
        else if (t === 'b') val = raw === '1' ? 'TRUE' : 'FALSE';
        else if (t === 'str' || t === 'e') val = raw;
        else if (raw !== '' && dateStyles.has(s) && +raw > 1 && +raw < 80000) val = serialToISO(+raw);
        else val = raw;
        out[i] = String(val).trim();
      });
      rows[r >= 0 ? r : rows.length] = Array.from(out, (x) => x ?? '');
    });
    return Array.from(rows, (x) => x ?? []);
  }

  function readCsv(buf) {
    let text = new TextDecoder('utf-8').decode(buf);
    if (text.includes('�')) { try { text = new TextDecoder('windows-1256').decode(buf); } catch { /* keep utf-8 */ } }
    text = text.replace(/^﻿/, '');
    const head = text.slice(0, 2000).split(/\r?\n/)[0];
    const delim = [',', ';', '\t'].map((d) => [d, head.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
      if (ch === '"') q = true;
      else if (ch === delim) { row.push(cell.trim()); cell = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
    return rows;
  }

  async function readFile(file) {
    if (file.size > MAX_BYTES) throw new Error('TOO_BIG');
    const name = file.name.toLowerCase();
    const buf = new Uint8Array(await file.arrayBuffer());
    let rows;
    if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) {
      if (typeof DecompressionStream === 'undefined') throw new Error('OLD_BROWSER');
      rows = await readXlsx(buf);
    } else if (name.endsWith('.csv') || name.endsWith('.txt')) rows = readCsv(buf);
    else if (name.endsWith('.xls')) throw new Error('OLD_XLS');
    else throw new Error('BAD_TYPE');
    rows = rows.filter((r) => r.some((c) => c !== ''));
    if (rows.length < 2) throw new Error('EMPTY');
    return { rows };
  }

  window.CRM_SHEET = { readFile, readCsv };
})();
