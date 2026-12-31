import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { SourceCitation } from '../citations.js';
import { zonedDateTime } from '../clock.js';
import { createSlidingWindowGate, maximumToolResultCharacters } from '../limits.js';
import { createJsonHttp } from '../net/https.js';
import { localWallClockInstant } from '../scheduling/slots.js';
import type { ModelRunRequest } from '../types.js';

const host = 'https://api.transitous.org';
const timeZone = 'Europe/Bratislava';
// https://transitous.org/api/ — low-volume, user-initiated, noncommercial FOSS use.
const quota = createSlidingWindowGate(20, 3_600_000);
const http = createJsonHttp({
  userAgent: 'Jolanda/1.0 (https://github.com/f1lrotto/jolanda)',
  validateUrl(value) {
    const url = new URL(value);
    if (url.origin !== host) throw new Error('Invalid transit host');
    return url;
  },
});

const stop = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^\p{Script=Latin}[\p{Script=Latin} .,()'-]+$/u);
const inputSchema = z.strictObject({
  from: stop,
  to: stop,
  mode: z.enum(['train', 'bus', 'any']).optional(),
  departAt: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
    .optional(),
  directOnly: z.boolean().optional(),
});
const modes = { train: 'RAIL', bus: 'BUS,COACH', any: 'RAIL,BUS,COACH,TRAM' };
const trains = [
  'RAIL',
  'HIGHSPEED_RAIL',
  'LONG_DISTANCE',
  'NIGHT_RAIL',
  'REGIONAL_RAIL',
  'SUBURBAN',
] as const;
const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^<>@\p{C}]+$/u);
const stopId = z
  .string()
  .max(160)
  .regex(/^[\w:.-]+_[\w:.-]+$/);
const station = z.object({
  type: z.literal('STOP'),
  country: z.literal('SK'),
  name: label,
  id: stopId,
  lat: z.number().min(47.7).max(49.7),
  lon: z.number().min(16.8).max(22.7),
  modes: z.array(z.string()).optional(),
  areas: z.array(z.object({ name: label, matched: z.boolean() })),
});

const normalize = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\bhlavna stanica\b/g, 'hl st')
    .replace(/\b(?:autobusova|aut) stanica\b/g, 'as');

const findStop = (data: unknown, text: string, mode: keyof typeof modes) => {
  const items = z.array(z.unknown()).max(15).safeParse(data);
  if (!items.success) return null;
  const stops = items.data.flatMap((item) => station.safeParse(item).data ?? []);
  // The geocoder also suggests partial names and spelling corrections. Never route on one.
  const query = normalize(text);
  const terminal = `${query} ${mode === 'bus' ? 'as' : 'hl st'}`;
  // A city alias can also denote a coach stop far from the main rail station.
  const main = stops.filter(
    ({ name, modes }) =>
      normalize(name) === terminal ||
      (mode === 'any' &&
        normalize(name) === query &&
        trains.some((train) => modes?.includes(train))),
  );
  const exact = main.length
    ? main
    : stops.filter(({ name, areas }) => {
        const key = normalize(name);
        return (
          key === query ||
          areas.some(
            (a) =>
              a.matched &&
              [normalize(`${a.name} ${name}`), normalize(`${name} ${a.name}`)].includes(query),
          )
        );
      });
  // Slovak z/do + genitive. Derive the form from a returned stop, never fuzzy-match a prefix.
  const matches = exact.length
    ? exact
    : stops.filter(({ name }) => {
        const base = normalize(name).replace(mode === 'bus' ? / as$/ : / hl st$/, '');
        return (
          /^[a-z]+$/.test(base) &&
          (base.endsWith('a')
            ? `${base.slice(0, -1)}y` === query
            : /[^aeiouy]$/.test(base) && `${base}a` === query)
        );
      });
  // A station may appear once per operator or platform. Distant namesakes need clarification.
  const first = matches[0];
  if (
    !first ||
    matches.some((s) => Math.abs(s.lat - first.lat) > 0.005 || Math.abs(s.lon - first.lon) > 0.007)
  )
    return {
      code: first ? 'ambiguous_stop' : 'unknown_stop',
      error: 'No unique Slovak stop. Specify the exact stop and town or narrow the mode.',
      suggestions: [...new Set((first ? matches : stops).map((s) => s.name))].slice(0, 4),
    };
  return first;
};

