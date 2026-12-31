import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { openMeteoHttp } from '../briefing/geocode.js';
import type { SourceCitation } from '../citations.js';
import { maximumToolResultCharacters } from '../limits.js';
import { createJsonHttp, type JsonHttpResult } from '../net/https.js';
import type { ModelRunRequest } from '../types.js';

// Accept tag data, never Overpass syntax. Keep contact and address fields out of searches.
const tag = z
  .string()
  .max(100)
  .regex(/^[a-zA-Z][\w:-]{0,47}(?:=[\p{L}\p{M}\p{N} _.,'’&+()/;:–%-]{1,64})?$/u)
  .refine(
    (s) =>
      !/(?:^|:)(?:addr|contact|email|phone|fax|mobile|url|website|owner|user|description|note|fixme|source|facebook|instagram|twitter|whatsapp|telegram|saved)(?:[:=]|$)|https?:|www\./i.test(
        s,
      ),
  );
const inputSchema = z
  .strictObject({
    city: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^\p{L}[\p{L}\p{M} '’-]+$/u)
      .refine((city) => !/^(?:home|work|city|domov|doma|práca|praca|mesto)$/iu.test(city)),
    countryCode: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    tags: z.array(tag).min(1).max(5).optional(),
    match: z.enum(['all', 'any']).optional(),
    name: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'’&+()–-]+$/u)
      .refine((s) => !/^(?:home|work|domov|práca|praca)$|www\.|\S+\.\p{L}{2,}$/iu.test(s))
      .optional(),
    radiusM: z.number().int().min(100).max(3000).optional(),
  })
  .refine(({ tags, name }) => tags || name, 'Provide OSM tags or a public place name.');
const sources = [
  { title: '© OpenStreetMap contributors (ODbL)', url: 'https://www.openstreetmap.org/copyright' },
  {
    title: 'Open-Meteo / GeoNames (CC BY 4.0)',
    url: 'https://open-meteo.com/en/docs/geocoding-api',
  },
];

// The briefing geocoder takes the first fuzzy result, which can be an airport or a namesake abroad.
const geocode = openMeteoHttp();
const townSchema = z.object({
  name: z.string().min(1).max(100),
  country_code: z.string(),
  feature_code: z.string(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
const cities = z.object({ results: z.array(townSchema).max(10).optional() });
const regional = 'https://ovp.dresel.systems/api/interpreter';
const worldwide = 'https://overpass-api.de/api/interpreter';
const overpass = createJsonHttp({
  userAgent: 'JolandaPlaces/1.0 (+https://github.com/f1lrotto/jolanda)',
  maximumBytes: 200_000,
  validateUrl(value) {
    if (![regional, worldwide].some((url) => value.startsWith(`${url}?data=`)))
      throw new Error('Invalid Overpass endpoint');
    return new URL(value);
  },
});

const point = { lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) };
const label = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{M}\p{N} .,'’&+()/;:–-]+$/u)
  .refine((text) => !/(?:https?:|www\.)/i.test(text))
  .optional()
  .catch(undefined);
const attributes = {
  id: z.int().positive(),
  tags: z.record(z.string(), z.string()),
};
const response = z.object({
  // Even HTTP 200 can contain a timeout and partial results.
  remark: z.never().optional(),
  elements: z
    .array(
      z.discriminatedUnion('type', [
        z.object({ type: z.literal('area'), ...attributes }),
        z.object({ type: z.literal('node'), ...attributes, ...point }),
        z.object({ type: z.enum(['way', 'relation']), ...attributes, center: z.object(point) }),
      ]),
    )
    .max(101),
});

// Local straight-line approximation, valid for the small radii used here.
const metresPerLatitudeDegree = 111_195;
const metresPerLongitudeDegree = (lat: number) =>
  metresPerLatitudeDegree * Math.cos((lat * Math.PI) / 180);

type Search = z.infer<typeof inputSchema>;
const summarize = (
  { elements }: z.infer<typeof response>,
  city: z.infer<typeof townSchema>,
  { tags: filters = [], match, name }: Search,
  radiusM: number,
) => {
  const boundary = elements.find((e) => e.type === 'area');
  const matches = elements
    .flatMap((element) => {
      const { type, id, tags } = element;
      if (type === 'area') return [];
      const matched = filters.filter((filter) => {
        const [key, value] = filter.split('=');
        return Object.hasOwn(tags, key!) && (!value || tags[key!] === value);
      });
      if (
        (filters.length &&
          (match === 'any' ? !matched.length : matched.length !== filters.length)) ||
        (name && !tags.name?.toLowerCase().includes(name.toLowerCase())) ||
        tags.shop === 'vacant' ||
        (tags.access && !['yes', 'public', 'customers', 'permissive'].includes(tags.access))
      )
        return [];
      const { lat, lon } = type === 'node' ? element : element.center;
      const distance = Math.hypot(
        (lat - city.latitude) * metresPerLatitudeDegree,
        (lon - city.longitude) * metresPerLongitudeDegree(city.latitude),
      );
      if (distance > radiusM) return [];
      const street =
        tags.shop || tags.amenity || tags.tourism || tags.leisure
          ? label.parse(tags['addr:street'])
          : undefined;
      const keys = matched.length
        ? matched.map((filter) => filter.split('=')[0]!)
        : [
            'shop',
            'amenity',
            'tourism',
            'leisure',
            'historic',
            'natural',
            'railway',
            'highway',
            'building',
          ];
      return [
        {
          name: label.parse(tags.name),
          tags: Object.fromEntries(keys.map((key) => [key, label.parse(tags[key])])),
          address:
            street && [street, label.parse(tags['addr:housenumber'])].filter(Boolean).join(' '),
          distanceM: Math.round(distance),
          mappedHours: label.parse(tags.opening_hours),
          cuisine: label.parse(tags.cuisine),
          fee: label.parse(tags.fee),
          wheelchair: label.parse(tags.wheelchair),
          access: tags.access,
          url: `https://www.openstreetmap.org/${type}/${id}`,
        },
      ];
    })
    .sort((a, b) => a.distanceM - b.distanceM);
  const result = {
    city: city.name,
    countryCode: city.country_code,
    boundary: boundary ? label.parse(boundary.tags.name) : undefined,
    scope: boundary
      ? 'OSM boundary and centre radius'
      : 'Centre radius only; may include neighbouring areas',
    radiusM,
    sampled: elements.length - Number(!!boundary),
    eligible: matches.length,
    sources,
    matches,
  };
  while (matches.length && JSON.stringify(result).length > maximumToolResultCharacters)
    matches.pop();
  return result;
};

// Keep the area and radius searches bounded even when the named region is huge.
const queryFor = (
  city: z.infer<typeof townSchema>,
  { tags = [], name, match }: Search,
  radiusM: number,
  area: boolean,
) => {
  const { latitude: lat, longitude: lon } = city;
  const dy = radiusM / metresPerLatitudeDegree;
  const dx = radiusM / metresPerLongitudeDegree(lat);
  const box = [lat - dy, lon - dx, lat + dy, lon + dx].map((n) => n.toFixed(6)).join(',');
  const scope = `${area ? '(area.district)' : ''}(${box})`;
  const byName = name ? `[name~${JSON.stringify(name.replace(/[.+()]/g, '\\$&'))},i]` : '';
  const selectors = tags.map(
    (filter) =>
      `[${filter
        .split('=')
        .map((s) => JSON.stringify(s))
        .join('=')}]`,
  );
  const select = (filter: string) => `nwr${filter}${byName}[access!~"^(private|no)$"]${scope};`;
  const search =
    match === 'any' && selectors.length > 1
      ? `(${selectors.map(select).join('')});`
      : select(selectors.join(''));
  const names = ['name', 'short_name', 'name:sk', 'name:en']
    .map((key) => `area.a[boundary=administrative]["${key}"=${JSON.stringify(city.name)}];`)
    .join('');
  const district = area ? `is_in(${lat},${lon})->.a;(${names})->.district;.district out tags;` : '';
  return `[out:json][timeout:5][maxsize:33554432];${district}${search}out tags center 100;`;
};

// Shared across turns in the single bot process.
let nextLookup = 0;
let backoff = 30_000;
const cache = new Map<string, { expires: number; result: ReturnType<typeof summarize> }>();
const unavailable = (result: Exclude<JsonHttpResult, { outcome: 'ok' }>) => {
  nextLookup = Math.max(Date.now() + backoff, result.retryAt?.getTime() ?? 0);
  backoff = Math.min(300_000, backoff * 2);
  return { error: 'Places temporarily unavailable. Do not retry this turn.' };
};

export const placesTools = (
  signal: AbortSignal,
  citations: SourceCitation[] = [],
): NonNullable<ModelRunRequest['tools']> => ({
  find_places: createTool({
    id: 'find_places',
    description:
      'Search OpenStreetMap before web search for shops, local places and mapped features. Use a public city or district in nominative form (English outside Slovakia) and ISO countryCode (default SK). Never send private addresses or memory. Supply OSM tags as key or key=value, e.g. shops ["shop"], supermarkets ["shop=supermarket"], accessible cafés ["amenity=cafe","wheelchair=yes"]. All tags must match unless match is any. Optional name is a literal part of a public place name. Omit radiusM for the administrative boundary where available; set it for a centre radius instead. Report scope and a sample, never guaranteed totals, availability or live hours.',
    inputSchema,
    execute: async (input) => {
      const { city, countryCode = 'SK' } = input;
      signal.throwIfAborted();
      const key = JSON.stringify(input);
      const now = Date.now();
      const cached = cache.get(key);
      const cite = (result: ReturnType<typeof summarize>) => {
        citations.push(...result.sources);
        for (const { url, name } of result.matches)
          citations.push({ url, title: name ?? 'OpenStreetMap' });
        return result;
      };
      if (cached && cached.expires > now) return cite(cached.result);
      if (now < nextLookup)
        return { error: 'Places rate limited. Try again later, not this turn.' };
      nextLookup = now + 15_000;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
      const url = new URL('https://geocoding-api.open-meteo.com/v1/search');
      url.search = new URLSearchParams({
        name: city,
        countryCode,
        count: '10',
        language: countryCode === 'SK' ? 'sk' : 'en',
        format: 'json',
      }).toString();
      const geocoded = await geocode({ url: url.href, signal: deadline });
      signal.throwIfAborted();
      if (geocoded.outcome !== 'ok') return unavailable(geocoded);
      const towns = cities.safeParse(geocoded.json);
      const candidates = towns.data?.results?.filter(
        (town) =>
          town.country_code === countryCode &&
          town.feature_code.startsWith('PPL') &&
          town.name.localeCompare(city, 'en', { sensitivity: 'base' }) === 0,
      );
      const [town, other] = candidates ?? [];
      if (!town || other)
        return { error: 'Town unavailable or ambiguous. Ask for an unambiguous town and country.' };

      if (Math.abs(town.latitude) > 85 || Math.abs(town.longitude) > 179.9)
        return { error: 'Outside supported map bounds.' };
      const endpoint = ['SK', 'AT', 'PL', 'HU', 'CZ', 'UA'].includes(countryCode)
        ? regional
        : worldwide;
      for (const area of input.radiusM ? [false] : [true, false]) {
        const radiusM = area ? 10_000 : (input.radiusM ?? 3000);
        const query = queryFor(town, input, radiusM, area);
        const data = await overpass({
          url: `${endpoint}?data=${encodeURIComponent(query)}`,
          signal: deadline,
        });
        signal.throwIfAborted();
        if (data.outcome !== 'ok') return unavailable(data);
        const parsed = response.safeParse(data.json);
        if (!parsed.success) return unavailable({ outcome: 'malformed' });
        const boundaries = parsed.data.elements.filter((e) => e.type === 'area');
        if (parsed.data.elements.length - boundaries.length > 100 || (!area && boundaries.length))
          return unavailable({ outcome: 'malformed' });
        if (area && boundaries.length !== 1) continue;
        backoff = 30_000;
        const result = summarize(parsed.data, town, input, radiusM);
        if (cache.size >= 32) cache.delete(cache.keys().next().value!);
        cache.set(key, { expires: now + 15 * 60_000, result });
        return cite(result);
      }
      return { error: 'No usable area.' };
    },
  }),
});
