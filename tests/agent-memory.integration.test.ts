import { randomUUID } from 'node:crypto';
import { MongoClient, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMemories, memoryLimits } from '../src/agent/memory.js';

const secret = 'disposable-test-data-protection-secret';
const owner = { guildId: 'raw-guild', userId: 'raw-owner', channelId: 'raw-channel' };
const peer = { ...owner, userId: 'raw-peer' };
const elsewhere = { ...owner, guildId: 'raw-other-guild' };

describe('explicit agent memory on disposable MongoDB', () => {
  let server: MongoMemoryServer;
  let client: MongoClient;
  let db: Db;
  let memory: ReturnType<typeof createMemories>;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri());
  });
  beforeEach(async () => {
    db = client.db(randomUUID());
    memory = createMemories(db, secret);
    await memory.initialize();
  });
  afterAll(async () => {
    await client.close();
    await server.stop();
  });

  it('isolates personal entries by member and guild, shares server entries and gates changes', async () => {
    expect(await memory.list(owner, 'personal')).toEqual([]);
    expect(await memory.set(peer, 'server', 'drink', 'juice', false)).toBe(false);
    expect(await db.collection('agent_memories').countDocuments()).toBe(0);

    expect(await memory.set(owner, 'personal', 'drink', 'coffee', false)).toBe(true);
    expect(await memory.set(owner, 'server', 'drink', 'tea', true)).toBe(true);
    expect(await memory.set(peer, 'server', 'drink', 'juice', false)).toBe(false);
    expect(await memory.remove(peer, 'server', 'drink', false)).toBe(false);
    expect(await memory.remove(peer, 'personal', 'drink', true)).toBe(false);
    expect(await memory.list(peer, 'personal')).toEqual([]);
    expect(await memory.list(elsewhere, 'personal')).toEqual([]);
    expect(await memory.list(elsewhere, 'server')).toEqual([]);
    expect(await memory.list({ ...owner, channelId: 'another-channel' }, 'personal')).toEqual([
      { key: 'drink', value: 'coffee' },
    ]);
    expect(await memory.list(peer, 'server')).toEqual([{ key: 'drink', value: 'tea' }]);
    expect(await createMemories(db, 'different-secret').list(owner, 'personal')).toEqual([]);

    const rows = await db.collection('agent_memories').find().toArray();
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/raw-|disposable-test/);
    expect(await db.listCollections({}, { nameOnly: true }).toArray()).toEqual([
      { name: 'agent_memories', type: 'collection' },
    ]);
    expect(await memory.remove(peer, 'server', 'drink', true)).toBe(true);
    expect(await memory.list(owner, 'server')).toEqual([]);
  });

  it('retains explicit edits across fresh clients and erases the final resource on removal', async () => {
    expect(await memory.set(owner, 'personal', ' JAZYK ', 'English', false)).toBe(true);
    expect(await memory.set(owner, 'personal', 'jazyk', ' slovenčina ', false)).toBe(true);
    const fresh = await MongoClient.connect(server.getUri());
    try {
      const restarted = createMemories(fresh.db(db.databaseName), secret);
      await restarted.initialize();
      expect(await restarted.list(owner, 'personal')).toEqual([
        { key: 'jazyk', value: 'slovenčina' },
      ]);
      expect(await restarted.remove(owner, 'personal', 'Jazyk', false)).toBe(true);
      expect(await restarted.remove(owner, 'personal', 'jazyk', false)).toBe(false);
    } finally {
      await fresh.close();
    }
    expect(await memory.list(owner, 'personal')).toEqual([]);
    expect(await db.collection('agent_memories').countDocuments()).toBe(0);
  });

  it('validates inputs without truncating, writing or clearing existing data', async () => {
    expect(() => createMemories(db, '  ')).toThrow(/secret/);
    await expect(memory.list({ ...owner, guildId: '' }, 'personal')).rejects.toThrow(/destination/);
    const key = 'ž'.repeat(memoryLimits.maximumKeyCharacters);
    const value = 'v'.repeat(memoryLimits.maximumValueCharacters);
    expect(await memory.set(owner, 'personal', key, value, false)).toBe(true);
    for (const invalid of ['', ' ', '$set', 'x.y', 'x\ny', `${key}x`]) {
      expect(await memory.set(owner, 'personal', invalid, value, false)).toBe(false);
      expect(await memory.remove(owner, 'personal', invalid, false)).toBe(false);
    }
    for (const invalid of ['', ' ', 'a\nb', 'a\0b', 'a\u202eb', `${value}x`]) {
      expect(await memory.set(owner, 'personal', key, invalid, false)).toBe(false);
    }
    expect(await memory.list(owner, 'personal')).toEqual([{ key, value }]);
  });

  it('keeps raw Discord identifiers out of submitted keys and values', async () => {
    const id = '123456789012345678';
    expect(await memory.set(owner, 'personal', id, 'member', false)).toBe(false);
    expect(await memory.set(owner, 'personal', 'contact', `<@${id}> in <#${id}>`, false)).toBe(
      true,
    );
    expect(await memory.list(owner, 'personal')).toEqual([
      { key: 'contact', value: '@participant in #channel' },
    ]);
    expect(JSON.stringify(await db.collection('agent_memories').find().toArray())).not.toContain(
      id,
    );
  });

  it('enforces the cap across concurrent first writes and allows replacement when full', async () => {
    const other = createMemories(db, secret);
    await other.initialize();
    const requests = Array.from({ length: memoryLimits.maximumEntries * 2 }, (_, i) => ({
      key: `key-${i}`,
      value: `value-${i}`,
    }));
    const results = await Promise.all(
      requests.map(({ key, value }, i) =>
        (i % 2 ? memory : other).set(owner, 'personal', key, value, false),
      ),
    );
    const saved = requests.filter((_, i) => results[i]);
    expect(saved).toHaveLength(memoryLimits.maximumEntries);
    expect(await memory.list(owner, 'personal')).toHaveLength(saved.length);
    expect(await memory.list(owner, 'personal')).toEqual(expect.arrayContaining(saved));
    const key = saved[0]!.key;
    expect(await other.set(owner, 'personal', key, 'changed', false)).toBe(true);
    expect(await memory.list(owner, 'personal')).toContainEqual({ key, value: 'changed' });
    expect(await memory.remove(owner, 'personal', key, false)).toBe(true);
    expect(await other.set(owner, 'personal', 'new', 'value', false)).toBe(true);
  });

  it('does not resurrect a deleted key or lose a competing insert during last-key removal', async () => {
    const other = createMemories(db, secret);
    await other.initialize();
    await memory.set(owner, 'server', 'before', 'old', true);
    const results = await Promise.all([
      memory.remove(owner, 'server', 'before', true),
      other.remove(peer, 'server', 'before', true),
      other.set(peer, 'server', 'after', 'new', true),
    ]);
    expect(results.slice(0, 2).filter(Boolean)).toHaveLength(1);
    expect(results[2]).toBe(true);
    expect(await memory.list(owner, 'server')).toEqual([{ key: 'after', value: 'new' }]);
  });
});
