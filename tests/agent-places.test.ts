import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { placesTools as createPlacesTools } from '../src/agent/places.js';
import { maximumToolResultCharacters } from '../src/limits.js';
import type { JsonHttp } from '../src/net/https.js';

const json = vi.hoisted(() => vi.fn<JsonHttp>());
vi.mock(import('../src/net/https.js'), async (original) => ({
  ...(await original()),
  createJsonHttp:
    ({ validateUrl }) =>
    (call) => {
      validateUrl(call.url);
      return json(call);
    },
}));

const town = {
  name: 'Košice',
  country_code: 'SK',
  feature_code: 'PPLA',
  latitude: 48.71,
  longitude: 21.26,
};
const input = { city: 'Kosice', tags: ['amenity=pharmacy'], radiusM: 1000 };
const pharmacy = {
  type: 'node',
  id: 123,
  lat: 48.712,
  lon: 21.26,
  tags: { amenity: 'pharmacy', name: 'Lekáreň' },
};
const ok = (value: unknown) => json.mockResolvedValueOnce({ outcome: 'ok', json: value });
let placesTools: typeof createPlacesTools;
const find = (args: unknown = input, signal = new AbortController().signal) =>
  placesTools(signal).find_places!.execute!(args);

beforeEach(async () => {
  // Reset the process-wide cache and rate gate, not just the tool registration.
  vi.resetModules();
  ({ placesTools } = await import('../src/agent/places.js'));
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  json.mockReset();
  vi.useRealTimers();
});

