import { z } from 'zod';
import { createGeocoder, openMeteoHttp } from '../briefing/geocode.js';
import { parseWeather, weatherFields } from '../briefing/weather.js';
import { wmo } from '../briefing/wmo.js';
import { text } from '../news/render.js';
import { createAktualitySource } from '../news/sources/aktuality.js';
import { createDenniknSource } from '../news/sources/dennikn.js';
import { boundedText } from '../news/sources/parse.js';
import { localDate } from '../scheduling/slots.js';

const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
const http = openMeteoHttp();
const geocode = createGeocoder(http);
const amount = z.tuple([z.number().nullable(), z.number().nonnegative()]);
const precipitation = z.object({
  daily: z.object({ rain_sum: amount, showers_sum: amount, snowfall_sum: amount }),
});

const forecast = async (name: string, day: string | Date, signal: AbortSignal) => {
  signal.throwIfAborted();
  if (typeof day === 'string' && !z.iso.date().safeParse(day).success)
    throw new Error('Invalid forecast date');
  const city = await geocode(name, signal);
  signal.throwIfAborted();
  if (!city) throw new Error('City unavailable');
  const date = typeof day === 'string' ? day : localDate(day, city.timeZone);
  // The briefing parser needs the preceding day. Request just that pair, even for a
  // later forecast, and split precipitation so snow water never counts as rain.
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({
    latitude: String(city.lat),
    longitude: String(city.lon),
    timezone: city.timeZone,
    daily: [...weatherFields, 'rain_sum', 'showers_sum', 'snowfall_sum'].join(','),
    start_date: new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10),
    end_date: date,
    models: 'best_match',
  }).toString();
  const response = await http({ url: url.href, signal });
  signal.throwIfAborted();
  if (response.outcome !== 'ok') throw new Error('Forecast unavailable');
  const weather = parseWeather(response.json, date);
  const amounts = precipitation.safeParse(response.json);
  if (!weather || !amounts.success) throw new Error('Incomplete forecast');
  const { rain_sum, showers_sum, snowfall_sum } = amounts.data.daily;
  return {
    source: 'Open-Meteo',
    city: city.name,
    country: city.countryCode,
    timeZone: city.timeZone,
    date,
    conditions: wmo(weather.code, 'en'),
    minC: weather.min,
    maxC: weather.max,
    precipitationMm: weather.rain,
    precipitationProbabilityPercent: weather.probability,
    rainMm: Number((rain_sum[1] + showers_sum[1]).toFixed(2)),
    snowfallCm: snowfall_sum[1],
    windMaxKmh: weather.wind,
    gustMaxKmh: weather.gusts,
    uvMax: weather.uv,
  };
};

export const getWeather = (city: string, date: string, signal: AbortSignal) =>
  forecast(city, date, deadline(signal));

export const evaluateWeather = async (
  city: string,
  condition: 'rain' | 'snow' | 'above' | 'below',
  temperature: number | undefined,
  now: Date,
  signal: AbortSignal,
): Promise<{ matched: boolean; content: string }> => {
  if ((condition === 'above' || condition === 'below') && !Number.isFinite(temperature))
    throw new Error('Missing temperature threshold');
  const f = await forecast(city, now, deadline(signal));
  const label = `${text(f.city, 100)}, ${f.country} · ${f.date} · Open-Meteo`;
  if (condition === 'rain' || condition === 'snow') {
    const rain = condition === 'rain';
    const value = rain ? f.rainMm : f.snowfallCm;
    return {
      matched: value > 0,
      content: `${label} · ${rain ? '🌧️' : '🌨️'} ${value} ${rain ? 'mm' : 'cm'} · ☔ ${f.precipitationProbabilityPercent}%`,
    };
  }
  const above = condition === 'above';
  return {
    matched: above ? f.maxC > temperature! : f.minC < temperature!,
    content: `${label} · ${above ? `max ${f.maxC}` : `min ${f.minC}`} °C (${above ? '>' : '<'} ${temperature} °C)`,
  };
};

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export const searchNews = async (query: string | null, signal: AbortSignal) => {
  signal.throwIfAborted();
  if (query !== null && (query.length > 160 || !/[\p{L}\p{N}]/u.test(query)))
    throw new Error('Invalid news query');
  const terms = query === null ? [] : fold(query).trim().split(/\s+/u);
  const now = new Date();
  // Search locally: neither publisher receives the query, guild nor channel context.
  const input = { now, signal: deadline(signal), cache: {}, latest: true };
  const [dennikn, aktuality] = await Promise.all([
    createDenniknSource().collect(input),
    createAktualitySource().collect(input),
  ]);
  signal.throwIfAborted();
  const candidates = [
    ...(dennikn.outcome === 'stories' ? dennikn.stories : []),
    ...(aktuality.outcome === 'edition'
      ? [
          aktuality.edition,
          ...aktuality.edition.sections.map((section) => ({
            source: aktuality.edition.source,
            publishedAt: aktuality.edition.publishedAt,
            title: section.title,
            url: section.url ?? aktuality.edition.url,
            description: section.description,
          })),
        ]
      : []),
  ].sort((a, b) => +b.publishedAt - +a.publishedAt);
  const sources = { dennikn: dennikn.outcome, aktuality: aktuality.outcome };
  const matches: { source: string; publishedAt: string; title: string; url: string }[] = [];
  for (const { source, publishedAt, title, url, description } of candidates) {
    const age = +now - +publishedAt;
    if (age < 0 || age >= 48 * 60 * 60_000) continue;
    const body = fold(`${title} ${description ?? ''}`);
    if (!terms.every((term) => body.includes(term))) continue;
    matches.push({
      source,
      publishedAt: publishedAt.toISOString(),
      title: boundedText(title, 240),
      url,
    });
    if (JSON.stringify({ sources, matches }).length >= 2000) matches.pop();
    if (matches.length === 5) break;
  }
  return { sources, matches };
};
