import { execFileSync, spawnSync } from 'node:child_process';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { fileSchema, renderFile, renderReport } from '../src/agent/files.js';

describe('agent downloads', () => {
  it('exposes a strict model input with no path, execution or binary parameters', () => {
    expect(z.toJSONSchema(fileSchema)).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        filename: { type: 'string' },
        content: { type: 'string' },
        files: { type: 'array' },
      },
    });
    expect(
      fileSchema.safeParse({ filename: 'a.txt', content: 'text', path: '/etc/hosts' }).success,
    ).toBe(false);
    expect(fileSchema.safeParse({ filename: 'a.txt', content: 12 }).success).toBe(false);
    for (const filename of [
      '../x.txt',
      '/a.txt',
      'C:\\tmp.txt',
      'file:///a.md',
      '.env',
      'LPT1.txt',
      'A..md',
      'x.exe',
      'x.pdf\u202Etxt',
      'nul .txt',
      'x.txt\n',
      'a'.repeat(80) + '.txt',
    ]) {
      expect(fileSchema.safeParse({ filename, content: 'text' }).success, filename).toBe(false);
    }
  });

  it.each([
    ['ukážka.py', 'raise Exception("must not run")'],
    ['a.ts', 'export const x: string = "A";'],
    ['a.txt', '/etc/hosts'],
    ['data.json', '{"items":[1,2]}'],
    ['config.yaml', 'items:\n  - zelená\n  - ružová'],
    ['config.yml', '- name: example\n  enabled: true'],
    [
      'data.xml',
      '<?xml version="1.0" encoding="UTF-8"?>\n<!--note--><root id="1"><v>č &amp; Ž</v><v/><![CDATA[a<b]]></root>',
    ],
  ])('preserves UTF-8 text in %s', async (filename, content) => {
    expect(await renderFile({ filename, content })).toEqual({
      name: filename,
      attachment: Buffer.from(content),
    });
  });

  it('round-trips a web project and neutralized CSV via independent ZIP and CSV readers', async () => {
    const files = [
      { filename: 'index.html', content: '<h1>Žltá</h1><script src="app.js"></script>' },
      { filename: 'style.css', content: 'h1 { color: green; }' },
      { filename: 'app.js', content: 'throw new Error("do not execute");' },
      {
        filename: 'data.csv',
        content: '"a,b","a""b","a\nb",-3.2\r\n"=SUM(1,2)",  +A1,\t@foo,－2+2\n',
      },
    ];
    const file = await renderFile({ filename: 'bundle.zip', files });
    expect(file.name).toBe('bundle.zip');
    const result = execFileSync(
      'python3',
      [
        '-c',
        `import csv,io,json,sys,zipfile
z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
assert z.testzip() is None
print(json.dumps({k: list(csv.reader(io.StringIO(z.read(k).decode()))) if k.endswith('.csv') else z.read(k).decode() for k in z.namelist()}))`,
      ],
      { input: file.attachment },
    );
    expect(JSON.parse(result.toString())).toEqual({
      ...Object.fromEntries(files.slice(0, 3).map(({ filename, content }) => [filename, content])),
      'data.csv': [
        ['a,b', 'a"b', 'a\nb', '-3.2'],
        ["'=SUM(1,2)", "'  +A1", "'\t@foo", "'－2+2"],
      ],
    });
  });

  it.each(['"Meno & <x>",=1+1,42\nA,@test,-4', '[["Meno & <x>","=1+1",42],["A","@test",-4]]'])(
    'produces an XLSX worksheet with escaped, non-executable cells from %s',
    async (content) => {
      const file = await renderFile({ filename: 'data.xlsx', content });
      const result = execFileSync(
        'python3',
        [
          '-c',
          `import io,json,sys,zipfile,xml.etree.ElementTree as ET
z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
assert z.testzip() is None
parts={p:ET.fromstring(z.read(p)) for p in z.namelist()}
assert parts['_rels/.rels'][0].get('Target')=='xl/workbook.xml'
assert parts['xl/_rels/workbook.xml.rels'][0].get('Target')=='worksheets/sheet1.xml'
sheet=parts['xl/worksheets/sheet1.xml']
assert not sheet.findall('.//{*}f')
print(json.dumps([[c.get('t','n'),''.join(c.itertext())] for c in sheet.findall('.//{*}c')]))`,
        ],
        { input: file.attachment },
      );
      expect(JSON.parse(result.toString())).toEqual([
        ['inlineStr', 'Meno & <x>'],
        ['inlineStr', '=1+1'],
        ['n', '42'],
        ['inlineStr', 'A'],
        ['inlineStr', '@test'],
        ['n', '-4'],
      ]);
    },
  );

  it('renders plain text reports with selectable Slovak text, wrapping and pagination', async () => {
    const title = 'Ľahký žltý kôň číta: Päť šálok kávy.';
    const text = `${title}\n${'W'.repeat(300)}\n${'text\n'.repeat(50)}Done 😀`;
    const file = await renderReport('report.pdf', text);
    expect(file.name).toBe('report.pdf');
    expect((await PDFDocument.load(file.attachment)).getPageCount()).toBe(2);
    // Poppler isn't installed on every CI image. Check extracted glyphs when available.
    const extracted = spawnSync('pdftotext', ['-', '-'], {
      input: file.attachment,
      encoding: 'utf8',
    });
    if ((extracted.error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      expect(extracted.status).toBe(0);
      expect(extracted.stderr).toBe('');
      expect(extracted.stdout).toContain(title);
      expect(extracted.stdout.replace(/\s/g, '')).toContain('W'.repeat(300));
      expect(extracted.stdout).toContain('Done [U+1F600]');
    }
    expect(await renderReport('report.md', title)).toEqual({
      name: 'report.md',
      attachment: Buffer.from(title),
    });
    await expect(renderReport('report.html', '<p>x</p>')).rejects.toThrow();
    await expect(renderReport('report.pdf', 'a\n'.repeat(1500))).rejects.toThrow('32 pages');
  });

  it.each([
    ['a.json', '{'],
    ['a.yaml', 'key: ['],
    ['a.yaml', 'plain scalar'],
    ['a.yml', 'a: &a [*a]'],
    ['a.yaml', 'a: !!js/function bad'],
    ['a.xml', '<?XML version="1.0"?><a/>'],
    ['a.xml', '<a></b>'],
    ['a.xml', '<r><a/>'],
    ['a.xml', '<a/><b/>'],
    ['a.xml', '<a x="1" x="2"/>'],
    ['a.xml', '<!DOCTYPE x><x/>'],
    ['a.xml', '<x>&bad;</x>'],
    ['a.xml', '<x a=1/>'],
    ['a.xml', '<x/>junk'],
    ['a.html', 'not markup'],
    ['a.csv', 'a,b\n1'],
    ['a.csv', '"a"x,b'],
    ['a.csv', 'a;=cmd'],
    ['a.xlsx', '[[1],[]]'],
    ['a.xlsx', '[[]]'],
    ['a.xlsx', '[[{}]]'],
    ['a.xlsx', '[1,2]'],
    ['a.xlsx', '[bad'],
    ['a.xlsx', '[["\\u0000"]]'],
    ['a.txt', 'bad\0'],
    ['a.txt', '\ud800'],
    ['a.txt', '  '],
  ])('rejects malformed %s: %s', async (filename, content) => {
    await expect(renderFile({ filename, content })).rejects.toThrow();
  });

  it('enforces upload limits and applies validation to every ZIP member', async () => {
    const entry = { filename: 'a.md', content: 'x' };
    for (const draft of [
      { ...entry, content: '🌱'.repeat(17000) },
      { ...entry, files: [entry] },
      { filename: 'x.zip', content: 'raw ZIP bytes' },
      { filename: 'x.zip', files: [] },
      {
        filename: 'x.zip',
        files: Array.from({ length: 9 }, (_, i) => ({ filename: `${i}.js`, content: 'x' })),
      },
      { filename: 'x.zip', files: [entry, { ...entry, filename: 'A.MD' }] },
      { filename: 'x.zip', files: [{ ...entry, filename: '../x.js' }] },
      { filename: 'x.zip', files: [{ ...entry, filename: 'x.zip' }] },
      { filename: 'x.zip', files: [{ ...entry, filename: 'x.json' }] },
      {
        filename: 'x.zip',
        files: ['a', 'b'].map((name) => ({ filename: `${name}.txt`, content: 'ž'.repeat(17000) })),
      },
    ])
      await expect(renderFile(draft)).rejects.toThrow();
  });
});
