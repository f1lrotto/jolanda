import { randomBytes, randomUUID } from 'node:crypto';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import type { Db } from 'mongodb';
import type { Logger } from 'pino';
import { z } from 'zod';
import { zonedDateTime } from '../clock.js';
import { createDestinationCipher, type EncryptedDestination } from '../crypto/destination.js';
import type { DiscordPublishResult } from '../discord-publisher.js';
import type { Locale } from '../i18n/index.js';
import { requestLeaseMs } from '../limits.js';
import { mongoOperationOptions as options } from '../mongo-context.js';
import { isDuplicateKey } from '../mongo-helpers.js';
import type { ReminderDestination } from '../reminders.js';
import { createScheduledRuntime } from '../scheduling/runtime.js';
import { localWallClockInstant } from '../scheduling/slots.js';

const hour = 3_600_000;
const day = 24 * hour;
const timeZone = 'Europe/Bratislava';
// High-reasoning Grok checks reserve about $4.77 at 6,000 prompt characters.
// This ceiling is additional to, not a substitute for, normal guild authorization.
const reservation = 5_000_000;
const taskBudget = 3 * reservation;
const maximumWatches = 5;
const isWeekend = (date: Date) =>
  [0, 6].includes(new Date(`${zonedDateTime(date, timeZone).localDateTime}Z`).getUTCDay());

export const watchSchema = z
  .strictObject({
    objective: z.string().trim().min(1).max(280),
    mode: z.enum(['once', 'monitor', 'digest', 'weather', 'commute', 'briefing']),
    weekdaysOnly: z.boolean().optional(),
    delayAboveMinutes: z.int().min(0).max(1440).optional(),
    returnHome: z.boolean().optional(),
    firstAt: z.iso.datetime({ offset: true }).max(40),
    intervalHours: z.int().min(1).max(168),
    days: z.int().min(1).max(90),
    weather: z
      .strictObject({
        city: z.string().trim().min(1).max(100),
        condition: z.enum(['snow', 'rain', 'above', 'below']),
        temperature: z.number().min(-100).max(70).optional(),
      })
      .optional(),
  })
  .refine(({ mode, intervalHours, weekdaysOnly, delayAboveMinutes, returnHome }) => {
    if (mode !== 'commute' && (delayAboveMinutes !== undefined || returnHome)) return false;
    if (weekdaysOnly && (intervalHours !== 24 || mode === 'once')) return false;
    return (mode !== 'commute' && mode !== 'briefing') || intervalHours === 24;
  }, 'Commutes, personal briefings and weekday checks run daily. Only commutes support a delay threshold or return trip.')
  .refine(({ mode, weather }) => {
    if (mode !== 'weather') return !weather;
    if (!weather) return false;
    return (
      (weather.condition === 'above' || weather.condition === 'below') ===
      (weather.temperature !== undefined)
    );
  }, 'Weather tasks need a city and a threshold only for above/below');

export type WatchSpec = z.infer<typeof watchSchema>;

export const routineLabel = (
  mode: 'commute' | 'briefing',
  locale: Locale,
  returnHome: boolean,
  delay?: number,
) => {
  const sk = locale === 'sk';
  if (mode === 'briefing')
    return sk
      ? 'DM · osobný prehľad · mesto, domov → práca (TomTom), pripomienky'
      : 'DM · personal briefing · city, home → work (TomTom), reminders';
  const route = sk
    ? returnHome
      ? 'práca → domov'
      : 'domov → práca'
    : returnHome
      ? 'work → home'
      : 'home → work';
  return `TomTom · ${route}${delay === undefined ? '' : ` · > ${delay} min`}`;
};

const evaluationSchema = z
  .object({
    decision: z.enum(['defer', 'wait', 'notify', 'finish', 'ask']),
    memory: z.string().max(4_000),
    content: z.string().trim().max(2_000),
    costMicrodollars: z.int().min(0),
  })
  .refine(
    ({ decision, content }) =>
      decision === 'defer' || decision === 'wait' || decision === 'finish' || content.length > 0,
  );

export type WatchEvaluation = z.infer<typeof evaluationSchema>;
type Evaluate = (
  destination: ReminderDestination,
  spec: WatchSpec,
  previous: string,
  signal: AbortSignal,
  remainingMicrodollars: number,
) => Promise<WatchEvaluation>;
type Publish = (
  destination: ReminderDestination & { routine?: 'briefing' | 'commute' },
  content: string,
  nonce: string,
  signal: AbortSignal,
) => Promise<DiscordPublishResult>;
type Watch = {
  _id: string;
  scope: string;
  slot: number;
  destination?: EncryptedDestination;
  spec: WatchSpec;
  status: 'active' | 'paused' | 'claimed' | 'sending' | 'uncertain' | 'failed';
  nextAt: Date;
  expiresAt: Date;
  memory: string;
  spent: number;
  failures: number;
  lease?: string;
  leaseUntil?: Date;
  pending?: { decision: WatchEvaluation['decision']; content: string; nonce: string };
};

