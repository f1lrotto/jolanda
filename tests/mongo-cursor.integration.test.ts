import { setTimeout } from 'node:timers/promises';
import { MongoClient, MongoOperationTimeoutError, type Document } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

describe('MongoDB cursor timeouts', () => {
  let replicaSet: MongoMemoryReplSet, client: MongoClient;
  const commands: Document[] = [];

  beforeAll(async () => {
    replicaSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = await new MongoClient(replicaSet.getUri(), { monitorCommands: true }).connect();
    client.on('commandStarted', ({ command }) => commands.push(command));
  });
  beforeEach(() => commands.splice(0));
  afterAll(async () => {
    await client.close();
    await replicaSet.stop();
  });

  it('does not send maxTimeMS on getMore within a timed transaction', async () => {
    const collection = client.db('cursor-timeout').collection('documents');
    await collection.insertMany(Array.from({ length: 150 }, (_, value) => ({ value })));
    const session = client.startSession();

    const documents = await session.withTransaction(
      () => collection.find({}, { session }).toArray(),
      { timeoutMS: 5_000 },
    );
    await session.endSession();

    expect(documents).toHaveLength(150);
    const getMores = commands.filter(({ getMore }) => getMore != null);
    expect(getMores.length).toBeGreaterThan(0);
    expect(getMores.every((command) => !Object.hasOwn(command, 'maxTimeMS'))).toBe(true);
  });

  it('still enforces the transaction timeout', async () => {
    const collection = client.db('transaction-timeout').collection('documents');
    const session = client.startSession();

    await expect(
      session.withTransaction(
        async () => {
          await setTimeout(20);
          await collection.insertOne({ value: 1 }, { session });
        },
        { timeoutMS: 1 },
      ),
    ).rejects.toBeInstanceOf(MongoOperationTimeoutError);
    await session.endSession();
  });

  it('preserves maxAwaitTimeMS for tailable awaitData cursors', async () => {
    const database = client.db('tailable-timeout');
    await database.createCollection('events', { capped: true, size: 1_024 * 1_024 });
    const collection = database.collection('events');
    await collection.insertOne({ value: 1 });
    const cursor = collection.find(
      {},
      { awaitData: true, batchSize: 1, maxAwaitTimeMS: 50, tailable: true },
    );

    expect(await cursor.next()).toMatchObject({ value: 1 });
    expect(await cursor.tryNext()).toBeNull();
    await cursor.close();

    expect(commands.find(({ getMore }) => getMore != null)?.maxTimeMS).toBe(50);
  });
});
