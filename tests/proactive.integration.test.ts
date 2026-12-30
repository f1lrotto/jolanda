import { randomUUID } from 'node:crypto';
import { ChannelType, MessageFlags, MessageType, type Client, type Message } from 'discord.js';
import { MongoClient, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProactiveRuntime, createProactiveStore } from '../src/agent/proactive.js';

const guildId = 'guild-private';
const channelId = 'channel-private';
const secret = 'test-secret';
const minute = 60_000;
const reply = { content: 'Skúste hru na tri kolá!', costMicrodollars: 100 };
type Runtime = ReturnType<typeof createProactiveRuntime>;
type Evaluate = Parameters<typeof createProactiveRuntime>[0]['evaluate'];

describe('opt-in social participation', () => {
  let mongo: MongoMemoryServer, client: MongoClient, db: Db;
  let store: ReturnType<typeof createProactiveStore>;
  const runtimes: Runtime[] = [];
  const replica = () => createProactiveStore(db, secret);
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    client = await new MongoClient(mongo.getUri()).connect();
  });
  beforeEach(async () => {
    db = client.db(randomUUID());
    store = replica();
    await store.initialize();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2030-01-01T01:00:00Z'));
  });
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown()));
    vi.useRealTimers();
  });
  afterAll(async () => {
    await client.close();
    await mongo.stop();
  });

  const setup = async () => {
    const evaluate = vi.fn<Evaluate>().mockResolvedValue(reply);
    const send = vi.fn();
    const has = vi.fn(() => true);
    const channel = {
      id: channelId,
      guildId,
      type: ChannelType.GuildText,
      guild: { members: { fetchMe: vi.fn(async () => ({ id: 'bot' })) } },
      permissionsFor: () => ({ has }),
      send,
    };
    const discord = {
      isReady: () => true,
      user: { id: 'bot' },
      channels: { fetch: vi.fn(async () => channel) },
    };
    const random = vi.fn(() => 0);
    const setting = vi.spyOn(store, 'setting');
    const runtime = createProactiveRuntime({
      store,
      client: discord as unknown as Client,
      logger: pino({ enabled: false }),
      evaluate,
      random,
    });
    runtimes.push(runtime);
    await runtime.start();
    let n = 0;
    const offer = (patch: Record<string, unknown> = {}) => {
      vi.advanceTimersByTime(1);
      n++;
      runtime.offer({
        inGuild: () => true,
        guildId,
        channelId,
        channel,
        type: MessageType.Default,
        id: `msg-${n}`,
        author: { id: `human-${n % 2}` },
        content: `Bavíme sa o hre ${n}`,
        mentions: { users: new Map(), roles: new Map() },
        createdTimestamp: Date.now(),
        ...patch,
      } as unknown as Message);
    };
    const batch = async (count = 5, patch?: Record<string, unknown>) => {
      for (let i = 0; i < count; i++) offer(patch);
      await Promise.all(setting.mock.results.map((r) => r.value));
    };
    return { offer, batch, runtime, random, evaluate, send, has, discord };
  };

  it('defaults off, ignores direct traffic and requires five distinct messages from two humans', async () => {
    const { batch, random, evaluate } = await setup();
    expect(await store.enabled(guildId, channelId)).toBe(false);
    await batch();
    await store.set(guildId, channelId, true);
    expect(await replica().enabled(guildId, channelId)).toBe(true);
    expect(await store.enabled('other', channelId)).toBe(false);
    for (const patch of [
      { author: { bot: true } },
      { webhookId: 'hook' },
      { system: true },
      { type: MessageType.Reply },
      { inGuild: () => false },
      { channel: { type: ChannelType.DM } },
      { content: 'Jolanka, ahoj!' },
      { content: '<@123> ping' },
      { content: 'https://example.com' },
      { content: '@everyone' },
      { createdTimestamp: Date.now() - 15 * minute },
      { id: 'duplicate', author: { id: 'one' } },
    ])
      await batch(5, patch);
    await batch(5, { author: { id: 'one' } });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(evaluate).not.toHaveBeenCalled();
    expect(random).toHaveBeenCalledTimes(1);
    expect(await db.collection('proactiveWindows').countDocuments()).toBe(0);
    await vi.advanceTimersByTimeAsync(15 * minute);
    await batch(4);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(random).toHaveBeenCalledTimes(1);
  });

  it('waits for quiet, minimizes the latest twelve in order, and sends once without mentions', async () => {
    await store.set(guildId, channelId, true);
    const { batch, send, evaluate, random, discord } = await setup();
    await batch();
    await vi.advanceTimersByTimeAsync(19_998);
    expect(evaluate).not.toHaveBeenCalled();
    random.mockReturnValueOnce(0.8);
    await batch(8);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(evaluate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(evaluate).toHaveBeenCalledWith(
      { guildId, channelId, userId: 'bot' },
      JSON.stringify(Array.from({ length: 12 }, (_, i) => `Bavíme sa o hre ${i + 2}`)),
      expect.any(AbortSignal),
      1_000_000,
    );
    expect(discord.channels.fetch).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith({
      content: reply.content,
      allowedMentions: { parse: [], repliedUser: false },
      flags: MessageFlags.SuppressEmbeds,
      nonce: 'msg-13',
      enforceNonce: true,
    });
    const records = await Promise.all((await db.collections()).map((c) => c.find().toArray()));
    expect(JSON.stringify(records)).not.toMatch(
      /Bavíme|Skúste|human-|msg-|guild-private|channel-private/,
    );
    expect(await db.collection('proactiveWindows').indexes()).toContainEqual(
      expect.objectContaining({ expireAfterSeconds: 0 }),
    );
  });

  it('consumes a missed draw, and vetoes a sensitive conversation for the whole window', async () => {
    await store.set(guildId, channelId, true);
    const { batch, offer, random, evaluate } = await setup();
    random.mockReturnValueOnce(0).mockReturnValueOnce(0.25);
    await batch();
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(random).toHaveBeenCalledTimes(2));
    await batch(4);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(random).toHaveBeenCalledTimes(2);
    offer({ content: 'Mám úzkosť a depresie' });
    await batch(6);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(random).toHaveBeenCalledTimes(2);
    expect(evaluate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15 * minute);
    await batch();
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(evaluate).toHaveBeenCalledOnce());
  });

  it.each([
    'opt-out',
    'reconfigured',
    'permission',
    'new message',
    'ping',
    'link',
    'abstain',
    'shutdown',
  ])('does not publish after %s and accounts for the evaluation', async (reason) => {
    await store.set(guildId, channelId, true);
    const { batch, offer, runtime, evaluate, send, has } = await setup();
    let finish!: (result: Awaited<ReturnType<Evaluate>>) => void;
    evaluate.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await batch();
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(evaluate).toHaveBeenCalledOnce());
    if (reason === 'opt-out' || reason === 'reconfigured')
      await replica().set(guildId, channelId, reason === 'reconfigured');
    if (reason === 'permission') has.mockReturnValue(false);
    if (reason === 'new message') offer();
    const shutdown = reason === 'shutdown' ? runtime.shutdown() : undefined;
    if (shutdown) expect(evaluate.mock.calls[0]![2].aborted).toBe(true);
    finish({
      ...reply,
      content:
        reason === 'ping'
          ? '@everyone'
          : reason === 'link'
            ? 'click https://example.com'
            : reason === 'abstain'
              ? null
              : reply.content,
    });
    await vi.waitFor(async () =>
      expect(await db.collection('proactiveGuilds').findOne()).toMatchObject({
        spent: 100,
        day: { evaluations: 1, sent: 0 },
      }),
    );
    await shutdown;
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a stale opt-in before evaluation and checks permissions even on the first turn', async () => {
    await store.set(guildId, channelId, true);
    const { batch, has, evaluate, runtime } = await setup();
    await batch();
    await store.set(guildId, channelId, false);
    await vi.advanceTimersByTimeAsync(20_000);
    await batch(0);
    expect(has).not.toHaveBeenCalled();
    expect(await db.collection('proactiveWindows').countDocuments()).toBe(0);
    await store.set(guildId, channelId, true);
    has.mockReturnValue(false);
    await batch();
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.waitFor(() => expect(has).toHaveBeenCalledOnce());
    await runtime.shutdown();
    expect(evaluate).not.toHaveBeenCalled();
  });

  const reserve = async (channel = channelId) => {
    const other = replica();
    const setting = await other.setting(guildId, channel);
    return other.reserve(guildId, channel, setting!.version);
  };
  it('allows only one draw and one concurrent reservation; never refunds an uncertain bill', async () => {
    await store.set(guildId, channelId, true);
    await store.set(guildId, 'other', true);
    const now = Date.now();
    const draws = await Promise.all(
      Array.from({ length: 8 }, () => replica().claimWindow(channelId, now, now + 5)),
    );
    expect(draws.filter(Boolean)).toHaveLength(1);
    expect(await store.claimWindow(channelId, now + 4, now + 9)).toBe(false);
    expect(await store.claimWindow(channelId, now + 6, now + 12)).toBe(true);
    const claims = await Promise.all([reserve(), reserve('other'), reserve()]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claim = claims.find(Boolean)!;
    await claim.finish(999_900, false);
    const last = (await reserve())!;
    expect(last.remaining).toBe(100);
    expect(await claim.finish(0, true)).toBe(false);
    await expect(last.finish(101, true)).rejects.toThrow('usage');
    expect(await reserve('other')).toBeNull();
    vi.setSystemTime(new Date('2030-02-01T01:00:00Z'));
    expect((await reserve())!.remaining).toBe(1_000_000);
  });

  it('enforces cooldown across reconfiguration and five attempts across channels per UTC day', async () => {
    await expect(store.set(guildId, channelId, true, { dailyLimit: 6 })).rejects.toThrow(
      'settings',
    );
    await store.set(guildId, channelId, true);
    expect(await (await reserve())!.finish(1, true)).toBe(true);
    await store.set(guildId, channelId, false);
    await store.set(guildId, channelId, true, { cooldownMinutes: 15, dailyLimit: 2 });
    vi.advanceTimersByTime(45 * minute - 1);
    expect(await reserve()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(await (await reserve())!.finish(1, true)).toBe(true);
    vi.advanceTimersByTime(15 * minute);
    expect(await reserve()).toBeNull();
    for (const channel of ['b', 'c', 'd']) {
      await store.set(guildId, channel, true);
      expect(await (await reserve(channel))!.finish(1, true)).toBe(true);
    }
    vi.advanceTimersByTime(45 * minute);
    expect(await reserve('b')).toBeNull();
    vi.advanceTimersByTime(24 * 60 * minute);
    expect((await reserve('b'))!.remaining).toBe(999_995);
  });

  it('counts abstentions toward 30 evaluations and prevents sending across midnight', async () => {
    await store.set(guildId, channelId, true);
    for (let i = 0; i < 29; i++) await (await reserve())!.finish(1, false);
    const final = (await reserve())!;
    vi.advanceTimersByTime(24 * 60 * minute);
    expect(await final.finish(1, true)).toBe(false);
    for (let i = 0; i < 30; i++) await (await reserve())!.finish(1, false);
    expect(await reserve()).toBeNull();
  });
});