// Anchor to the original schedule, not the time the last slow or missed tick completed.
const nextOccurrence = (spec: WatchSpec, now: Date) => {
  const first = new Date(spec.firstAt);
  const interval = spec.intervalHours * hour;
  const elapsed = Math.floor((+now - +first) / interval);
  if (spec.intervalHours % 24 !== 0) return new Date(+first + (elapsed + 1) * interval);
  const wall = new Date(`${zonedDateTime(first, timeZone).localDateTime}Z`);
  // On the autumn transition the next local slot can be one hour later than elapsed suggests.
  // Skip a nonexistent or ambiguous local time rather than moving all following slots.
  for (let n = Math.max(1, elapsed); n <= elapsed + 4; n++) {
    const candidate = new Date(+wall + n * interval);
    if (spec.weekdaysOnly && [0, 6].includes(candidate.getUTCDay())) continue;
    const slot = localWallClockInstant({
      date: candidate.toISOString().slice(0, 10),
      hour: wall.getUTCHours(),
      minute: wall.getUTCMinutes(),
      timeZone,
    });
    if (slot) {
      slot.setUTCSeconds(first.getUTCSeconds(), first.getUTCMilliseconds());
      if (+slot > +now) return slot;
    }
  }
  throw new Error('No valid watch slot');
};

export const firstOccurrence = (spec: WatchSpec) => {
  const first = new Date(spec.firstAt);
  return spec.weekdaysOnly && isWeekend(first) ? nextOccurrence(spec, first) : first;
};

const destinationSchema = z.object({
  guildId: z.string(),
  userId: z.string(),
  channelId: z.string(),
});
const claimSchema = z.object({ _id: z.string(), lease: z.string() });
type Claim = z.infer<typeof claimSchema>;
const release = { lease: '', leaseUntil: '' } as const;
const retire = { ...release, destination: '', pending: '', memory: '' } as const;
const held = (claim: Claim, now: Date) => ({
  ...claim,
  status: 'claimed' as const,
  leaseUntil: { $gt: now },
  expiresAt: { $gt: now },
});

