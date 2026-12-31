import type { IncomingMessage } from 'node:http';
import { get } from 'node:https';
import { createTool } from '@mastra/core/tools';
import { load } from 'cheerio';
import { unzipSync } from 'fflate';
import { z } from 'zod';
import type { SourceCitation } from '../citations.js';
import { maximumToolResultCharacters } from '../limits.js';
import { createGuardedLookup, createJsonHttp, readBoundedBody } from '../net/https.js';
import { localDate } from '../scheduling/slots.js';
import type { ModelRunRequest } from '../types.js';

const userAgent = 'JolandaSlovakia/1.0';
const license = 'CC BY 4.0 https://creativecommons.org/licenses/by/4.0/';
const bulletin = 'https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en';
// The Commission updates the tax-inclusive workbook in place. Its filename is not its date.
const workbook =
  'https://energy.ec.europa.eu/document/download/264c2d0f-f161-4ea3-a777-78faae59bea0_en';
const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const downloadPrices = async (signal: AbortSignal) => {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      workbook,
      {
        agent: false,
        lookup: createGuardedLookup(),
        signal,
        headers: { 'User-Agent': userAgent, Accept: xlsx, 'Accept-Encoding': 'identity' },
      },
      resolve,
    ).on('error', reject);
  });
  try {
    if (response.statusCode !== 200) return null;
    return await readBoundedBody(response, signal, 96_000, [xlsx]);
  } finally {
    response.destroy();
  }
};

