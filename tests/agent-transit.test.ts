import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { transitTools } from '../src/agent/transit.js';
import { maximumToolResultCharacters } from '../src/limits.js';
import type { JsonHttp } from '../src/net/https.js';

const http = vi.hoisted(() => vi.fn<JsonHttp>());
vi.mock(import('../src/net/https.js'), async (original) => ({
  ...(await original()),
  createJsonHttp: ({ validateUrl, userAgent }) => {
    expect(userAgent).toMatch(/^Jolanda\/[\d.]+ \(https:\/\/github.com\/f1lrotto\/jolanda\)$/);
    expect(() => validateUrl('https://api.transitous.org.example/')).toThrow();
    return (call) => http({ ...call, url: validateUrl(call.url).href });
  },
}));

const run = (input: unknown, signal = new AbortController().signal) =>
  transitTools(signal).get_transit!.execute!(input);
const ok = (json: unknown) => http.mockResolvedValueOnce({ outcome: 'ok', json });
const station = { type: 'STOP', country: 'SK', lat: 48.89, lon: 18.05, areas: [] };
const from = { ...station, name: 'Trenčín', id: 'sk-zsr_5613866' };
const to = { ...station, name: 'Trnava', id: 'sk-zsr_5613676' };
const request = { from: 'Trencin', to: 'Trnava', mode: 'train' };
const ride = {
  mode: 'REGIONAL_RAIL',
  displayName: 'Ex 618',
  realTime: true,
  scheduled: true,
  from: { name: from.name, departureTimestampReason: 'PREDICTED' },
  to: { name: to.name, arrivalTimestampReason: 'PROPAGATED' },
  startTime: '2026-12-31T16:13:00Z',
  scheduledStartTime: '2026-12-31T16:12:00Z',
  endTime: '2026-12-31T16:48:00Z',
  scheduledEndTime: '2026-12-31T16:47:00Z',
};
const route = { from: { stopId: from.id }, to: { stopId: to.id } };
const respond = (...rides: unknown[]) => {
  ok([from]);
  ok([to]);
  ok({ ...route, itineraries: rides.map((leg) => ({ transfers: 0, legs: [leg] })) });
};

beforeEach(() => vi.useFakeTimers().setSystemTime(new Date('2026-12-31T16:00:00Z')));
afterEach(() => {
  http.mockReset();
  vi.useRealTimers();
});