export const createWatches = (db: Db, secret: string) => {
  if (!secret.trim()) throw new Error('Watches require a deployment secret');
  const tasks = db.collection<Watch>('agentWatches');
  const cipher = createDestinationCipher({
    secret,
    namespace: 'jolanda/watches/v1',
    aadDomain: 'jolanda/watches/destination',
    parse: (value) => destinationSchema.safeParse(value).data ?? null,
    reject: () => {
      throw new Error('Watch destination authentication failed');
    },
  });
  const scopeOf = (d: ReminderDestination) =>
    cipher.hash('scope', [d.guildId, d.userId, d.channelId]);
  const destinationOf = (task: Watch) =>
    cipher.decrypt(task.destination!, `${task._id}:${task.scope}`, 1);

  const stop = (claim: Claim, status: 'failed' | 'uncertain') =>
    tasks.updateOne(claim, { $set: { status }, $unset: retire }, options);
  const retry = async (task: Watch, claim: Claim, now: Date, retryAt?: Date) => {
    const nextAt = new Date(Math.max(+now + 60_000, +(retryAt ?? now)));
    if (task.failures >= 2 || nextAt >= task.expiresAt) return stop(claim, 'failed');
    return tasks.updateOne(
      claim,
      {
        $set: { status: 'active', nextAt },
        $inc: { failures: 1 },
        $unset: release,
      },
      options,
    );
  };
  const advance = async (
    task: Watch,
    claim: Claim,
    now: Date,
    decision: WatchEvaluation['decision'],
  ) => {
    const nextAt = decision === 'ask' ? now : nextOccurrence(task.spec, now);
    if (
      decision === 'finish' ||
      (decision !== 'ask' && task.spec.mode === 'once') ||
      nextAt >= task.expiresAt
    ) {
      await tasks.deleteOne(claim, options);
      return;
    }
    await tasks.updateOne(
      claim,
      {
        $set: {
          status: decision === 'ask' ? 'paused' : 'active',
          nextAt,
          failures: 0,
          memory: task.memory,
          spent: task.spent,
        },
        $unset: { ...release, pending: '' },
      },
      options,
    );
  };

  return {
    initialize: async () => {
      await Promise.all([
        tasks.createIndex({ scope: 1, slot: 1 }, { ...options, unique: true }),
        tasks.createIndex({ status: 1, nextAt: 1 }, options),
        tasks.createIndex({ expiresAt: 1 }, { ...options, expireAfterSeconds: 0 }),
      ]);
    },
    create: async (
      destination: ReminderDestination,
      spec: WatchSpec,
      now: Date,
    ): Promise<string | null> => {
      const parsed = watchSchema.safeParse(spec);
      if (!parsed.success) return null;
      const first = new Date(parsed.data.firstAt);
      // Allow the five minutes a confirmation can spend awaiting the member.
      if (!Number.isFinite(+first) || +first < +now - 300_000 || +first > +now + 30 * day)
        return null;
      const nextAt = firstOccurrence(parsed.data);
      const scope = scopeOf(destination);
      await tasks.deleteMany({ scope, expiresAt: { $lte: now } }, options);
      for (let slot = 0; slot < maximumWatches; slot++) {
        const id = randomBytes(5).toString('hex');
        try {
          await tasks.insertOne(
            {
              _id: id,
              scope,
              slot,
              destination: cipher.encrypt(destination, `${id}:${scope}`, 1),
              spec: parsed.data,
              status: 'active',
              nextAt,
              expiresAt: new Date(+nextAt + parsed.data.days * day),
              memory: '',
              spent: 0,
              failures: 0,
            },
            // Do not turn absent tool arguments (especially delay thresholds) into BSON null.
            { ...options, ignoreUndefined: true },
          );
          return id;
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
        }
      }
      return null;
    },
    list: async (destination: ReminderDestination, now: Date) => {
      const rows = await tasks
        .find({ scope: scopeOf(destination), expiresAt: { $gt: now } }, options)
        .sort({ nextAt: 1 })
        .toArray();
      return rows.map(({ _id: id, spec, status, nextAt, expiresAt }) => ({
        id,
        objective: spec.objective,
        mode: spec.mode,
        status,
        nextAt,
        expiresAt,
      }));
    },
    manage: async (
      destination: ReminderDestination,
      id: string,
      action: 'pause' | 'resume' | 'cancel',
      now: Date,
    ) => {
      if (typeof id !== 'string' || !/^[0-9a-f]{10}$/.test(id)) return false;
      const filter = { _id: id, scope: scopeOf(destination), expiresAt: { $gt: now } };
      // Once sending is durable it is too late to promise cancellation.
      if (action === 'cancel')
        return (
          (await tasks.deleteOne({ ...filter, status: { $ne: 'sending' } }, options))
            .deletedCount === 1
        );
      const result = await tasks.updateOne(
        { ...filter, status: action === 'pause' ? { $in: ['active', 'claimed'] } : 'paused' },
        { $set: { status: action === 'pause' ? 'paused' : 'active' }, $unset: release },
        options,
      );
      return result.modifiedCount === 1;
    },
    recover: (now: Date) =>
      tasks.updateMany(
        { status: 'sending', leaseUntil: { $lte: now } },
        { $set: { status: 'uncertain' }, $unset: retire },
        options,
      ),
    claim: async (now: Date): Promise<Claim | null> => {
      const lease = randomUUID();
      const task = await tasks.findOneAndUpdate(
        {
          nextAt: { $lte: now },
          expiresAt: { $gt: now },
          $or: [{ status: 'active' }, { status: 'claimed', leaseUntil: { $lte: now } }],
        },
        { $set: { status: 'claimed', lease, leaseUntil: new Date(+now + requestLeaseMs) } },
        { ...options, sort: { nextAt: 1 }, projection: { _id: 1 } },
      );
      return task && { _id: task._id, lease };
    },
    prepare: async (claim: Claim, now: () => Date, signal: AbortSignal, evaluate: Evaluate) => {
      const task = await tasks.findOne(held(claim, now()), options);
      if (!task || signal.aborted) return null;
      if (task.spec.weekdaysOnly && isWeekend(now())) {
        await advance(task, held(claim, now()), now(), 'wait');
        return null;
      }
      // A confirmed rejection or a crash before the send fence reuses the exact payload.
      if (task.pending) return claim;
      const routine = task.spec.mode === 'commute' || task.spec.mode === 'briefing';
      const remaining = routine ? 0 : Math.min(reservation, taskBudget - task.spent);
      if (!routine && remaining < 2_000_000) {
        await stop(held(claim, now()), 'failed');
        return null;
      }
      // Charge the worst case before evaluation. Even a crash, pause or lost lease cannot
      // reset the task budget. Refund only after a validated, fenced settlement.
      if (!routine) {
        const reserved = await tasks.updateOne(
          { ...held(claim, now()), spent: task.spent },
          { $inc: { spent: remaining } },
          options,
        );
        if (!reserved.modifiedCount || signal.aborted) return null;
      }
      let result: WatchEvaluation;
      try {
        const until = Math.min(+task.leaseUntil!, +task.expiresAt) - +now();
        if (until <= 0) return null;
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(until)]);
        result = evaluationSchema.parse(
          await evaluate(destinationOf(task), task.spec, task.memory, bounded, remaining),
        );
      } catch {
        const date = now();
        await retry(task, held(claim, date), date);
        return null;
      }
      const date = now();
      if (result.costMicrodollars > remaining) {
        await stop(held(claim, date), 'failed');
        return null;
      }
      const spent = task.spent + result.costMicrodollars;
      const { decision, content, memory } = result;
      // A busy gate or a disabled feature is not a completed check. In particular,
      // never consume a one-off just because its scheduled minute was unavailable.
      if (decision === 'defer') {
        await tasks.updateOne(
          held(claim, date),
          {
            $set: { status: 'active', nextAt: new Date(+date + 300_000), spent },
            $unset: release,
          },
          options,
        );
        return null;
      }
      if (decision === 'wait' || !content) {
        await advance({ ...task, memory, spent }, held(claim, date), date, decision);
        return null;
      }
      const pending = { decision, content, nonce: randomBytes(12).toString('hex') };
      const saved = await tasks.updateOne(
        held(claim, date),
        { $set: { pending, memory, spent, failures: 0 } },
        options,
      );
      return saved.modifiedCount ? claim : null;
    },
    deliver: async (claim: Claim, now: () => Date, signal: AbortSignal, publish: Publish) => {
      if (signal.aborted) return;
      const date = now();
      const task = await tasks.findOneAndUpdate(
        { ...held(claim, date), pending: { $exists: true } },
        { $set: { status: 'sending', leaseUntil: new Date(+date + requestLeaseMs) } },
        options,
      );
      if (!task?.pending) return;
      let result: DiscordPublishResult;
      try {
        const { content, nonce } = task.pending;
        const until = Math.min(+date + requestLeaseMs, +task.expiresAt) - +now();
        if (signal.aborted || until <= 0) result = { outcome: 'rejected' };
        else
          result = await publish(
            task.spec.mode === 'briefing' || task.spec.mode === 'commute'
              ? { ...destinationOf(task), routine: task.spec.mode }
              : destinationOf(task),
            content,
            nonce,
            AbortSignal.any([signal, AbortSignal.timeout(until)]),
          );
      } catch {
        result = { outcome: 'uncertain' };
      }
      switch (result.outcome) {
        case 'sent':
          return advance(task, claim, now(), task.pending.decision);
        case 'rejected':
          await retry(task, claim, now(), result.retryAt);
          return;
        case 'destination-unavailable':
          await stop(claim, 'failed');
          return;
        case 'uncertain':
          await stop(claim, 'uncertain');
          return;
      }
    },
  };
};

