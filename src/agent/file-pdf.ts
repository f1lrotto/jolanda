import { readFile } from 'node:fs/promises';
import fontkit from '@pdf-lib/fontkit';
import {
  beginText,
  drawSvgPath,
  endText,
  moveText,
  PageSizes,
  PDFDocument,
  PDFHexString,
  type PDFRef,
  rgb,
  setFontAndSize,
  showText,
} from 'pdf-lib';

const size = 11;
const margin = 48;
const hex = (n: number) => n.toString(16).padStart(2, '0');

// Fontsource ships WOFF2, which isn't a PDF font format and can't be subset by
// pdf-lib's TrueType embedder. Embed just the used Noto outlines as a Type 3
// font, with a Unicode map for selection, search and copy/paste.
export const renderPdf = async (content: string) => {
  const fonts = await Promise.all(
    ['latin', 'latin-ext'].map(async (subset) => {
      const url = import.meta.resolve(
        `@fontsource/noto-sans/files/noto-sans-${subset}-400-normal.woff2`,
      );
      return fontkit.create(await readFile(new URL(url)));
    }),
  );
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const text = content
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replaceAll('\t', '    ')
    .replace(/[^\n]/gu, (ch) =>
      fonts.some((font) => font.hasGlyphForCodePoint(ch.codePointAt(0)!))
        ? ch
        : `[U+${ch.codePointAt(0)!.toString(16).toUpperCase()}]`,
    );
  const alphabet = [...new Set(text.replaceAll('\n', ''))];
  if (alphabet.length > 255) throw new Error('Too many distinct characters for a PDF');
  const codes = new Map<string, { code: string; width: number }>();
  const outlines: Record<string, PDFRef> = {};
  const widths: number[] = [];
  const mappings: string[] = [];
  for (const ch of alphabet) {
    const point = ch.codePointAt(0)!;
    const glyph = fonts.find((font) => font.hasGlyphForCodePoint(point))!.glyphForCodePoint(point);
    const code = hex(codes.size + 1);
    const width = glyph.advanceWidth;
    widths.push(width);
    codes.set(ch, { code, width: (width * size) / 1000 });
    mappings.push(`<${code}> <${hex(point).padStart(4, '0')}>`);
    const path = glyph.path.toSVG();
    const ops = path
      ? drawSvgPath(path, {
          x: 0,
          y: 0,
          scale: 1,
          color: rgb(0, 0, 0),
          borderColor: undefined,
          borderWidth: 0,
        })
      : [];
    outlines[`g${code}`] = ctx.register(
      ctx.flateStream(`${width} 0 d0\n1 0 0 -1 0 0 cm\n${ops.join('\n')}`),
    );
  }
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
    /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
    /CMapName /Noto-UCS def /CMapType 2 def
    1 begincodespacerange <00> <FF> endcodespacerange
    ${mappings.map((pair) => `1 beginbfchar ${pair} endbfchar`).join('\n')}
    endcmap CMapName currentdict /CMap defineresource pop end end`;
  const font = ctx.register(
    ctx.obj({
      Type: 'Font',
      Subtype: 'Type3',
      FontBBox: [-600, -400, 1600, 1400],
      FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
      CharProcs: outlines,
      FirstChar: 1,
      LastChar: codes.size,
      Widths: widths,
      Resources: {},
      Encoding: { Type: 'Encoding', Differences: [1, ...Object.keys(outlines)] },
      ToUnicode: ctx.register(ctx.flateStream(cmap)),
    }),
  );
  const [width, height] = PageSizes.A4;
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    let used = 0;
    for (const word of paragraph.match(/\S+|\s+/gu) ?? []) {
      const letters = [...word].map((ch) => codes.get(ch)!);
      const length = letters.reduce((sum, glyph) => sum + glyph.width, 0);
      if (used && used + length > width - 2 * margin) {
        lines.push(line);
        line = '';
        used = 0;
      }
      for (const letter of letters) {
        if (used + letter.width > width - 2 * margin) {
          lines.push(line);
          line = '';
          used = 0;
        }
        line += letter.code;
        used += letter.width;
      }
    }
    lines.push(line);
  }
  const perPage = Math.floor((height - 2 * margin) / 16);
  if (lines.length > perPage * 32) throw new Error('PDF exceeds 32 pages');
  for (let i = 0; i < lines.length; i += perPage) {
    const page = doc.addPage(PageSizes.A4);
    const key = page.node.newFontDictionary('Noto', font);
    page.pushOperators(beginText(), setFontAndSize(key, size), moveText(margin, height - margin));
    for (const line of lines.slice(i, i + perPage)) {
      page.pushOperators(moveText(0, -16), showText(PDFHexString.of(line)));
    }
    page.pushOperators(endText());
  }
  return Buffer.from(await doc.save());
};