describe('Slovak stop-to-stop connections', () => {
  it('sends only stop searches then provider IDs, converts local times and distinguishes live data per event', async () => {
    respond(
      ride,
      { ...ride, to: { name: to.name, arrivalTimestampReason: 'NO_RT_DATA' } },
      { ...ride, realTime: false },
    );
    const result = await run({ ...request, departAt: '2026-12-31T17:10', directOnly: true });
    const urls = http.mock.calls.map(([{ url }]) => new URL(url));
    expect(urls.map((u) => u.origin + u.pathname)).toEqual([
      'https://api.transitous.org/api/v1/geocode',
      'https://api.transitous.org/api/v1/geocode',
      'https://api.transitous.org/api/v6/plan',
    ]);
    expect(Object.fromEntries(urls[0]!.searchParams)).toMatchObject({
      type: 'STOP',
      text: 'Trencin',
      mode: 'RAIL',
    });
    expect(Object.fromEntries(urls[2]!.searchParams)).toMatchObject({
      fromPlace: from.id,
      toPlace: to.id,
      time: '2026-12-31T16:10:00.000Z',
      maxTransfers: '0',
      transitModes: 'RAIL',
    });
    expect(result).toMatchObject({
      from: 'Trenčín',
      to: 'Trnava',
      source: expect.stringContaining('https://transitous.org/sources/'),
      trips: [
        {
          legs: [
            {
              line: 'Ex 618',
              departure: {
                time: '2026-12-31T17:13',
                scheduled: '2026-12-31T17:12',
                delayMinutes: 1,
                basis: 'PREDICTED',
              },
              arrival: { delayMinutes: 1, basis: 'PROPAGATED' },
            },
          ],
        },
        { legs: [{ departure: { delayMinutes: 1 } }] },
        { legs: [{ departure: { scheduled: '2026-12-31T17:12' } }] },
      ],
    });
    expect(result).not.toHaveProperty('trips.1.legs.0.arrival.delayMinutes');
    expect(result).not.toHaveProperty('trips.2.legs.0.departure.delayMinutes');
  });

  it('resolves Slovak genitives, recovers a temporary plan failure and logs no journey data', async () => {
    ok([from, { ...from, name: 'Trenčín-Zlatovce', id: 'other_stop' }]);
    ok([to]);
    http.mockResolvedValueOnce({ outcome: 'unavailable' });
    ok({ ...route, itineraries: [{ transfers: 0, legs: [ride] }] });
    const diagnostics: string[] = [];
    const tool = transitTools(new AbortController().signal, [], diagnostics).get_transit!;
    const query = { from: 'Trenčína', to: 'Trnavy', mode: 'train', directOnly: true };
    expect(await tool.execute!(query)).toMatchObject({
      from: 'Trenčín',
      to: 'Trnava',
      trips: [{ transfers: 0, legs: [{ line: 'Ex 618' }] }],
    });
    expect(diagnostics).toEqual(['plan_retry', 'ok']);
    ok([from, { ...from, id: 'distant_stop', lat: 49.1 }]);
    ok([to]);
    expect(await tool.execute!(query)).toMatchObject({ field: 'from', code: 'ambiguous_stop' });
    expect(diagnostics.at(-1)).toBe('ambiguous_stop');
  });

  it('retries at most once and never retries throttled or invalid responses', async () => {
    for (const failure of [
      { outcome: 'rate-limited' },
      { outcome: 'unavailable', retryAt: new Date(Date.now() + 60_000) },
      { outcome: 'malformed' },
      { outcome: 'unavailable' },
    ] as const) {
      http.mockReset();
      ok([from]);
      ok([to]);
      http.mockResolvedValue(failure);
      expect(await run(request)).toMatchObject({ code: 'plan_failed' });
      expect(http).toHaveBeenCalledTimes(
        failure.outcome === 'unavailable' && !('retryAt' in failure) ? 4 : 3,
      );
    }
  });

  it('uses named main stations over distant coach aliases when given just cities', async () => {
    ok([{ ...from, name: 'Bratislava hl.st.' }]);
    ok([
      { ...to, name: 'Košice', id: 'coach_stop', modes: ['BUS'], lat: 48.69 },
      { ...to, name: 'Košice', modes: ['REGIONAL_RAIL'], lat: 48.72 },
    ]);
    ok({ ...route, itineraries: [] });
    expect(await run({ from: 'Bratislava', to: 'Košice' })).toMatchObject({
      from: 'Bratislava hl.st.',
      to: 'Košice',
    });
  });

  it('keeps complete bus journeys with walking transfers within the tool budget', async () => {
    ok([{ ...from, name: 'Hlavná stanica', areas: [{ name: 'Bratislava', matched: true }] }]);
    ok([{ ...to, name: 'Bratislava, AS' }]);
    const bus = {
      ...ride,
      realTime: false,
      startTime: ride.scheduledStartTime,
      endTime: ride.scheduledEndTime,
      mode: 'BUS',
      displayName: '93',
      agencyName: 'A'.repeat(95),
      from: { name: 'Hlavná stanica' },
      to: { name: 'Pod stanicou' },
    };
    const walk = {
      ...bus,
      mode: 'WALK',
      from: bus.to,
      startTime: bus.endTime,
      scheduledStartTime: bus.endTime,
      endTime: '2026-12-31T16:50:00Z',
      scheduledEndTime: '2026-12-31T16:50:00Z',
    };
    const next = {
      ...bus,
      displayName: '40',
      from: bus.to,
      to: { name: 'Bratislava, AS' },
      startTime: '2026-12-31T16:54:00Z',
      scheduledStartTime: '2026-12-31T16:54:00Z',
      endTime: '2026-12-31T17:20:00Z',
      scheduledEndTime: '2026-12-31T17:20:00Z',
    };
    const trip = { transfers: 1, legs: [bus, walk, next] };
    ok({ ...route, itineraries: [trip, trip, trip] });
    const result = await run({
      from: 'Bratislava hlavná stanica',
      to: 'Bratislava AS',
      mode: 'bus',
    });
    expect(new URL(http.mock.calls[2]![0].url).searchParams.get('transitModes')).toBe('BUS,COACH');
    const complete = { transfers: 1, legs: [{ line: '93' }, { mode: 'WALK' }, { line: '40' }] };
    expect(result).toMatchObject({ trips: [complete, complete] });
    expect(JSON.stringify(result)).not.toContain('delayMinutes');
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(maximumToolResultCharacters);
  });

  it('rejects non-public inputs and nonexistent or ambiguous local times before either lookup', async () => {
    for (const name of [
      'saved:home',
      'Home',
      'Moja 4',
      'https://example.com',
      'example.org',
      '48.15,17.66',
      '<@123>',
    ]) {
      expect(await run({ ...request, to: name })).toHaveProperty('error');
    }
    vi.setSystemTime(new Date('2027-03-20T12:00:00Z'));
    expect(await run({ ...request, departAt: '2027-03-28T02:30' })).toHaveProperty('error');
    vi.setSystemTime(new Date('2027-10-20T12:00:00Z'));
    expect(await run({ ...request, departAt: '2027-10-31T02:30' })).toHaveProperty('error');
    expect(http).not.toHaveBeenCalled();
  });

  it('refuses fuzzy, foreign, address, ambiguous and identical endpoints without routing', async () => {
    ok([
      { ...from, country: 'CZ' },
      { ...from, type: 'ADDRESS' },
      { ...from, name: 'Trenčín predmestie' },
    ]);
    ok([to]);
    expect(await run(request)).toMatchObject({
      field: 'from',
      suggestions: ['Trenčín predmestie'],
    });
    ok([from]);
    ok([to, { ...to, id: 'another_stop', lat: 49.2 }]);
    expect(await run(request)).toMatchObject({ field: 'to' });
    ok([to]);
    ok([to]);
    expect(await run({ from: 'Trnava', to: 'Trnava' })).toHaveProperty('error');
    expect(http).toHaveBeenCalledTimes(6);
  });

  it('does not offer cancelled, unboardable, wrong-mode, stale or impossible journeys', async () => {
    respond(
      { ...ride, cancelled: true },
      { ...ride, from: { name: from.name, pickupType: 'NOT_ALLOWED' } },
      { ...ride, mode: 'BUS' },
    );
    expect(await run(request)).toHaveProperty('error');
    respond(
      { ...ride, endTime: '2026-12-31T16:10:00Z' },
      { ...ride, startTime: '2025-12-31T16:11:00Z' },
      { ...ride, to: { name: to.name, cancelled: true } },
    );
    expect(await run(request)).toHaveProperty('error');
  });

  it('distinguishes no results from failure or a mismatched plan and respects cancellation', async () => {
    respond();
    expect(await run(request)).toMatchObject({ trips: [] });
    ok([from]);
    ok([to]);
    ok({ ...route, to: route.from, itineraries: [] });
    expect(await run(request)).toHaveProperty('error');
    http.mockResolvedValue({ outcome: 'rate-limited' });
    expect(await run(request)).toHaveProperty('error');
    const controller = new AbortController();
    const pending = run(request, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
  });
});