export const createWatchRuntime = (input: {
  watches: ReturnType<typeof createWatches>;
  logger: Logger;
  now?: () => Date;
  evaluate: Evaluate;
  publish: Publish;
}) => {
  const now = input.now ?? (() => new Date());
  const { watches } = input;
  return createScheduledRuntime({
    enabled: true,
    name: 'watches',
    logger: input.logger,
    tick: async (signal) => {
      await watches.recover(now());
      let claim = await watches.claim(now());
      if (!claim) return;
      // Mastra orchestrates each check and its optional delivery. Only opaque claim tokens
      // cross steps: Mongo, not a second snapshot/replay engine, owns durable side effects.
      const workflow = createWorkflow({
        id: 'watch-check',
        inputSchema: claimSchema,
        outputSchema: z.void(),
        retryConfig: { attempts: 0 },
        options: { shouldPersistSnapshot: () => false },
      })
        .then(
          createStep({
            id: 'evaluate',
            inputSchema: claimSchema,
            outputSchema: claimSchema.nullable(),
            execute: ({ inputData }) => watches.prepare(inputData, now, signal, input.evaluate),
          }),
        )
        .then(
          createStep({
            id: 'deliver',
            inputSchema: claimSchema.nullable(),
            outputSchema: z.void(),
            execute: async ({ inputData }) => {
              if (inputData) await watches.deliver(inputData, now, signal, input.publish);
            },
          }),
        )
        .commit();
      for (let count = 0; claim && !signal.aborted; count++) {
        const run = await workflow.createRun({ runId: claim.lease });
        const result = await run.start({ inputData: claim });
        if (result.status !== 'success') input.logger.warn({ event: 'watch_run_failed' });
        if (count >= 9 || signal.aborted) break;
        claim = await watches.claim(now());
      }
    },
  });
};
