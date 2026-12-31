import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { expect, it } from 'vitest';
import { createFileStore } from '../src/agent/files.js';

it('stores only the latest encrypted draft per conversation, owner, guild and channel until expiry', async () => {
  const server = await MongoMemoryServer.create();
  const client = new MongoClient(server.getUri());
  try {
    const db = (await client.connect()).db('file-revisions');
    const secret = 'test-deployment-secret';
    const d = { guildId: 'private-guild', channelId: 'private-channel', userId: 'private-owner' };
    const id = 'private-conversation';
    const now = new Date();
    const expiry = new Date(+now + 60_000);
    const first = { filename: 'sensitive.txt', content: 'personal data' };
    const second = { filename: 'sensitive.zip', files: [first] };
    expect(() => createFileStore(db, ' ')).toThrow();
    const store = createFileStore(db, secret);
    await store.initialize();
    const collection = db.collection('agentFiles');
    expect(await collection.indexes()).toContainEqual(
      expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
    );
    await store.save(d, id, [first], expiry);
    expect(await store.load(d, id, now)).toEqual([first]);
    await store.save(d, id, [second], expiry);
    const records = await collection.find().toArray();
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toMatch(/private-|sensitive|personal data/);
    const restarted = createFileStore(db, secret);
    await restarted.initialize();
    expect(await restarted.load(d, id, now)).toEqual([second]);
    expect(await restarted.load(d, id, expiry)).toBeNull();
    expect(await restarted.load(d, 'other', now)).toBeNull();
    for (const field of ['guildId', 'channelId', 'userId']) {
      expect(await restarted.load({ ...d, [field]: 'other' }, id, now)).toBeNull();
    }
    expect(await createFileStore(db, 'different').load(d, id, now)).toBeNull();
    await collection.updateOne({}, { $set: { expiresAt: new Date(+expiry + 1) } });
    await expect(restarted.load(d, id, now)).rejects.toThrow('authentication failed');
    await collection.updateOne({}, { $set: { expiresAt: expiry, 'draft.ciphertext': 'changed' } });
    await expect(restarted.load(d, id, now)).rejects.toThrow('authentication failed');
  } finally {
    await client.close();
    await server.stop();
  }
});
