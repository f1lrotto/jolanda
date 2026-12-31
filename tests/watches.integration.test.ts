import { randomUUID } from 'node:crypto';
import { MongoClient, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWatches,
  createWatchRuntime,
  watchSchema,
  type WatchEvaluation,
  type WatchSpec,
} from '../src/agent/watches.js';
import { requestLeaseMs } from '../src/limits.js';

const route = { guildId: 'private-guild', channelId: 'private-channel', userId: 'private-user' };
const secret = 'test-secret';
const spec: WatchSpec = {
  objective: 'Tell me when the rail line reopens',
  mode: 'monitor',
  firstAt: '2030-03-24T09:00:00+01:00',
  intervalHours: 1,
  days: 30,
};
const notification: WatchEvaluation = {
  decision: 'notify',
  memory: 'reopened',
  content: 'Service resumed at 10:00.',
  costMicrodollars: 4_500,
};
const quiet: WatchEvaluation = {
  decision: 'wait',
  memory: 'closed',
  content: '',
  costMicrodollars: 500,
};
const sent = { outcome: 'sent', messageId: 'private-message' } as const;
const hour = 3_600_000;
type RuntimeInput = Parameters<typeof createWatchRuntime>[0];

describe('persistent watch workflows', () => {
  let server: MongoMemoryServer;
  let client: MongoClient;
  let db: Db;
  let watches: ReturnType<typeof createWatches>;
  let clock: Date;
  const now = () => clock;
  const advance = (ms: number) => {
    clock = new Date(+clock + ms);
  };
  const evaluate = vi.fn<RuntimeInput['evaluate']>();
  const publish = vi.fn<RuntimeInput['publish']>();
  const logger = pino({ enabled: false });
  const worker = () =>
    createWatchRuntime({ watches: createWatches(db, secret), now, logger, evaluate, publish });
  const list = () => watches.list(route, now());

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await new MongoClient(server.getUri()).connect();
  });
  beforeEach(async () => {
    db = client.db(`watch-${randomUUID()}`);
    watches = createWatches(db, secret);
    await watches.initialize();
    clock = new Date(spec.firstAt);
    evaluate.mockReset().mockResolvedValue(notification);
    publish.mockReset().mockResolvedValue(sent);
  });
  afterAll(async () => {
    await client.close();
    await server.stop();
  });

  it('checks calendar, bounded intervals, mode and temperature requirements at creation', async () => {
    const weather = { city: 'Bratislava', condition: 'below' as const };
    const cold = { ...spec, mode: 'weather' as const, weather };
    expect(
      watchSchema.parse({ ...cold, weather: { ...weather, temperature: 0 } }).weather?.temperature,
    ).toBe(0);
    expect(
      watchSchema.safeParse({ ...cold, weather: { city: 'Žilina', condition: 'snow' } }).success,
    ).toBe(true);
    for (const invalid of [
      cold,
      { ...spec, weather },
      { ...spec, mode: 'weather' as const },
      { ...spec, objective: ' ' },
      { ...spec, days: 91 },
      { ...spec, intervalHours: 0 },
      { ...spec, intervalHours: 169 },
      { ...spec, intervalHours: 1.5 },
      { ...spec, firstAt: '2030-03-24T09:00:00' },
      { ...spec, firstAt: '2030-02-30T09:00Z' },
      { ...spec, firstAt: '2030-03-24T07:00Z' },
      { ...spec, firstAt: '2031-03-24T07:00Z' },
    ])
      expect(await watches.create(route, invalid, now())).toBeNull();
    expect(() => createWatches(db, ' ')).toThrow('secret');
  });

  it('caps concurrent creates atomically, encrypts routing and isolates all three scope keys', async () => {
    const ids = await Promise.all(
      Array.from({ length: 10 }, () => watches.create(route, spec, now())),
    );
    expect(ids.filter(Boolean)).toHaveLength(5);
    const rows = await list();
    expect(rows).toHaveLength(5);
    const id = rows[0]!.id;
    expect(id).toMatch(/^[0-9a-f]{10}$/);
    for (const key of Object.keys(route)) {
      const other = { ...route, [key]: 'elsewhere' };
      expect(await watches.list(other, now())).toEqual([]);
      expect(await watches.manage(other, id, 'cancel', now())).toBe(false);
    }
    const stored = await db.collection('agentWatches').find().toArray();
    expect(JSON.stringify(stored)).not.toContain('private-');
    expect(stored[0]?.destination).toMatchObject({ version: 1 });
    expect(await watches.manage(route, id, 'cancel', now())).toBe(true);
    expect(await watches.create(route, spec, now())).toBeTruthy();
    advance(30 * 24 * hour);
    await worker().tick();
    expect(evaluate).not.toHaveBeenCalled();
    expect(await list()).toEqual([]);
    expect(
      await watches.create(route, { ...spec, firstAt: now().toISOString() }, now()),
    ).toBeTruthy();
  });

  it('runs one silent baseline, remembers it across restart and sends new evidence exactly once', async () => {
    const id = await watches.create(route, spec, now());
    evaluate.mockResolvedValueOnce(quiet);
    const a = worker();
    await Promise.all([a.tick(), a.tick(), worker().tick()]);
    expect(evaluate).toHaveBeenCalledExactlyOnceWith(
      route,
      spec,
      '',
      expect.any(AbortSignal),
      5_000_000,
    );
    expect(publish).not.toHaveBeenCalled();
    advance(3 * hour + 5_000);
    await Promise.all([worker().tick(), worker().tick()]);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(evaluate.mock.calls[1]?.[2]).toBe('closed');
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      route,
      notification.content,
      expect.stringMatching(/^[0-9a-f]{24}$/),
      expect.any(AbortSignal),
    );
    expect(await list()).toMatchObject([
      { id, status: 'active', nextAt: new Date('2030-03-24T12:00Z') },
    ]);
    expect(await db.collection('agentWatches').findOne()).toMatchObject({
      spent: 5_000,
      memory: 'reopened',
    });
    advance(hour);
    evaluate.mockResolvedValueOnce({ ...quiet, decision: 'finish' });
    await worker().tick();
    expect(await list()).toEqual([]);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['2030-03-24T09:00:00+01:00', '2030-03-31T07:00:00Z'],
    ['2030-10-20T09:00:00+02:00', '2030-10-27T08:00:00Z'],
  ])('keeps weekly digests at Bratislava 09:00 from %s over DST', async (firstAt, expected) => {
    clock = new Date(+new Date(firstAt) - 7 * 24 * hour);
    await watches.create(route, { ...spec, firstAt, mode: 'digest', intervalHours: 168 }, now());
    await worker().tick();
    expect(evaluate).not.toHaveBeenCalled();
    advance(7 * 24 * hour);
    await worker().tick();
    expect((await list())[0]?.nextAt).toEqual(new Date(expected));
    clock = new Date(expected);
    await worker().tick();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[0]?.[2]).not.toBe(publish.mock.calls[1]?.[2]);
  });

  it('pauses for a clarification, resumes and fences cancellation during evaluation', async () => {
    const id = (await watches.create(route, spec, now()))!;
    evaluate.mockResolvedValueOnce({ ...notification, decision: 'ask', content: 'Which line?' });
    await worker().tick();
    expect((await list())[0]?.status).toBe('paused');
    advance(hour);
    await worker().tick();
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(await watches.manage(route, id, 'resume', now())).toBe(true);
    evaluate.mockImplementationOnce(async () => {
      await watches.manage(route, id, 'cancel', now());
      return notification;
    });
    await worker().tick();
    expect(await list()).toEqual([]);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('skips weekends from creation and after a silent Friday across Bratislava DST', async () => {
    clock = new Date('2030-03-23T07:30:00+01:00');
    const commute = {
      ...spec,
      mode: 'commute' as const,
      firstAt: clock.toISOString(),
      intervalHours: 24,
      weekdaysOnly: true,
      delayAboveMinutes: 10,
    };
    expect(await watches.create(route, { ...commute, intervalHours: 1 }, now())).toBeNull();
    await watches.create(route, commute, now());
    expect((await list())[0]?.nextAt).toEqual(new Date('2030-03-25T06:30Z'));
    clock = new Date('2030-03-29T06:30Z');
    evaluate.mockResolvedValueOnce({ ...quiet, costMicrodollars: 0 });
    await worker().tick();
    expect((await list())[0]?.nextAt).toEqual(new Date('2030-04-01T05:30Z'));
    expect(publish).not.toHaveBeenCalled();
    clock = new Date('2030-04-01T05:30Z');
    evaluate.mockResolvedValueOnce({ ...notification, costMicrodollars: 0 });
    await worker().tick();
    expect(publish.mock.calls[0]?.[0]).toEqual({ ...route, routine: 'commute' });
    expect((await list())[0]?.nextAt).toEqual(new Date('2030-04-02T05:30Z'));
  });

  it('fences a paused and resumed worker and an expired lease even when their results arrive late', async () => {
    const id = (await watches.create(route, spec, now()))!;
    const paused: boolean[] = [];
    evaluate
      .mockImplementationOnce(async () => {
        paused.push(
          await watches.manage(route, id, 'pause', now()),
          await watches.manage(route, id, 'resume', now()),
        );
        return { ...notification, content: 'stale after pause' };
      })
      .mockImplementationOnce(async () => {
        advance(requestLeaseMs + 1);
        await worker().tick();
        return { ...notification, content: 'stale after restart' };
      });
    await worker().tick();
    expect(paused).toEqual([true, true]);
    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(publish.mock.calls.map((call) => call[1])).toEqual([notification.content]);
    expect(await db.collection('agentWatches').findOne()).toMatchObject({ spent: 10_004_500 });
  });

  it('recovers a staged delivery and retries only a confirmed rejection with the exact same nonce and content', async () => {
    await watches.create(route, { ...spec, mode: 'once' }, now());
    const claim = (await watches.claim(now()))!;
    await watches.prepare(claim, now, new AbortController().signal, evaluate);
    advance(requestLeaseMs + 1);
    publish.mockResolvedValueOnce({ outcome: 'rejected', retryAt: new Date(+now() + 120_000) });
    await worker().tick();
    advance(60_000);
    await worker().tick();
    expect(publish).toHaveBeenCalledTimes(1);
    advance(60_000);
    await worker().tick();
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]?.slice(0, 3)).toEqual(publish.mock.calls[0]?.slice(0, 3));
    expect(await list()).toEqual([]);
  });

  it('keeps a deferred one-off queued until a worker can evaluate it', async () => {
    await watches.create(route, { ...spec, mode: 'once' }, now());
    evaluate.mockResolvedValueOnce({ ...quiet, decision: 'defer', costMicrodollars: 0 });
    await worker().tick();
    expect(publish).not.toHaveBeenCalled();
    expect(await list()).toMatchObject([{ status: 'active' }]);
    advance(300_000);
    await worker().tick();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await list()).toEqual([]);
  });

  it('ends a silent one-off and discards a weather result that arrives after expiration', async () => {
    await watches.create(route, { ...spec, mode: 'once' }, now());
    evaluate.mockResolvedValueOnce(quiet);
    await worker().tick();
    expect(await list()).toEqual([]);
    await watches.create(
      route,
      {
        ...spec,
        mode: 'weather',
        days: 1,
        weather: { city: 'Žilina', condition: 'snow' },
      },
      now(),
    );
    advance(24 * hour - 1_000);
    evaluate.mockImplementationOnce(async () => {
      advance(1_000);
      return {
        ...notification,
        decision: 'finish',
        content: 'Snow expected.',
        costMicrodollars: 0,
      };
    });
    await worker().tick();
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
    expect(await list()).toEqual([]);
  });

  it('aborts an active evaluation on shutdown and drains without publishing', async () => {
    await watches.create(route, spec, now());
    const runtime = worker();
    evaluate.mockImplementationOnce(async (_route, _spec, _previous, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      signal.throwIfAborted();
      return notification;
    });
    const tick = runtime.tick();
    await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(1));
    await runtime.shutdown();
    await tick;
    expect(evaluate.mock.calls[0]?.[3].aborted).toBe(true);
    expect(publish).not.toHaveBeenCalled();
    expect((await list())[0]?.status).toBe('active');
  });

  it('parks an expired send before a late receipt, and never replays thrown or ambiguous sends', async () => {
    const id = (await watches.create(route, spec, now()))!;
    let cancelled: boolean | undefined;
    publish.mockImplementationOnce(async () => {
      cancelled = await watches.manage(route, id, 'cancel', now());
      advance(requestLeaseMs);
      await worker().tick();
      return sent;
    });
    await worker().tick();
    expect(cancelled).toBe(false);
    for (let i = 0; i < 3; i++)
      await watches.create(route, { ...spec, firstAt: now().toISOString() }, now());
    publish
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce({ outcome: 'uncertain' })
      .mockResolvedValueOnce({ outcome: 'destination-unavailable' });
    await worker().tick();
    advance(24 * hour);
    await worker().tick();
    expect(publish).toHaveBeenCalledTimes(4);
    expect((await list()).map((row) => row.status).sort()).toEqual([
      'failed',
      'uncertain',
      'uncertain',
      'uncertain',
    ]);
    expect(await watches.manage(route, id, 'resume', now())).toBe(false);
    expect(
      await db.collection('agentWatches').countDocuments({ destination: { $exists: true } }),
    ).toBe(0);
  });

  it('backs off after evaluation failures, charges ambiguous attempts and stops after three', async () => {
    await watches.create(route, spec, now());
    evaluate
      .mockRejectedValueOnce(new Error('upstream timeout'))
      .mockResolvedValueOnce({ ...notification, costMicrodollars: -1 })
      .mockResolvedValueOnce({ ...notification, content: ' ' });
    await worker().tick();
    await worker().tick();
    expect(evaluate).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) {
      advance(60_000);
      await worker().tick();
    }
    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(publish).not.toHaveBeenCalled();
    expect(await db.collection('agentWatches').findOne()).toMatchObject({
      status: 'failed',
      spent: 15_000_000,
    });
  });

  it('stops rather than retrying when an evaluator exceeds the reserved envelope', async () => {
    await watches.create(route, spec, now());
    evaluate.mockResolvedValue({ ...notification, costMicrodollars: 5_000_001 });
    await worker().tick();
    expect((await list())[0]?.status).toBe('failed');
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses the next evaluation when the task cannot reserve another $2', async () => {
    await watches.create(route, spec, now());
    evaluate.mockResolvedValue({ ...quiet, costMicrodollars: 2_000_000 });
    for (let i = 0; i < 8; i++) {
      await worker().tick();
      advance(hour);
    }
    expect(evaluate).toHaveBeenCalledTimes(7);
    expect(evaluate.mock.calls.at(-1)?.[4]).toBe(3_000_000);
    expect((await list())[0]?.status).toBe('failed');
  });
});
