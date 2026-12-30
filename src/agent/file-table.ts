import { zipSync } from 'fflate';

// Parse before checking for formulas: commas, quotes and line breaks inside quoted
// fields are data. Reject malformed records instead of guessing at the delimiter.
const parseCsv = (text: string) => {
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n?|\n|$)/y;
  const rows: string[][] = [];
  let row: string[] = [];
  for (;;) {
    const match = field.exec(text);
    if (!match) throw new Error('Malformed CSV quoting');
    row.push(match[1]?.replaceAll('""', '"') ?? match[2]!);
    if (match[3] === ',') continue;
    rows.push(row);
    if (field.lastIndex === text.length) return rows;
    row = [];
  }
};

const matrix = (text: string): string[][] => {
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON matrix');
  }
  if (!Array.isArray(rows)) throw new Error('Expected a JSON array of rows');
  return rows.map((row: unknown) => {
    if (!Array.isArray(row)) throw new Error('Expected an array of cells');
    return row.map((cell: unknown) => {
      if (cell === null) return '';
      if (typeof cell !== 'string' && typeof cell !== 'boolean' && !Number.isFinite(cell))
        throw new Error('Expected a scalar cell');
      return String(cell);
    });
  });
};

const number = /^-?(?:0|[1-9]\d{0,12})(?:\.\d+)?$/;

export const renderTable = (content: string, xlsx: boolean) => {
  const text = content.replace(/^\uFEFF/, '');
  const rows = xlsx && text.trimStart().startsWith('[') ? matrix(text) : parseCsv(text);
  const columns = rows[0]?.length;
  if (!columns || columns > 100 || rows.length > 2000 || rows.length * columns > 10000)
    throw new Error('Expected 1–100 columns, 1–2000 rows and at most 10000 cells');
  for (const row of rows) {
    if (row.length !== columns) throw new Error('Inconsistent table width');
    for (const cell of row) {
      if (
        cell.length > 32767 ||
        /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(cell)
      )
        throw new Error('Invalid spreadsheet cell');
    }
  }
  if (xlsx) return workbook(rows);

  const quote = (cell: string) => {
    // Leading whitespace is protected by the apostrophe. Reject ambiguous internal
    // delimiters for regional spreadsheet importers treating ; or TAB as a separator.
    if (/[;\t\r\n][ "\p{Z}\p{Cf}]*[=+@\-＝＋＠－]/u.test(cell.trimStart()))
      throw new Error('Ambiguous CSV formula');
    const prefix = /^[\s\p{Cf}]*[=+@\-＝＋＠－]/u.test(cell) && !number.test(cell) ? "'" : '';
    return `"${prefix}${cell.replaceAll('"', '""')}"`;
  };
  return Buffer.from(rows.map((row) => row.map(quote).join(',')).join('\r\n'));
};

// All package paths and relationship targets are constants. Only literal inline
// strings or decimal numbers enter the XML; there are no formulas or external links.
const workbook = (rows: string[][]) => {
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006';
  const relationship = (type: string, target: string) =>
    Buffer.from(
      `<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`,
    );
  const cellXml = (cell: string) => {
    if (cell.length <= 15 && number.test(cell)) return `<c><v>${cell}</v></c>`;
    const escaped = cell
      .replace(/_x[\da-f]{4}_/gi, (code) => `_x005F_${code.slice(1)}`)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('\r', '&#13;');
    return `<c t="inlineStr"><is><t xml:space="preserve">${escaped}</t></is></c>`;
  };
  const data = rows.map((row) => `<row>${row.map(cellXml).join('')}</row>`).join('');
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': Buffer.from(`<Types xmlns="${pkg}/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
    </Types>`),
      '_rels/.rels': relationship('officeDocument', 'xl/workbook.xml'),
      'xl/workbook.xml': Buffer.from(
        `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ),
      'xl/_rels/workbook.xml.rels': relationship('worksheet', 'worksheets/sheet1.xml'),
      'xl/worksheets/sheet1.xml': Buffer.from(
        `<worksheet xmlns="${main}"><sheetData>${data}</sheetData></worksheet>`,
      ),
    }),
  );
};