const instant = z.iso.datetime({ offset: true });
const reason = z
  .enum(['NO_RT_DATA', 'INCONSISTENT_RT', 'OBSERVED', 'PREDICTED', 'PROPAGATED'])
  .optional();
const place = z.object({ name: label, cancelled: z.literal(false).optional() });
const leg = z.object({
  mode: z.enum(['WALK', 'BUS', 'COACH', 'TRAM', ...trains]),
  displayName: label.optional(),
  agencyName: label.optional(),
  from: place.extend({
    departureTimestampReason: reason,
    pickupType: z.literal('NORMAL').optional(),
  }),
  to: place.extend({ arrivalTimestampReason: reason, dropoffType: z.literal('NORMAL').optional() }),
  startTime: instant,
  endTime: instant,
  scheduledStartTime: instant,
  scheduledEndTime: instant,
  realTime: z.boolean(),
  scheduled: z.boolean(),
  cancelled: z.literal(false).optional(),
});
const itinerary = z.object({ transfers: z.int().min(0).max(1), legs: z.array(leg).min(1).max(5) });
const plan = z.object({
  from: z.object({ stopId }),
  to: z.object({ stopId }),
  itineraries: z.array(z.unknown()).max(3),
});

const local = (value: string) =>
  zonedDateTime(new Date(value), timeZone).localDateTime.slice(0, 16);
const summarize = (part: z.infer<typeof leg>) => {
  const event = (time: string, scheduled: string, basis: z.infer<typeof reason>) => {
    // realTime is true even if only the *other* end of the ride has live data.
    if (!part.realTime || !basis || basis === 'NO_RT_DATA' || basis === 'INCONSISTENT_RT')
      return { scheduled: local(scheduled) };
    return {
      time: local(time),
      basis,
      ...(part.scheduled
        ? {
            scheduled: local(scheduled),
            delayMinutes: (Date.parse(time) - Date.parse(scheduled)) / 60_000,
          }
        : {}),
    };
  };
  const route = { mode: part.mode, from: part.from.name, to: part.to.name };
  if (part.mode === 'WALK')
    return { ...route, start: local(part.startTime), end: local(part.endTime) };
  return {
    ...route,
    line: part.displayName,
    operator: part.agencyName,
    departure: event(part.startTime, part.scheduledStartTime, part.from.departureTimestampReason),
    arrival: event(part.endTime, part.scheduledEndTime, part.to.arrivalTimestampReason),
  };
};

