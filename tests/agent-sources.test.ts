import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateWeather, getWeather, searchNews } from '../src/agent/sources.js';
import { getTraffic } from '../src/agent/traffic.js';
import { weatherFields } from '../src/briefing/weather.js';
import type { JsonHttp } from '../src/net/https.js';
import type { NewsHttp } from '../src/news/http.js';
import { aktualityListingUrl } from '../src/news/sources/aktuality.js';
import { denniknListingUrl } from '../src/news/sources/dennikn.js';

// Only replace the transport. The real geocoder, weather parser and publisher adapters run.
const { json, news } = vi.hoisted(() => ({ json: vi.fn<JsonHttp>(), news: vi.fn<NewsHttp>() }));
vi.mock(import('../src/net/https.js'), async (original) => ({
  ...(await original()),
  createJsonHttp: () => json,
}));
vi.mock(import('../src/news/http.js'), async (original) => ({
  ...(await original()),
  createNewsHttp: () => news,
}));

const signal = new AbortController().signal;
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('live Slovak traffic', () => {
  const found = (type = 'Geography') =>
    json
      .mockResolvedValueOnce({
        outcome: 'ok',
        json: {
          results: [
            {
              type,
              address: { freeformAddress: 'Senec', countryCode: 'SK' },
              position: { lat: 48.22, lon: 17.4 },
            },
          ],
        },
      })
      .mockResolvedValueOnce({ outcome: 'unavailable' });

  it('filters current reports by exact road number and keeps the largest delays within the tool budget', async () => {
    found();
    const report = (road: string, delay: number) => ({
      properties: {
        events: [{ description: 'Kolóna' }],
        from: 'Senec',
        to: 'Trnava',
        roadNumbers: [road],
        delay,
      },
    });
    json.mockResolvedValueOnce({
      outcome: 'ok',
      json: {
        incidents: [
          report('D11', 900),
          ...Array.from({ length: 35 }, (_, i) => report('D1', i * 10)),
        ],
      },
    });
    const result = await getTraffic({ location: 'Senec', road: 'd 1' }, 'secret', signal);
    expect(result).toMatchObject({ source: '©TomTom', nearbyReportCount: 35 });
    expect('nearby' in result && result.nearby?.[0]).toMatchObject({
      section: 'D1 → Senec → Trnava',
      delaySeconds: 340,
    });
    expect(JSON.stringify(result)).not.toMatch(/D11|secret|nearestSegment/);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(2000);
    const url = new URL(json.mock.calls[2]![0].url);
    expect(url.searchParams.get('bbox')!.split(',').map(Number)).toEqual([
      expect.closeTo(17.28),
      expect.closeTo(48.14),
      expect.closeTo(17.52),
      expect.closeTo(48.3),
    ]);
    expect(url.searchParams.get('timeValidityFilter')).toBe('present');
  });

  it('distinguishes missing incident data from zero reports and preserves a valid point sample', async () => {
    found('Street');
    const flowSegmentData = {
      currentSpeed: 23,
      freeFlowSpeed: 88,
      confidence: 0.9,
      roadClosure: false,
    };
    json
      .mockResolvedValueOnce({ outcome: 'rate-limited' })
      .mockResolvedValueOnce({ outcome: 'ok', json: { flowSegmentData } });
    expect(await getTraffic({ location: 'D1 Senec' }, 'secret', signal)).toMatchObject({
      nearestSegmentKmh: flowSegmentData,
      nearbyReportCount: null,
    });
    found();
    json.mockResolvedValueOnce({ outcome: 'ok', json: { incidents: [] } });
    expect(await getTraffic({ location: 'Senec' }, 'secret', signal)).toMatchObject({
      nearbyReportCount: 0,
    });
    found();
    json.mockResolvedValueOnce({ outcome: 'ok', json: { incidents: [{}] } });
    expect(await getTraffic({ location: 'Senec' }, 'secret', signal)).toMatchObject({
      error: expect.stringContaining('unavailable'),
    });
  });

  it('asks for a town rather than picking an arbitrary point on a motorway', async () => {
    expect(await getTraffic({ location: 'D1' }, 'secret', signal)).toHaveProperty('error');
    expect(json).not.toHaveBeenCalled();
  });
});

