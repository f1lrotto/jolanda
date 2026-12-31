import { z } from 'zod';
import type { Locale } from '../i18n/index.js';
import { maximumToolResultCharacters } from '../limits.js';
import { createJsonHttp } from '../net/https.js';
import { boundedText } from '../news/sources/parse.js';
import type { recallForTurn } from './recall.js';

const http = createJsonHttp({
  userAgent: 'JolandaTraffic/1.0',
  validateUrl(value) {
    const url = new URL(value);
    if (url.origin !== 'https://api.tomtom.com') throw new Error('Invalid traffic host');
    return url;
  },
});

const location = z.string().trim().min(2).max(100).regex(/\p{L}/u);
export const trafficSchema = z.strictObject({
  location,
  destination: location.optional(),
  road: z
    .string()
    .trim()
    .max(12)
    .regex(/^[a-z]{0,3}\s*\d+[a-z]?$/i)
    .optional(),
});

const place = z.object({
  type: z.string(),
  entityType: z.string().optional(),
  address: z.object({
    freeformAddress: z.string().min(1),
    countryCode: z.literal('SK'),
    countrySecondarySubdivision: z.string().optional(),
  }),
  position: z.object({ lat: z.number().min(47).max(50), lon: z.number().min(16).max(23) }),
});
const nonnegative = z.number().nonnegative();
const route = z.object({
  summary: z.object({
    lengthInMeters: nonnegative,
    travelTimeInSeconds: nonnegative,
    trafficDelayInSeconds: nonnegative,
    trafficLengthInMeters: nonnegative,
    arrivalTime: z.iso.datetime({ offset: true }),
  }),
  guidance: z.object({
    instructions: z.array(z.object({ roadNumbers: z.array(z.string()).optional() })),
  }),
  sections: z.array(
    z.object({
      sectionType: z.string(),
      countryCode: z.string().optional(),
      simpleCategory: z.string().optional(),
      delayInSeconds: nonnegative.optional(),
    }),
  ),
});
const incident = z.object({
  properties: z.object({
    events: z.array(z.object({ description: z.string() })).min(1),
    from: z.string().nullish(),
    to: z.string().nullish(),
    roadNumbers: z.array(z.string()).nullish(),
    length: nonnegative.nullish(),
    delay: nonnegative.nullish(),
  }),
});
const flow = z.object({
  flowSegmentData: z.object({
    currentSpeed: nonnegative,
    freeFlowSpeed: nonnegative,
    roadClosure: z.boolean(),
    confidence: z.number().min(0).max(1),
  }),
});

const roadId = (name: string) => name.replace(/\s/g, '').toUpperCase();

export const commuteSummary = (
  traffic: Extract<Awaited<ReturnType<typeof getTraffic>>, { routes: unknown }>,
  locale: Locale,
) => {
  const best = traffic.routes[0]!;
  const minutes = Math.ceil(best.travelTimeInSeconds / 60);
  const delay = Math.ceil(best.trafficDelayInSeconds / 60);
  const home = traffic.destination === 'home';
  const jam = best.congestion;
  const border = best.countries.some((code) => code !== 'SVK' && code !== 'SK');
  return locale === 'sk'
    ? `**${home ? 'Práca → domov' : 'Domov → práca'}: ${minutes} min** autom vrátane zdržania ${delay} min. ${jam ? 'TomTom hlási zápchu.' : 'TomTom na trase neuvádza zápchu.'}${border ? ' Trasa vedie aj cez zahraničie.' : ''}`
    : `**${home ? 'Work → home' : 'Home → work'}: ${minutes} min** by car, including ${delay} min of delay. ${jam ? 'TomTom reports congestion.' : 'TomTom lists no traffic jam on this route.'}${border ? ' This route crosses a border.' : ''}`;
};

