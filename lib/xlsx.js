// A small Excel (.xlsx) writer, so the report needs no outside library to keep updated.
//   workbook([{ name, widths: [30, 14], head: 3, landscape, rows: [[cell, ...], ...] }]) -> Buffer
// A cell is text, a number, null, or { v: value, f: 'SUM(B2:B9)', s: 'money' }. Text is always written as text, so nothing typed
// by a buyer can run as a formula.
const zlib = require('node:zlib');

const STYLES = {
  text: {}, wrap: { wrap: 1 }, after: { align: 'left', indent: 1 }, headafter: { font: 3, fill: 2, align: 'left', indent: 1, wrap: 1 }, muted: { font: 4 }, bold: { font: 1 }, title: { font: 2 }, head: { font: 3, fill: 2, wrap: 1 }, headnum: { font: 3, fill: 2, align: 'right', wrap: 1 },
  money: { num: 164 }, int: { num: 165 }, percent: { num: 9 }, date: { num: 166, align: 'left' }, datetime: { num: 167, align: 'left' },
  subtotal: { font: 1, border: 1 }, subtotalmoney: { font: 1, num: 164, border: 1 }, subtotalint: { font: 1, num: 165, border: 1 },
  total: { font: 1, border: 2, fill: 3 }, totalmoney: { font: 1, num: 164, border: 2, fill: 3 }, sign: { border: 3 },
};
const NAMES = Object.keys(STYLES);

const x = (s) => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const col = (n) => (n >= 26 ? col(Math.floor(n / 26) - 1) : '') + String.fromCharCode(65 + (n % 26));
// Excel counts days from 1900. Dates come in as "2026-12-28" or a full timestamp, shown in Manila time.
const serial = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(v) : Date.parse(v) + 8 * 3600e3) / 86400e3 + 25569;

function cellXml(c, r, i) {
  if (c === null || c === undefined || c === '') return '';
  const { v, f, s = 'text' } = typeof c === 'object' ? c : { v: c };
  const at = `r="${col(i)}${r}" s="${NAMES.indexOf(s)}"`;
  if (f) return `<c ${at}><f>${x(f)}</f>${v === undefined ? '' : `<v>${v}</v>`}</c>`;
  if (v === null || v === undefined || v === '') return `<c ${at}/>`;
  if ((s === 'date' || s === 'datetime')) return `<c ${at}><v>${serial(v)}</v></c>`;
  if (typeof v === 'number') return `<c ${at}><v>${v}</v></c>`;
  return `<c ${at} t="inlineStr"><is><t xml:space="preserve">${x(v)}</t></is></c>`;
}
function sheetXml({ widths = [], head = 0, rows, landscape }) {
  const pane = head ? `<pane ySplit="${head}" topLeftCell="A${head + 1}" activePane="bottomLeft" state="frozen"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
<sheetViews><sheetView showGridLines="0" workbookViewId="0">${pane}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>
${widths.length ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : ''}
<sheetData>${rows.map((r, i) => r && r.length ? `<row r="${i + 1}">${r.map((c, j) => cellXml(c, i + 1, j)).join('')}</row>` : '').join('')}</sheetData>
<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/><pageSetup paperSize="9" orientation="${landscape ? 'landscape' : 'portrait'}" fitToWidth="1" fitToHeight="0"/></worksheet>`;
}
function stylesXml() {
  const font = (extra) => `<font>${extra}<name val="Calibri"/><family val="2"/></font>`;
  const line = (side, style) => `<${side} style="${style}"><color rgb="FF8A92A1"/></${side}>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="4"><numFmt numFmtId="164" formatCode="&quot;₱&quot;#,##0.00;[Red]\\-&quot;₱&quot;#,##0.00"/><numFmt numFmtId="165" formatCode="#,##0"/><numFmt numFmtId="166" formatCode="mmm\\ d\\,\\ yyyy"/><numFmt numFmtId="167" formatCode="mmm\\ d\\,\\ yyyy\\ h:mm\\ AM/PM"/></numFmts>
<fonts count="5">${font('<sz val="11"/>')}${font('<b/><sz val="11"/>')}${font('<b/><sz val="16"/><color rgb="FF2B3140"/>')}${font('<b/><sz val="11"/><color rgb="FFFFFFFF"/>')}${font('<sz val="10"/><color rgb="FF5F6878"/>')}</fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFC0262D"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE6E9EF"/></patternFill></fill></fills>
<borders count="4"><border/><border><left/><right/>${line('top', 'thin')}<bottom/></border><border><left/><right/>${line('top', 'thin')}${line('bottom', 'double')}</border><border><left/><right/><top/>${line('bottom', 'thin')}</border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${NAMES.length}">${NAMES.map((n) => STYLES[n]).map((s) => `<xf numFmtId="${s.num || 0}" fontId="${s.font || 0}" fillId="${s.fill || 0}" borderId="${s.border || 0}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"${s.align ? ` horizontal="${s.align}"` : ''}${s.indent ? ` indent="${s.indent}"` : ''}${s.wrap ? ' wrapText="1"' : ''}/></xf>`).join('')}</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}

// An .xlsx file is a zip of small XML files.
function zip(files) {
  const parts = [], index = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text), packed = zlib.deflateRawSync(data), n = Buffer.from(name), crc = zlib.crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8); h.writeUInt32LE(0x5a210000, 10);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(packed.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); h.copy(c, 6, 4, 30); c.writeUInt32LE(offset, 42);
    parts.push(h, n, packed); index.push(c, n);
    offset += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(index), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

function workbook(sheets) {
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.', rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const names = sheets.map((s) => s.name.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
  return zip([
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets>${names.map((n, i) => `<sheet name="${x(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', stylesXml()],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)]),
  ]);
}

module.exports = { workbook };