describe('find_places', () => {
  it('uses a public town, fixed bounded queries and only verified OSM element links', async () => {
    expect(placesTools(new AbortController().signal).find_places?.id).toBe('find_places');
    ok({ results: [{ ...town, feature_code: 'AIRP' }, town] });
    ok({
      elements: [
        pharmacy,
        {
          type: 'way',
          id: 456,
          center: { lat: 48.711, lon: 21.26 },
          tags: {
            amenity: 'pharmacy',
            name: 'Benu',
            'addr:street': 'Hlavná',
            'addr:housenumber': '1',
            opening_hours: 'Mo-Fr 09:00-17:00',
            website: 'https://untrusted.example/',
            email: 'private@example.org',
          },
        },
        { ...pharmacy, id: 1, lat: 48.8 },
        { ...pharmacy, id: 2, tags: { ...pharmacy.tags, access: 'private' } },
        { ...pharmacy, id: 3, tags: { amenity: 'restaurant' } },
      ],
    });
    const result = await find();
    expect(result).toMatchObject({
      city: 'Košice',
      countryCode: 'SK',
      radiusM: 1000,
      sources: [
        {
          title: '© OpenStreetMap contributors (ODbL)',
          url: 'https://www.openstreetmap.org/copyright',
        },
        {
          title: 'Open-Meteo / GeoNames (CC BY 4.0)',
          url: 'https://open-meteo.com/en/docs/geocoding-api',
        },
      ],
      matches: [
        {
          name: 'Benu',
          tags: { amenity: 'pharmacy' },
          address: 'Hlavná 1',
          mappedHours: 'Mo-Fr 09:00-17:00',
          distanceM: 111,
          url: 'https://www.openstreetmap.org/way/456',
        },
        { name: 'Lekáreň', distanceM: 222, url: 'https://www.openstreetmap.org/node/123' },
      ],
    });
    expect(JSON.stringify(result)).not.toMatch(/untrusted|private|example/);
    const [geo, osm] = json.mock.calls.map(([call]) => new URL(call.url));
    expect(geo!.origin + geo!.pathname).toBe('https://geocoding-api.open-meteo.com/v1/search');
    expect(Object.fromEntries(geo!.searchParams)).toMatchObject({
      name: 'Kosice',
      countryCode: 'SK',
    });
    expect(osm!.origin + osm!.pathname).toBe('https://ovp.dresel.systems/api/interpreter');
    expect(osm!.searchParams.get('data')).toContain('nwr["amenity"="pharmacy"]');
    expect(osm!.searchParams.get('data')).not.toContain('area.district');
  });

  it('uses the matched district for general shops and filters out vacant or private premises', async () => {
    ok({ results: [{ ...town, name: 'Lamač' }] });
    ok({
      elements: [
        { type: 'area', id: 1, tags: { name: 'Bratislava-Lamač', short_name: 'Lamač' } },
        { ...pharmacy, tags: { shop: 'bakery', name: 'Pekáreň' } },
        { ...pharmacy, tags: { shop: 'vacant' } },
        { ...pharmacy, tags: { shop: 'clothes', access: 'private' } },
        pharmacy,
      ],
    });
    expect(await find({ city: 'Lamac', tags: ['shop'] })).toMatchObject({
      boundary: 'Bratislava-Lamač',
      sampled: 4,
      eligible: 1,
      matches: [{ name: 'Pekáreň', tags: { shop: 'bakery' } }],
    });
    const query = new URL(json.mock.calls[1]![0].url).searchParams.get('data');
    expect(query).toContain('["short_name"="Lamač"]');
    expect(query).toContain('nwr["shop"]');
    expect(query).toContain('(area.district)');
  });

  it('falls back to a labelled radius without a boundary and combines public tags and literal names', async () => {
    ok({ results: [{ ...town, name: 'Paris', country_code: 'FR' }] });
    ok({ elements: [] });
    const museum = { ...pharmacy, tags: { tourism: 'museum', name: 'A+B', wheelchair: 'yes' } };
    ok({
      elements: [museum, { ...pharmacy, tags: { tourism: 'museum', name: 'AAAB' } }, pharmacy],
    });
    expect(
      await find({
        city: 'Paris',
        countryCode: 'FR',
        tags: ['tourism=museum', 'amenity=pharmacy'],
        match: 'any',
        name: 'a+b',
      }),
    ).toMatchObject({
      scope: expect.stringContaining('neighbouring'),
      radiusM: 3000,
      matches: [{ name: 'A+B' }],
    });
    const url = new URL(json.mock.calls[2]![0].url);
    expect(url.origin).toBe('https://overpass-api.de');
    expect(url.searchParams.get('data')).toContain('[name~"a\\\\+b",i]');
    expect(url.searchParams.get('data')).toContain('nwr["amenity"="pharmacy"]');
    vi.setSystemTime(Date.now() + 15_000);
    ok({ results: [town] });
    ok({ elements: [museum, { ...pharmacy, tags: { tourism: 'museum' } }] });
    expect(await find({ ...input, tags: ['tourism=museum', 'wheelchair=yes'] })).toMatchObject({
      matches: [{ name: 'A+B', tags: { tourism: 'museum', wheelchair: 'yes' } }],
    });
  });

  it('keeps unnamed parking, rejects unsafe labels and bounds long results', async () => {
    ok({ results: [town] });
    const long = 'a'.repeat(80);
    ok({
      elements: Array.from({ length: 30 }, (_, i) => ({
        type: 'relation',
        id: i + 1,
        center: { lat: 48.71, lon: 21.26 },
        tags: i
          ? { amenity: 'parking', name: long, 'addr:street': long, opening_hours: long, fee: long }
          : { amenity: 'parking', name: 'https://unsafe.example', fee: 'yes', access: 'customers' },
      })),
    });
    const result = await find({ ...input, tags: ['amenity=parking'], radiusM: 500 });
    expect(result).toMatchObject({
      radiusM: 500,
      matches: expect.arrayContaining([
        expect.objectContaining({
          url: 'https://www.openstreetmap.org/relation/1',
          fee: 'yes',
          access: 'customers',
        }),
      ]),
    });
    expect(JSON.stringify(result)).not.toContain('unsafe');
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(maximumToolResultCharacters);
  });

  it('rejects private fields, arbitrary queries, invalid countries and radii before network access', async () => {
    for (const change of [
      { city: 'saved:home' },
      { city: 'work' },
      { city: 'Hlavná 123' },
      { city: '48.71,21.26' },
      { city: 'X'.repeat(65) },
      { tags: ['amenity=fuel];out;'] },
      { tags: ['contact:phone'] },
      { tags: ['addr:street'] },
      { tags: ['operator:email'] },
      { tags: ['saved:home'] },
      { tags: [] },
      { tags: undefined },
      { name: '.*' },
      { query: 'node;out;' },
      { countryCode: 'USA' },
      { radiusM: 3001 },
      { radiusM: 0 },
      { radiusM: 123.4 },
    ])
      expect(await find({ ...input, ...change })).toMatchObject({ error: true });
    expect(json).not.toHaveBeenCalled();
  });

  it('does not guess a town or pass malformed geocoder coordinates to Overpass', async () => {
    for (const results of [
      [],
      [town, town],
      [{ ...town, name: 'Košice II' }],
      [{ ...town, country_code: 'CZ' }],
      [{ ...town, latitude: '48);out;' }],
      [{ ...town, longitude: 400 }],
    ]) {
      ok({ results });
      expect(await find()).toHaveProperty('error');
      vi.setSystemTime(Date.now() + 15_000);
    }
    expect(
      json.mock.calls.every(([call]) =>
        call.url.startsWith('https://geocoding-api.open-meteo.com/'),
      ),
    ).toBe(true);
  });

  it('distinguishes truncated, malformed and unavailable data from valid empty results', async () => {
    for (const value of [
      { remark: 'timeout', elements: [pharmacy] },
      { elements: [{ ...pharmacy, id: -1 }] },
      { elements: [{ ...pharmacy, lat: 101 }] },
      { elements: Array(101).fill(pharmacy) },
    ]) {
      ok({ results: [town] });
      ok(value);
      expect(await find()).toMatchObject({ error: expect.stringContaining('unavailable') });
      vi.setSystemTime(Date.now() + 300_000);
    }
    ok({ results: [town] });
    ok({ elements: [] });
    expect(await find({ ...input, tags: ['amenity=fuel'], radiusM: 3000 })).toMatchObject({
      radiusM: 3000,
      matches: [],
    });
  });

  it('shares the rate gate and short-lived cache across registrations, including simultaneous calls', async () => {
    ok({ results: [town] });
    ok({ elements: [pharmacy] });
    const [first, parallel] = await Promise.all([find(), find()]);
    expect(first).toHaveProperty('matches');
    expect(parallel).toHaveProperty('error');
    expect(await find()).toEqual(first);
    expect(await find({ ...input, tags: ['amenity=restaurant'] })).toHaveProperty('error');
    expect(json).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 15 * 60_000);
    ok({ results: [town] });
    ok({ elements: [] });
    expect(await find()).toMatchObject({ matches: [] });
    expect(json).toHaveBeenCalledTimes(4);
  });

  it('honours Retry-After, backs off on failure and stops when cancelled', async () => {
    ok({ results: [town] });
    json.mockResolvedValueOnce({ outcome: 'rate-limited', retryAt: new Date(Date.now() + 90_000) });
    expect(await find()).toHaveProperty('error');
    vi.setSystemTime(Date.now() + 89_000);
    expect(await find()).toHaveProperty('error');
    expect(json).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 1000);
    json.mockResolvedValueOnce({ outcome: 'timeout' });
    expect(await find()).toHaveProperty('error');
    vi.setSystemTime(Date.now() + 59_000);
    expect(await find()).toHaveProperty('error');
    expect(json).toHaveBeenCalledTimes(3);
    vi.setSystemTime(Date.now() + 1000);
    await expect(find(input, AbortSignal.abort())).rejects.toThrow();
    const controller = new AbortController();
    json.mockImplementationOnce(async ({ signal }) => {
      controller.abort();
      expect(signal.aborted).toBe(true);
      return { outcome: 'ok', json: { results: [town] } };
    });
    await expect(find(input, controller.signal)).rejects.toThrow();
    expect(json).toHaveBeenCalledTimes(4);
  });
});