const fuelPrices = async (signal: AbortSignal) => {
  signal.throwIfAborted();
  const unavailable = { error: 'Could not verify a recent Slovak weekly fuel bulletin.' };
  try {
    const body = await downloadPrices(AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    if (!body) return unavailable;
    const strings = 'xl/sharedStrings.xml';
    const sheet = 'xl/worksheets/sheet1.xml';
    const wanted = new Set([strings, sheet]);
    const files = unzipSync(body, {
      filter: ({ name, originalSize }) => originalSize <= 64_000 && wanted.delete(name),
    });
    if (wanted.size) return unavailable;
    const labels = load(Buffer.from(files[strings]!), { xml: true });
    const shared = labels('si')
      .toArray()
      .map((el) => labels(el).text().trim());
    const $ = load(Buffer.from(files[sheet]!), { xml: true });
    const cells = new Map<string, string | number>();
    for (const cell of $('sheetData > row > c')) {
      const ref = $(cell).attr('r');
      const type = $(cell).attr('t');
      const raw = $(cell).children('v').text();
      if (!ref || cells.has(ref)) return unavailable;
      if (type === 's' && /^\d+$/.test(raw)) cells.set(ref, shared[Number(raw)] ?? '');
      else if (!type && /^\d+(\.\d+)?$/.test(raw)) cells.set(ref, Number(raw));
    }
    const bulletinDate = z.iso.date().parse(cells.get('A2'));
    const age = Date.now() - Date.parse(bulletinDate);
    if (age < 0 || age > 14 * 86_400_000 || cells.get('A1') !== 'in EUR') return unavailable;
    const rows = [...cells].filter(([ref, value]) => /^A\d+$/.test(ref) && value === 'Slovakia');
    if (rows.length !== 1) return unavailable;
    const row = rows[0]![0].slice(1);
    const perLitre = (column: string, product: string) => {
      if (
        !String(cells.get(`${column}1`)).includes(product) ||
        cells.get(`${column}2`) !== '1000 l'
      )
        throw new Error('Unexpected fuel or unit');
      return (
        z
          .number()
          .min(100)
          .max(10_000)
          .parse(cells.get(`${column}${row}`)) / 1000
      );
    };
    return {
      source: 'European Commission, Weekly Oil Bulletin',
      url: bulletin,
      license,
      bulletinDate,
      scope:
        'Slovakia national weekly averages with taxes; reporting lags. Not live or station prices.',
      eurPerLitre: {
        petrol95: perLitre('B', 'Euro-super 95'),
        diesel: perLitre('C', 'Automotive gas oil'),
        lpg: perLitre('G', 'LPG motor fuel'),
      },
    };
  } catch {
    signal.throwIfAborted();
    return unavailable;
  }
};

const search = 'https://rpoapi.minv.sk/rpo/v1/search';
const rpo = createJsonHttp({
  userAgent,
  maximumBytes: 1_000_000,
  timeoutMs: 8000,
  validateUrl(value) {
    if (!value.startsWith(`${search}?`)) throw new Error('Invalid RPO URL');
    return new URL(value);
  },
});
const validity = z.object({ validFrom: z.iso.date(), validTo: z.iso.date().optional() });
const text = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^<>@`\p{C}]+$/u);
const values = z.array(validity.extend({ value: text })).max(100);
const company = z.object({
  identifiers: values,
  fullNames: values,
  establishment: z.iso.date(),
  termination: z.never().optional(),
  addresses: z
    .array(validity.extend({ municipality: z.object({ value: text.max(80) }).optional() }))
    .max(100)
    .optional(),
  sourceRegister: z.object({
    value: z.object({ code: z.literal('1'), value: z.literal('Obchodný register') }),
    registrationNumbers: values,
  }),
});
const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();
const ico = /^\d{8}$/;
const companies = async (query: string, signal: AbortSignal) => {
  signal.throwIfAborted();
  const digits = query.replaceAll(' ', '');
  const byId = ico.test(digits);
  const term = fold(query);
  if (!byId && (!/\p{L}/u.test(term) || term.length < 3))
    return { error: 'Provide a company name (at least 3 characters) or 8-digit IČO.' };
  const params = new URLSearchParams({
    [byId ? 'identifier' : 'fullName']: byId ? digits : query,
    onlyActive: 'true',
  });
  const result = await rpo({ url: `${search}?${params}`, signal });
  signal.throwIfAborted();
  const parsed = z
    .object({ results: z.array(z.unknown()).max(500) })
    .safeParse(result.outcome === 'ok' && result.json);
  if (!parsed.success)
    return { error: 'RPO unavailable. Try a more specific company name or IČO later.' };

  // RPO matches historical names and identifiers even with onlyActive=true.
  const today = localDate(new Date(), 'Europe/Bratislava');
  const current = (v: z.infer<typeof validity>) =>
    v.validFrom <= today && (!v.validTo || v.validTo >= today);
  const matches = parsed.data.results.flatMap((item) => {
    const record = company.safeParse(item).data;
    if (!record || record.establishment > today) return [];
    const id = record.identifiers.find(current)?.value;
    const name = record.fullNames.find(current)?.value;
    const registration = record.sourceRegister.registrationNumbers.find(current)?.value;
    // Only corporate and cooperative sections; never sole traders or personal profiles.
    if (
      !id ||
      !ico.test(id) ||
      !name ||
      !registration ||
      !/^(Sro|Sa|Sr|Jsa|Dr)\/\d{1,9}\/[A-Z]{1,2}$/i.test(registration)
    )
      return [];
    if (byId ? id !== digits : !fold(name).includes(term)) return [];
    return [
      {
        name,
        ico: id,
        registration,
        established: record.establishment,
        municipality: record.addresses?.find(current)?.municipality?.value,
        url: `${search}?identifier=${id}&onlyActive=true`,
      },
    ];
  });
  const rank = (name: string) => {
    const normalized = fold(name);
    return `${normalized} `.startsWith(`${term} `) ? -1 : normalized.indexOf(term);
  };
  matches.sort((a, b) => rank(a.name) - rank(b.name) || a.name.length - b.name.length);
  const summary = {
    source: 'MV SR, RPO – Obchodný register',
    url: 'https://rpo.minv.sk/new',
    license,
    scope: 'Active companies only. Updated nightly; not a certified extract.',
    matches: matches.slice(0, 3),
    truncated: matches.length > 3 || parsed.data.results.length === 500,
  };
  while (summary.matches.length && JSON.stringify(summary).length > maximumToolResultCharacters) {
    summary.matches.pop();
    summary.truncated = true;
  }
  return summary;
};

export const slovakiaTools = (
  signal: AbortSignal,
  sources: SourceCitation[] = [],
): NonNullable<ModelRunRequest['tools']> => ({
  get_fuel_prices: createTool({
    id: 'get_fuel_prices',
    description:
      'Get Slovak weekly national averages for petrol 95, diesel and LPG. Cite the EC bulletin date and source. These are not live, local or cheapest station prices.',
    inputSchema: z.strictObject({}),
    execute: async () => {
      const result = await fuelPrices(signal);
      if ('source' in result)
        sources.push({
          url: result.url,
          title: `${result.source} · ${result.bulletinDate} · CC BY 4.0`,
        });
      return result;
    },
  }),
  get_company: createTool({
    id: 'get_company',
    description:
      'Find active Slovak companies by public company name or 8-digit IČO. Never send personal details. Cite MV SR RPO; ask for IČO if ambiguous.',
    inputSchema: z.strictObject({
      query: z
        .string()
        .trim()
        .min(3)
        .max(100)
        .regex(/^[\p{L}\p{M}\d .,&+'’()-]+$/u),
    }),
    execute: async ({ query }) => {
      const result = await companies(query, signal);
      if ('source' in result)
        sources.push({ url: result.url, title: `${result.source} · CC BY 4.0` });
      return result;
    },
  }),
});