describe('city-local forecasts and weather watches', () => {
  const now = new Date('2026-12-31T23:30:00Z');
  const place = {
    name: 'Košice',
    country_code: 'SK',
    timezone: 'Europe/Bratislava',
    latitude: 48.72,
    longitude: 21.26,
  };
  const forecast = (overrides = {}) => {
    json.mockResolvedValueOnce({ outcome: 'ok', json: { results: [place] } });
    json.mockResolvedValueOnce({
      outcome: 'ok',
      json: {
        daily: {
          ...Object.fromEntries(weatherFields.map((field) => [field, [1, 2]])),
          time: ['2026-12-31', '2027-01-01'],
          sunrise: [null, null],
          sunset: [null, null],
          temperature_2m_min: [1, -2],
          temperature_2m_max: [5, 3],
          precipitation_probability_max: [0, 95],
          precipitation_sum: [0, 4],
          weather_code: [0, 73],
          rain_sum: [0, 0],
          showers_sum: [0, 0],
          snowfall_sum: [0, 3],
          ...overrides,
        },
      },
    });
  };

  it('requests only the target pair of days and reports the resolved city and units', async () => {
    forecast();
    const result = await getWeather('Kosice', '2027-01-01', signal);
    expect(result).toMatchObject({
      city: 'Košice',
      country: 'SK',
      date: '2027-01-01',
      timeZone: place.timezone,
      precipitationMm: 4,
      rainMm: 0,
      snowfallCm: 3,
      minC: -2,
      maxC: 3,
    });
    expect(JSON.stringify(result).length).toBeLessThan(2000);
    const url = new URL(json.mock.calls[1]![0].url);
    expect(url.origin).toBe('https://api.open-meteo.com');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      start_date: '2026-12-31',
      end_date: '2027-01-01',
      timezone: place.timezone,
    });
  });

  it.each([
    ['rain', undefined, false, '0 mm'],
    ['snow', undefined, true, '3 cm'],
    ['above', 3, false, 'max 3 °C'],
    ['above', 2, true, '> 2 °C'],
    ['below', -2, false, 'min -2 °C'],
    ['below', 0, true, '< 0 °C'],
  ] as const)(
    'compares %s (%s) using local-day evidence',
    async (condition, threshold, matched, evidence) => {
      forecast();
      const result = await evaluateWeather('Kosice', condition, threshold, now, signal);
      expect(result.matched).toBe(matched);
      expect(result.content).toContain('2027-01-01');
      expect(result.content).toContain(evidence);
    },
  );

  it('counts showers and rain but not probability as liquid precipitation', async () => {
    forecast({ rain_sum: [0, 0.1], showers_sum: [0, 0.2], snowfall_sum: [0, 0] });
    expect(await evaluateWeather('Kosice', 'rain', undefined, now, signal)).toEqual({
      matched: true,
      content: expect.stringContaining('0.3 mm'),
    });
  });

  it('rejects invalid inputs before network access and does not turn missing data into a dry day', async () => {
    await expect(getWeather('Kosice', '2027-02-29', signal)).rejects.toThrow('date');
    await expect(getWeather(' ', '2027-01-01', signal)).rejects.toThrow('City');
    await expect(getWeather('Kosice', '2027-01-01', AbortSignal.abort())).rejects.toThrow();
    await expect(evaluateWeather('Kosice', 'below', undefined, now, signal)).rejects.toThrow(
      'threshold',
    );
    expect(json).not.toHaveBeenCalled();
    forecast({ snowfall_sum: [0, null] });
    await expect(evaluateWeather('Kosice', 'snow', undefined, now, signal)).rejects.toThrow(
      'Incomplete',
    );
    json.mockResolvedValueOnce({ outcome: 'ok', json: { results: [place] } });
    json.mockResolvedValueOnce({ outcome: 'rate-limited' });
    await expect(getWeather('Kosice', '2027-01-01', signal)).rejects.toThrow('unavailable');
  });
});

describe('bounded public news search', () => {
  const fixture = (name: string) =>
    readFileSync(new URL(`./news/fixtures/publishers/${name}.html`, import.meta.url), 'utf8');
  const load = (date: string) => {
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(date));
    news.mockImplementation(async ({ url }) => ({
      outcome: 'ok',
      url,
      validators: {},
      html: fixture(
        url === denniknListingUrl
          ? 'dennikn-initial-state'
          : url === aktualityListingUrl
            ? 'aktuality-listing'
            : 'aktuality-edition',
      ),
    }));
  };

  it('keeps the query local and finds accent-insensitive stories despite a stale daily edition', async () => {
    load('2026-09-14T10:00:00Z');
    const result = await searchNews('SVEDSKI demokrati', signal);
    expect(result.sources).toEqual({ dennikn: 'stories', aktuality: 'stale' });
    expect(result.matches[0]).toMatchObject({
      source: 'dennikn',
      url: 'https://dennikn.sk/minuta/5559444/',
    });
    expect(news.mock.calls).toHaveLength(3);
    expect(JSON.stringify(news.mock.calls)).not.toContain('SVEDSKI');
    const broad = await searchNews('a', signal);
    expect(broad.matches).toHaveLength(5);
    expect(JSON.stringify(broad).length).toBeLessThan(2000);
  });

  it('includes recent daily sections, excludes future and old stories, and reports partial failure', async () => {
    load('2026-09-12T12:00:00Z');
    expect((await searchNews('svedski demokrati', signal)).matches).toEqual([]);
    const recent = await searchNews('sutaja f1', signal);
    expect(recent.matches.filter((item) => item.source === 'aktuality')).toHaveLength(2);
    vi.setSystemTime(new Date('2026-09-17T10:00:00Z'));
    expect((await searchNews('a', signal)).matches).toEqual([]);
    vi.setSystemTime(new Date('2026-09-12T12:00:00Z'));
    news.mockResolvedValueOnce({ outcome: 'timeout' });
    const partial = await searchNews('sutaja', signal);
    expect(partial.sources).toEqual({ dennikn: 'timeout', aktuality: 'edition' });
    expect(partial.matches[0]?.title).toContain('Šutaja');
  });

  it('refuses unbounded, empty or cancelled searches before collection', async () => {
    await expect(searchNews(' ', signal)).rejects.toThrow('query');
    await expect(searchNews('x'.repeat(161), signal)).rejects.toThrow('query');
    await expect(searchNews('abc', AbortSignal.abort())).rejects.toThrow();
    expect(news).not.toHaveBeenCalled();
  });
});
