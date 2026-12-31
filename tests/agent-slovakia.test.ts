import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { slovakiaTools } from '../src/agent/slovakia.js';
import { maximumToolResultCharacters } from '../src/limits.js';

const { get, request } = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock(import('node:https'), async (original) => ({
  ...(await original()),
  get,
  request,
}));

const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
// Mock sockets only: exercise both bounded body readers and real XLSX/JSON parsing.
const reply = (body: Uint8Array | string, statusCode = 200) => {
  const json = typeof body === 'string';
  const response = Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode,
    headers: { 'content-type': json ? 'application/json' : xlsx },
    complete: true,
  });
  (json ? request : get).mockImplementationOnce((_url, _options, receive) => {
    queueMicrotask(() => receive(response));
    return Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  });
};
const tools = slovakiaTools(new AbortController().signal);
const fuel = () => tools.get_fuel_prices!.execute!({});
const company = (query: string) => tools.get_company!.execute!({ query });

beforeEach(() => vi.setSystemTime(new Date('2026-12-31T12:00:00Z')));
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('Slovak fuel bulletin', () => {
  const workbook = (from = '', to = '') => {
    const strings = [
      'in EUR',
      '2026-12-28',
      '1000 l',
      'Euro-super 95',
      'Automotive gas oil',
      'LPG motor fuel',
      'Slovenia',
      'Slovakia',
    ];
    const cell = (ref: string, value: number, shared = true) =>
      `<c r="${ref}"${shared ? ' t="s"' : ''}><v>${value}</v></c>`;
    return zipSync({
      'xl/sharedStrings.xml': strToU8(
        `<sst>${strings.map((label) => `<si><t>${label}</t></si>`).join('')}</sst>`.replace(
          from,
          to,
        ),
      ),
      'xl/worksheets/sheet1.xml': strToU8(`<worksheet><sheetData>
        <row>${cell('A1', 0)}${cell('B1', 3)}${cell('C1', 4)}${cell('G1', 5)}</row>
        <row>${cell('A2', 1)}${cell('B2', 2)}${cell('C2', 2)}${cell('G2', 2)}</row>
        <row>${cell('A3', 6)}${cell('B3', 1777, false)}</row>
        <row>${cell('A4', 7)}${cell('B4', 1543, false)}${cell('C4', 1717, false)}${cell('G4', 923, false)}</row>
      </sheetData></worksheet>`),
    });
  };

  it('locates Slovakia by name, converts prices per 1000 litres and labels scope and bulletin date', async () => {
    reply(workbook());
    expect(await fuel()).toMatchObject({
      source: 'European Commission, Weekly Oil Bulletin',
      url: 'https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en',
      bulletinDate: '2026-12-28',
      scope: expect.stringMatching(/national weekly.*Not live or station/),
      eurPerLitre: { petrol95: 1.543, diesel: 1.717, lpg: 0.923 },
    });
    expect(get.mock.calls[0]![0]).toMatch(
      /^https:\/\/energy\.ec\.europa\.eu\/document\/download\//,
    );
  });

  it.each([
    ['Slovakia', 'Other'],
    ['1000 l', 'kg'],
    ['Automotive gas oil', 'Heating oil'],
    ['2026-12-28', '2026-11-30'],
    ['2026-12-28', '2027-01-04'],
    ['Slovakia', 'x'.repeat(65_000)],
  ])('rejects changed or invalid workbook field %s', async (from, to) => {
    reply(workbook(from, to));
    expect(await fuel()).toHaveProperty('error');
  });

  it('rejects redirects and oversized downloads without another lookup', async () => {
    reply(workbook(), 302);
    reply(new Uint8Array(96_001));
    expect(await fuel()).toHaveProperty('error');
    expect(await fuel()).toHaveProperty('error');
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('Slovak commercial register via RPO', () => {
  const validFrom = '2000-01-01';
  const timed = (value: string) => ({ value, validFrom });
  const entry = {
    identifiers: [timed('00151653')],
    fullNames: [
      { ...timed('Old name'), validTo: '2004-01-01' },
      timed('Slovenská sporiteľňa, a.s.'),
    ],
    establishment: '1994-04-01',
    addresses: [{ validFrom, municipality: { value: 'Bratislava' }, street: 'Private street' }],
    sourceRegister: {
      value: { code: '1', value: 'Obchodný register' },
      registrationNumbers: [timed('Sa/601/B')],
    },
    statutoryBodies: [{ name: 'Private person' }],
  };
  const answer = (...results: unknown[]) => reply(JSON.stringify({ results }));

  it('keeps leading zeros and only current corporate facts for the exact IČO', async () => {
    answer(
      entry,
      { ...entry, identifiers: [timed('12345678')] },
      { ...entry, termination: '2008-01-01' },
    );
    const result = await company('00 151 653');
    const url = 'https://rpoapi.minv.sk/rpo/v1/search?identifier=00151653&onlyActive=true';
    expect(request.mock.calls[0]![0].href).toBe(url);
    expect(result.matches).toEqual([
      {
        name: 'Slovenská sporiteľňa, a.s.',
        ico: '00151653',
        registration: 'Sa/601/B',
        established: '1994-04-01',
        municipality: 'Bratislava',
        url,
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/Private|Old name/);
  });

  it('filters old names, sole traders and malformed results, including when no eligible matches remain', async () => {
    answer(
      entry,
      null,
      {
        ...entry,
        fullNames: [timed('Old name')],
        sourceRegister: { ...entry.sourceRegister, registrationNumbers: [timed('Firm/123/B')] },
      },
      {
        ...entry,
        fullNames: [timed('Old name')],
        sourceRegister: {
          ...entry.sourceRegister,
          value: { code: '2', value: 'Živnostenský register' },
        },
      },
    );
    expect(await company('Old name')).toMatchObject({ matches: [], truncated: false });
  });

  it('prefers whole words, folds accents and bounds broad searches', async () => {
    const alternatives = ['SlovenskáABC', 'SlovenskáDEF', 'Nová Slovenská'].map((name) => ({
      ...entry,
      fullNames: [timed(name)],
    }));
    answer(...alternatives, entry);
    const result = await company('slovenska');
    expect(request.mock.calls[0]![0].search).toBe('?fullName=slovenska&onlyActive=true');
    expect(result.matches).toHaveLength(3);
    expect(result.matches[0].name).toBe('Slovenská sporiteľňa, a.s.');
    expect(result.truncated).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(maximumToolResultCharacters);
  });

  it('accounts for JSON escaping when returning long registered names', async () => {
    answer(
      ...[1, 2, 3].map((n) => ({
        ...entry,
        fullNames: [timed(`ABC ${n} ${'"'.repeat(150)}`)],
        addresses: [{ validFrom, municipality: { value: '"'.repeat(80) } }],
      })),
    );
    const result = await company('ABC');
    expect(result.truncated).toBe(true);
    expect(result.matches).toHaveLength(2);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(maximumToolResultCharacters);
  });

  it('distinguishes an unavailable or invalid provider from zero matches', async () => {
    reply('internal details', 503);
    reply('{}');
    answer();
    expect(await company('ESET')).toHaveProperty('error');
    expect(await company('ESET')).toHaveProperty('error');
    expect(await company('ESET')).toMatchObject({ matches: [] });
  });
});

it('sends nothing for malformed input or a cancelled turn', async () => {
  for (const query of ['1234567', 'https://example.com', 'a'.repeat(101)])
    expect(await company(query)).toHaveProperty('error');
  expect(await tools.get_fuel_prices!.execute!({ city: 'Bratislava' })).toHaveProperty('error');
  const cancelled = slovakiaTools(AbortSignal.abort());
  await expect(cancelled.get_company!.execute!({ query: 'ESET' })).rejects.toThrow();
  await expect(cancelled.get_fuel_prices!.execute!({})).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});
