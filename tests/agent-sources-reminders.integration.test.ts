import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMongoReminders } from '../src/mongo-reminders.js';
import { createIndexes, getCollections, type Collections } from '../src/mongo-schema.js';
import { reminderLimits, type ReminderStore } from '../src/reminders.js';

describe('same-channel reminder management in MongoDB', () => {
  const destination = { guildId: 'guild', channelId: 'channel', userId: 'user' };
  const now = new Date();
  const dueAt = new Date(+now + 120_000);
  let mongo: MongoMemoryServer, client: MongoClient, collections: Collections, store: ReminderStore;
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    client = await new MongoClient(mongo.getUri()).connect();
    collections = getCollections(client.db());
    await createIndexes(collections);
    store = createMongoReminders(
      { client, collections, protectIdentifier: String, logger: pino({ enabled: false }) },
      { secret: 'ephemeral-reminder-test', now: () => dueAt },
    );
  });
  beforeEach(async () => {
    await collections.reminders.deleteMany({});
  });
  afterAll(async () => {
    await client.close();
    await mongo.stop();
  });
  const create = async (text = 'Invoice', time = dueAt) => {
    const row = await store.create({ destination, text, dueAt: time, now });
    if (row === 'limit_reached') throw new Error('Unexpected limit');
    return row;
  };

  it('never lists, edits or cancels another member, channel or guild’s reminder', async () => {
    const row = await create();
    for (const key of ['userId', 'channelId', 'guildId']) {
      const other = { ...destination, [key]: 'other' };
      expect(await store.listInChannel(other, now)).toEqual([]);
      expect(await store.changeInChannel(other, row.id, { text: 'overwrite' }, now)).toBe(false);
      expect(await store.changeInChannel(other, row.id, 'cancel', now)).toBe(false);
    }
    const earlier = await create('First', new Date(+now + 60_000));
    expect(await store.listInChannel(destination, now)).toEqual([earlier, row]);
    expect(await store.changeInChannel(destination, row.id, 'cancel', now)).toBe(true);
    expect(await store.changeInChannel(destination, row.id, 'cancel', now)).toBe(false);
    expect(await store.listInChannel(destination, now)).toEqual([earlier]);
    expect(
      (await collections.reminders.findOne({ publicId: row.id }))?.destination,
    ).toBeUndefined();
  });

  it('checks the resulting reminder at confirmation and moves the TTL with its due time', async () => {
    const row = await create();
    const confirm = new Date(+now + 60_001);
    for (const change of [
      {},
      { text: '  \u200b ' },
      { text: 'a'.repeat(281) },
      { text: 'too close' },
      { dueAt: new Date(NaN) },
      { dueAt },
      { dueAt: new Date(+confirm + reminderLimits.maximumHorizonMs + 1) },
    ]) {
      expect(await store.changeInChannel(destination, row.id, change, confirm)).toBe(false);
    }
    expect(await store.changeInChannel(destination, 'bogus', 'cancel', confirm)).toBe(false);
    expect(await store.listInChannel(destination, confirm)).toEqual([row]);
    const moved = new Date(+confirm + reminderLimits.maximumHorizonMs);
    expect(await store.changeInChannel(destination, row.id, { dueAt: moved }, confirm)).toBe(true);
    expect(
      await store.changeInChannel(destination, row.id, { text: '  Pay\n invoice ' }, confirm),
    ).toBe(true);
    expect(await store.claimDue(dueAt)).toBeNull();
    const expires = new Date(+moved + reminderLimits.receiptMs);
    expect(await collections.reminders.findOne()).toMatchObject({
      text: 'Pay invoice',
      dueAt: moved,
      expiresAt: expires,
    });
    expect(await store.listInChannel(destination, expires)).toEqual([]);
    expect(
      await store.changeInChannel(
        destination,
        row.id,
        { dueAt: new Date(+expires + 60_000) },
        expires,
      ),
    ).toBe(false);
    expect(await store.changeInChannel(destination, row.id, 'cancel', expires)).toBe(false);
  });

  it('does not overwrite a concurrent reschedule that wins after validation reads', async () => {
    const { id } = await create();
    const moved = new Date(+dueAt + 60_000);
    const original = collections.reminders.findOne.bind(collections.reminders);
    vi.spyOn(collections.reminders, 'findOne').mockImplementationOnce(async () => {
      const before = await original({ publicId: id });
      expect(await store.changeInChannel(destination, id, { dueAt: moved }, now)).toBe(true);
      return before;
    });
    expect(await store.changeInChannel(destination, id, { text: 'stale edit' }, now)).toBe(false);
    expect(await store.listInChannel(destination, now)).toMatchObject([
      { text: 'Invoice', dueAt: moved },
    ]);
  });

  it('allows cancellation through claim but not through send, and never edits a worker snapshot', async () => {
    for (const sending of [false, true]) {
      const { id } = await create();
      const claim = (await store.claimDue(dueAt))!;
      if (sending) expect(await store.beginSend(claim)).toEqual(destination);
      expect(
        await store.changeInChannel(destination, id, { dueAt: new Date(+dueAt + 60_000) }, dueAt),
      ).toBe(false);
      expect(await store.changeInChannel(destination, id, 'cancel', dueAt)).toBe(!sending);
      if (!sending) expect(await store.beginSend(claim)).toBeNull();
    }
  });
});
