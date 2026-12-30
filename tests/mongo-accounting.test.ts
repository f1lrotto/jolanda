import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createMongoAccounting } from '../src/mongo-accounting.js';
import type { MongoContext } from '../src/mongo-context.js';
import type { Usage } from '../src/types.js';

const deferred = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

const accountingWithScan = (scan: () => Promise<void>) => {
  const logger = pino({ enabled: false });
  const cursor = {
    limit: vi.fn(() => cursor),
    [Symbol.asyncIterator]: () => {
      let scanned = false;
      return {
        next: async () => {
          if (!scanned) {
            scanned = true;
            await scan();
          }
          return { done: true as const, value: undefined };
        },
      };
    },
  };
  const context = {
    client: {},
    collections: { requests: { find: vi.fn(() => cursor) } },
    protectIdentifier: (value: string) => value,
    logger,
  } as unknown as MongoContext;
  const accounting = createMongoAccounting(context, {
    monthlyLimitMicrodollars: 10_000_000,
    promptsPerMinute: 3,
    transcriptTtlMs: 60_000,
    instanceId: 'instance',
  });
  return { accounting, cursor, logger };
};

describe('Mongo reservation recovery control', () => {
  it('reports only the settlement result from the committed transaction retry', async () => {
    const request = {
      reservationMicrodollars: 200_000,
      dailyBucketId: 'day',
      monthlyBucketId: 'month',
    };
    const findOneAndUpdate = vi.fn().mockResolvedValueOnce(request).mockResolvedValueOnce(null);
    const updateOne = vi.fn(async () => ({ modifiedCount: 1 }));
    const session = {
      withTransaction: vi.fn(async (transaction: () => Promise<unknown>) => {
        await transaction();
        return transaction();
      }),
    };
    const context = {
      client: {
        withSession: (callback: (value: typeof session) => Promise<unknown>) => callback(session),
      },
      collections: {
        requests: { findOneAndUpdate },
        budgetBuckets: { updateOne },
      },
      protectIdentifier: (value: string) => value,
      logger: pino({ enabled: false }),
    } as unknown as MongoContext;
    const accounting = createMongoAccounting(context, {
      monthlyLimitMicrodollars: 10_000_000,
      promptsPerMinute: 3,
      transcriptTtlMs: 60_000,
      instanceId: 'instance',
    });
    const usage: Usage = {
      costMicrodollars: 120_000,
      promptTokens: 1,
      completionTokens: 1,
      reasoningTokens: 0,
      webSearchRequests: 0,
    };

    await expect(
      accounting.settleRequest({ requestId: 'request', usage, status: 'completed' }),
    ).resolves.toBe(false);
    expect(findOneAndUpdate).toHaveBeenCalledTimes(2);
  });

  it('rechecks expiry when a selected recovery candidate was renewed before settlement', async () => {
    const now = new Date('2026-09-20T12:00:00Z');
    const findOneAndUpdate = vi.fn(async () => null);
    const updateOne = vi.fn();
    const cursor = {
      limit: () => cursor,
      async *[Symbol.asyncIterator]() {
        yield { _id: 'request' };
      },
    };
    const session = {
      withTransaction: (transaction: () => Promise<unknown>) => transaction(),
    };
    const context = {
      client: {
        withSession: (callback: (value: typeof session) => Promise<unknown>) => callback(session),
      },
      collections: {
        requests: { find: () => cursor, findOneAndUpdate },
        budgetBuckets: { updateOne },
      },
      protectIdentifier: (value: string) => value,
      logger: pino({ enabled: false }),
    } as unknown as MongoContext;
    const accounting = createMongoAccounting(context, {
      monthlyLimitMicrodollars: 10_000_000,
      promptsPerMinute: 3,
      transcriptTtlMs: 60_000,
      instanceId: 'instance',
    });

    await accounting.recoverExpiredRequests(now);

    expect(findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ leaseExpiresAt: { $lte: now } }),
      expect.anything(),
      expect.anything(),
    );
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('shares one bounded sweep and waits for it during shutdown', async () => {
    const scan = deferred();
    const { accounting, cursor } = accountingWithScan(async () => {
      await scan.promise;
    });

    const first = accounting.recoverExpiredRequests();
    const overlapping = accounting.recoverExpiredRequests();
    let stopped = false;
    const stopping = accounting.stopRecovery().then(() => {
      stopped = true;
    });
    await Promise.resolve();

    expect(overlapping).toBe(first);
    expect(cursor.limit).toHaveBeenCalledOnce();
    expect(cursor.limit).toHaveBeenCalledWith(100);
    expect(stopped).toBe(false);

    scan.resolve();
    await Promise.all([first, stopping]);
    expect(stopped).toBe(true);
  });

  it('logs a rejected active sweep safely', async () => {
    const { accounting, logger } = accountingWithScan(async () => {
      throw new Error('private recovery detail');
    });
    const logError = vi.spyOn(logger, 'error');

    void accounting.recoverExpiredRequests();
    await accounting.stopRecovery();

    expect(logError).toHaveBeenCalledWith({
      event: 'reservation_recovery_drain_failed',
      error: { type: 'Error', message: 'Unexpected error' },
    });
  });
});