export const getTraffic = async (
  { location, destination, road }: z.infer<typeof trafficSchema>,
  key: string,
  parent: AbortSignal,
  resolve?: ReturnType<typeof recallForTurn>['resolve'],
) => {
  if (destination && road)
    return {
      error: 'Road filters apply to local reports only. For routes use location and destination.',
    };
  if ([location, destination].some((name) => name && /^[DRE]\s*\d+$/i.test(name)))
    return { error: 'Which town or section of the road? A road number alone is ambiguous.' };
  const origin = resolve?.(location, 'traffic');
  const targetPlace = destination ? resolve?.(destination, 'traffic') : undefined;
  // Resolve both before sending either. Never send a partial route for clarification.
  if (origin?.error) return { error: origin.error, missing: 'location' };
  if (targetPlace?.error) return { error: targetPlace.error, missing: 'destination' };
  const signal = AbortSignal.any([parent, AbortSignal.timeout(12_000)]);
  const request = async (path: string, params: Record<string, string>) => {
    const url = new URL(`https://api.tomtom.com/${path}`);
    url.search = new URLSearchParams({ ...params, key }).toString();
    if (params.sectionType) url.searchParams.append('sectionType', 'country');
    const result = await http({ url: url.href, signal });
    parent.throwIfAborted();
    return result.outcome === 'ok' ? result.json : null;
  };
  const unavailable = { error: 'TomTom traffic unavailable. Do not infer traffic conditions.' };
  const geocode = async (name: string) => {
    const data = await request(`search/2/geocode/${encodeURIComponent(name)}.json`, {
      countrySet: 'SK',
      language: 'sk-SK',
      limit: '3',
    });
    const parsed = z.object({ results: z.array(place) }).safeParse(data);
    if (!parsed.success) return unavailable;
    const [first, ...others] = parsed.data.results;
    if (!first || first.entityType?.startsWith('Country'))
      return { error: 'Specify a Slovak town or a street and town.' };
    const districts = new Set(
      [first, ...others]
        .filter(
          (p) =>
            p.entityType === 'Municipality' &&
            p.address.freeformAddress === first.address.freeformAddress,
        )
        .map((p) => p.address.countrySecondarySubdivision),
    );
    if (districts.size > 1)
      return {
        error: 'Ambiguous town. Ask which district.',
        town: first.address.freeformAddress,
        districts: [...districts],
      };
    return first;
  };
  const [start, end, caption] = await Promise.all([
    geocode(origin?.value ?? location),
    destination ? geocode(targetPlace?.value ?? destination) : undefined,
    request('map/2/copyrights/caption.json', {}),
  ]);
  if ('error' in start) return origin?.label ? { error: start.error } : start;
  if (end && 'error' in end) return targetPlace?.label ? { error: end.error } : end;
  const { lat, lon } = start.position;
  const point = `${lat},${lon}`;
  const base = {
    source:
      z.object({ copyrightsCaption: z.string().trim().min(1).max(100) }).safeParse(caption).data
        ?.copyrightsCaption ?? '©TomTom',
    checkedAt: new Date().toISOString(),
    location: origin?.label ?? boundedText(start.address.freeformAddress, 100),
  };
  if (end) {
    const target = `${end.position.lat},${end.position.lon}`;
    if (point === target) return { error: 'Same start and destination. Ask for distinct places.' };
    const data = await request(`routing/1/calculateRoute/${point}:${target}/json`, {
      traffic: 'true',
      routeRepresentation: 'summaryOnly',
      instructionsType: 'coded',
      maxAlternatives: '2',
      sectionType: 'traffic',
      language: 'sk-SK',
    });
    const parsed = z.object({ routes: z.array(route).min(1).max(3) }).safeParse(data);
    if (!parsed.success) return unavailable;
    const routes = parsed.data.routes.map(({ summary, guidance, sections }) => ({
      ...summary,
      congestion: sections.some((s) => s.sectionType === 'TRAFFIC' && s.simpleCategory === 'JAM'),
      countries: sections.flatMap((s) => s.countryCode ?? []),
      roads: [...new Set(guidance.instructions.flatMap((i) => i.roadNumbers ?? []))].slice(0, 10),
      disruptions: sections
        .filter((s) => s.sectionType === 'TRAFFIC')
        .sort((a, b) => (b.delayInSeconds ?? 0) - (a.delayInSeconds ?? 0))
        .slice(0, 2)
        .map((s) => s.simpleCategory),
    }));
    const result = {
      ...base,
      destination: targetPlace?.label ?? boundedText(end.address.freeformAddress, 100),
      routes,
    };
    return JSON.stringify(result).length <= maximumToolResultCharacters ? result : unavailable;
  }

  // A point speed is meaningful for an address, never as an average for an entire city.
  const street = start.type !== 'Geography';
  const dx = street ? 0.025 : 0.12;
  const dy = street ? 0.017 : 0.08;
  const [reports, speeds] = await Promise.all([
    request('traffic/services/5/incidentDetails', {
      bbox: [lon - dx, lat - dy, lon + dx, lat + dy].join(','),
      language: 'sk-SK',
      timeValidityFilter: 'present',
      fields: '{incidents{properties{events{description},from,to,length,delay,roadNumbers}}}',
    }),
    street ? request('traffic/services/4/flowSegmentData/absolute/11/json', { point }) : undefined,
  ]);
  const parsed = z.object({ incidents: z.array(incident) }).safeParse(reports);
  const sample = flow.safeParse(speeds);
  if (!parsed.success && !sample.success) return unavailable;
  const matches = parsed.data?.incidents
    .map((i) => i.properties)
    .filter((i) => !road || i.roadNumbers?.some((r) => roadId(r) === roadId(road)))
    .sort((a, b) => (b.delay ?? 0) - (a.delay ?? 0));
  const result = {
    ...base,
    nearbyReportCount: matches?.length ?? null,
    roadFilter: road,
    nearestSegmentKmh: street ? (sample.data?.flowSegmentData ?? null) : undefined,
    nearby: [] as { event: string; section: string; lengthM?: number; delaySeconds?: number }[],
  };
  for (const item of matches ?? []) {
    result.nearby.push({
      event: origin?.label ? 'Nearby incident' : boundedText(item.events[0]!.description, 70),
      section: origin?.label
        ? ''
        : boundedText(
            [item.roadNumbers?.join('/'), item.from, item.to].filter(Boolean).join(' → '),
            120,
          ),
      ...(item.length != null ? { lengthM: Math.round(item.length) } : {}),
      ...(item.delay != null ? { delaySeconds: item.delay } : {}),
    });
    if (JSON.stringify(result).length > maximumToolResultCharacters) {
      result.nearby.pop();
      break;
    }
  }
  return result;
};
