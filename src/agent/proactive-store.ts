import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { mongoOperationOptions } from '../mongo-context.js';
import { isDuplicateKey } from '../mongo-helpers.js';
import { createIdentifierProtector } from '../security.js';

export const windowMs = 15 * 60_000;
const monthlyLimit = 1_000_000;
const interventionLimit = 5;

type Channel = {
  version: string;
  since: number;
  cooldownMinutes: number;
  dailyLimit: number;
};
type Guild = {
  _id: string;
  revision: number;
  channels?: Record<string, Channel>;
  cooldowns?: Record<string, number>;
  day?: { date: string; evaluations: number; sent: number; channels: Record<string, number> };
  month?: string;
  spent?: number;
  reservation?: string;
};

export const createProactiveStore = (db: Db, secret: string) => {
  if (!secret.trim()) throw new Error('Proactive sampling requires a deployment secret');
  const protect = createIdentifierProtector(secret);
  const guildKey = (id: string) => protect(`proactive:guild:${id}`);
  const channelKey = (id: string) => protect(`proactive:channel:${id}`);
  const guilds = db.collection<Guild>('proactiveGuilds');
  const windows = db.collection<{ _id: string; expiresAt: Date }>('proactiveWindows');
  const setting = async (guildId: string, channelId: string) => {
    const key = channelKey(channelId);
    const guild = await guilds.findOne(
      { _id: guildKey(guildId) },
      { projection: { [`channels.${key}`]: 1 }, ...mongoOperationOptions },
    );
    return guild?.channels?.[key];
  };

  return {
    initialize: async () => {
      await windows.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    },
    set: async (
      guildId: string,
      channelId: string,
      enabled: boolean,
      {
        cooldownMinutes = 45,
        dailyLimit = interventionLimit,
      }: { cooldownMinutes?: number; dailyLimit?: number } = {},
    ) => {
      if (
        !guildId ||
        !channelId ||
        !Number.isSafeInteger(cooldownMinutes) ||
        cooldownMinutes < 15 ||
        cooldownMinutes > 1440 ||
        !Number.isSafeInteger(dailyLimit) ||
        dailyLimit < 1 ||
        dailyLimit > interventionLimit
      )
        throw new Error('Invalid proactive channel settings');
      const path = `channels.${channelKey(channelId)}`;
      const config: Channel = {
        version: randomUUID(),
        since: Date.now(),
        cooldownMinutes,
        dailyLimit,
      };
      await guilds.updateOne(
        { _id: guildKey(guildId) },
        {
          $inc: { revision: 1 },
          ...(enabled ? { $set: { [path]: config } } : { $unset: { [path]: '' } }),
        },
        { upsert: true, ...mongoOperationOptions },
      );
    },
    setting,
    enabled: async (guildId: string, channelId: string) =>
      Boolean(await setting(guildId, channelId)),

    // A single draw across gateway replicas. Only a short-lived high-water mark, not a
    // message ID, participant ID or transcript, reaches MongoDB.
    claimWindow: async (channelId: string, first: number, last: number) => {
      try {
        await windows.updateOne(
          { _id: channelKey(channelId), expiresAt: { $lt: new Date(first + windowMs) } },
          { $set: { expiresAt: new Date(last + windowMs) } },
          { upsert: true, ...mongoOperationOptions },
        );
        return true;
      } catch (error) {
        if (isDuplicateKey(error)) return false;
        throw error;
      }
    },

    // One document is the serialization boundary for all channels of a server. A lost
    // revision race skips this optional turn rather than queuing it behind another one.
    reserve: async (guildId: string, channelId: string, version: string) => {
      const _id = guildKey(guildId);
      const key = channelKey(channelId);
      const guild = await guilds.findOne({ _id }, mongoOperationOptions);
      const channel = guild?.channels?.[key];
      const now = Date.now();
      const date = new Date(now).toISOString().slice(0, 10);
      const month = date.slice(0, 7);
      if (
        !guild ||
        channel?.version !== version ||
        (guild.cooldowns?.[key] ?? 0) > now ||
        (guild.day && guild.day.date > date)
      )
        return null;
      const day =
        guild.day?.date === date ? guild.day : { date, evaluations: 0, sent: 0, channels: {} };
      const spent = guild.month === month ? (guild.spent ?? 0) : 0;
      if (
        spent >= monthlyLimit ||
        day.evaluations >= 30 ||
        day.sent >= interventionLimit ||
        (day.channels[key] ?? 0) >= channel.dailyLimit
      )
        return null;

      // The evaluator authorizes against the normal budget as well. Reserve the whole
      // remainder here: a crash or unknown bill must never make it spendable twice.
      const reservation = randomUUID();
      day.evaluations++;
      const result = await guilds.updateOne(
        { _id, revision: guild.revision },
        { $inc: { revision: 1 }, $set: { day, month, spent: monthlyLimit, reservation } },
        mongoOperationOptions,
      );
      if (!result.matchedCount) return null;
      return {
        remaining: monthlyLimit - spent,
        finish: async (cost: number, send: boolean) => {
          if (!Number.isSafeInteger(cost) || cost < 0 || cost > monthlyLimit - spent)
            throw new Error('Invalid proactive usage');
          const now = Date.now();
          if (send && new Date(now).toISOString().startsWith(date)) {
            const claimed = await guilds.updateOne(
              { _id, reservation, [`channels.${key}.version`]: version },
              {
                $set: {
                  spent: spent + cost,
                  [`cooldowns.${key}`]: now + channel.cooldownMinutes * 60_000,
                },
                $inc: { revision: 1, 'day.sent': 1, [`day.channels.${key}`]: 1 },
                $unset: { reservation: '' },
              },
              mongoOperationOptions,
            );
            if (claimed.matchedCount) return true;
          }
          await guilds.updateOne(
            { _id, reservation },
            { $inc: { revision: 1 }, $set: { spent: spent + cost }, $unset: { reservation: '' } },
            mongoOperationOptions,
          );
          return false;
        },
      };
    },
  };
};