const connections = async (
  { from, to, mode = 'any', departAt, directOnly }: z.infer<typeof inputSchema>,
  parent: AbortSignal,
  diagnostics: string[],
) => {
  parent.throwIfAborted();
  if (
    [from, to].some(
      (name) =>
        /^(?:home|work|domov|doma|praca|robot[ay])$/.test(normalize(name)) ||
        /\.[a-z]{2,}\b/i.test(name.replace(/hl\.st\.?\b/gi, '')),
    )
  )
    return { code: 'invalid_stop', error: 'Use public Slovak stop or city names only.' };
  const now = new Date();
  const start = departAt
    ? localWallClockInstant({
        date: departAt.slice(0, 10),
        hour: Number(departAt.slice(11, 13)),
        minute: Number(departAt.slice(14)),
        timeZone,
      })
    : now;
  if (!start || +start < +now - 60_000 || +start > +now + 30 * 86_400_000)
    return {
      code: 'invalid_time',
      error: 'Specify an unambiguous departure in Europe/Bratislava within the next 30 days.',
    };
  if (!quota.tryAcquire(host))
    return { code: 'quota', error: 'Transitous lookup limit reached. Try later.' };
  const signal = AbortSignal.any([parent, AbortSignal.timeout(12_000)]);
  let retried = false;
  const request = async (stage: 'geocode' | 'plan', params: Record<string, string>) => {
    const url = new URL(stage === 'geocode' ? '/api/v1/geocode' : '/api/v6/plan', host);
    url.search = new URLSearchParams({ language: 'sk', ...params }).toString();
    let response = await http({ url: url.href, signal });
    if (
      response.outcome === 'unavailable' &&
      !response.retryAt &&
      !retried &&
      !signal.aborted &&
      quota.tryAcquire(host)
    ) {
      retried = true;
      diagnostics.push(`${stage}_retry`);
      response = await http({ url: url.href, signal });
    }
    parent.throwIfAborted();
    if (response.outcome !== 'ok') diagnostics.push(`${stage}_${response.outcome}`);
    return response.outcome === 'ok' ? response.json : null;
  };
  const lookup = async (text: string) =>
    findStop(
      await request('geocode', {
        type: 'STOP',
        text,
        mode: modes[mode],
        min: '47.7,16.8',
        max: '49.7,22.7',
        numResults: '15',
      }),
      text,
      mode,
    );
  const [origin, destination] = await Promise.all([lookup(from), lookup(to)]);
  const unavailable = {
    error: 'Transitous unavailable or invalid data. Connections and delays unverified.',
  };
  if (!origin || !destination) return { ...unavailable, code: 'geocode_failed' };
  if ('error' in origin) return { ...origin, field: 'from' };
  if ('error' in destination) return { ...destination, field: 'to' };
  if (origin.id === destination.id) return { code: 'same_stop', error: 'Specify different stops.' };
  const result = plan.safeParse(
    await request('plan', {
      fromPlace: origin.id,
      toPlace: destination.id,
      time: start.toISOString(),
      transitModes: modes[mode],
      maxTransfers: directOnly ? '0' : '1',
      numItineraries: '3',
      maxItineraries: '3',
      directModes: '',
      detailedLegs: 'false',
      withoutFields: 'intermediateStops,alerts',
    }),
  );
  if (
    !result.success ||
    result.data.from.stopId !== origin.id ||
    result.data.to.stopId !== destination.id
  )
    return { ...unavailable, code: result.success ? 'plan_mismatch' : 'plan_failed' };
  const output = {
    source:
      'Transitous https://transitous.org/sources/ · © OpenStreetMap contributors https://www.openstreetmap.org/copyright',
    timeZone,
    checkedAt: now.toISOString(),
    from: origin.name,
    to: destination.name,
    limits:
      'Selected trips only; coverage incomplete. Missing delay = unknown, not on time. Predictions can change. Check with operator.',
    trips: [] as { transfers: number; legs: ReturnType<typeof summarize>[] }[],
  };
  for (const raw of result.data.itineraries) {
    const trip = itinerary.safeParse(raw).data;
    if (!trip || (directOnly && trip.transfers)) continue;
    const rides = trip.legs.filter((l) => l.mode !== 'WALK');
    if (
      rides.length !== trip.transfers + 1 ||
      (mode === 'train' && rides.some((l) => ['BUS', 'COACH', 'TRAM'].includes(l.mode))) ||
      (mode === 'bus' && rides.some((l) => !['BUS', 'COACH'].includes(l.mode)))
    )
      continue;
    let previous = +start - 60_000;
    const valid = trip.legs.every((l) => {
      if (
        Date.parse(l.startTime) < previous ||
        Date.parse(l.endTime) < Date.parse(l.startTime) ||
        Date.parse(l.scheduledEndTime) < Date.parse(l.scheduledStartTime)
      )
        return false;
      previous = Date.parse(l.endTime);
      return true;
    });
    if (!valid) continue;
    output.trips.push({ transfers: trip.transfers, legs: trip.legs.map(summarize) });
    if (JSON.stringify(output).length > maximumToolResultCharacters) output.trips.pop();
  }
  if (!output.trips.length && result.data.itineraries.length)
    return { ...unavailable, code: 'invalid_trips' };
  return output;
};

export const transitTools = (
  signal: AbortSignal,
  sources: SourceCitation[] = [],
  diagnostics: string[] = [],
): NonNullable<ModelRunRequest['tools']> => ({
  get_transit: createTool({
    id: 'get_transit',
    description:
      'Find Slovak train, bus or tram connections and delays via Transitous. Use public city or stop names in nominative form (include town), never private addresses or saved places. For the next departure omit departAt. For later departures use local YYYY-MM-DDTHH:mm in Slovakia. For direct trains use mode=train and directOnly=true. City names prefer main stations. Name the stops and distinguish schedules from predictions. Missing delay means unknown.',
    inputSchema,
    execute: async (input) => {
      const result = await connections(input, signal, diagnostics);
      diagnostics.push('code' in result ? result.code : result.trips.length ? 'ok' : 'no_trips');
      if ('trips' in result)
        sources.push(
          { title: 'Transitous', url: 'https://transitous.org/sources/' },
          {
            title: '© OpenStreetMap contributors (ODbL)',
            url: 'https://www.openstreetmap.org/copyright',
          },
        );
      return result;
    },
  }),
});
