import { TABLE_RESOURCES } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { MongoDBStore, type ConnectorHandler } from '@mastra/mongodb';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { minimizeDiscordContent } from '../discord-text.js';
import { mongoOperationOptions } from '../mongo-context.js';
import { isDuplicateKey } from '../mongo-helpers.js';
import type { ReminderDestination } from '../reminders.js';
import { createIdentifierProtector } from '../security.js';

// Seven full "key: value" lines fit in one Discord message (1,980 UTF-16 units).
export const memoryLimits = {
  maximumEntries: 7,
  maximumKeyCharacters: 40,
  maximumValueCharacters: 240,
} as const;

type Scope = 'personal' | 'server';
const keySchema = z
  .string()
  .trim()
  .normalize()
  .toLowerCase()
  .max(memoryLimits.maximumKeyCharacters)
  .regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]*$/u)
  .refine((key) => minimizeDiscordContent(key) === key);
const valueSchema = z
  .string()
  .trim()
  .min(1)
  .max(memoryLimits.maximumValueCharacters)
  .regex(/^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]+$/u)
  .transform(minimizeDiscordContent)
  .pipe(z.string().max(memoryLimits.maximumValueCharacters));
const entriesSchema = z
  .array(z.object({ key: keySchema, value: valueSchema }))
  .max(memoryLimits.maximumEntries);

export const createMemories = (db: Db, secret: string) => {
  if (!secret.trim()) throw new Error('Memory requires a deployment secret');
  const protect = createIdentifierProtector(secret);
  const resourceId = ({ guildId, userId }: ReminderDestination, scope: Scope) => {
    if (!guildId.trim() || !userId.trim() || (scope !== 'personal' && scope !== 'server'))
      throw new Error('Invalid memory destination');
    return protect(
      JSON.stringify(['jolanda/memory/v1', scope, guildId, scope === 'personal' ? userId : null]),
    );
  };

  // Only explicit resource working memory. No threads, message history or background extraction.
  const resources = db.collection('agent_memories', mongoOperationOptions);
  const memory = new Memory({
    storage: new MongoDBStore({
      id: 'jolanda-memory',
      disableInit: true,
      connectorHandler: {
        getCollection: async (name) => {
          if (name !== TABLE_RESOURCES) throw new Error('Unexpected memory collection');
          // Mastra depends on a different MongoDB 7.x minor with private client types.
          // Resource reads only use the shared findOne({ id }) API on our existing client.
          return resources as unknown as Awaited<ReturnType<ConnectorHandler['getCollection']>>;
        },
        close: async () => {}, // The caller owns the MongoClient.
      },
    }),
    options: {
      readOnly: true,
      lastMessages: false,
      semanticRecall: false,
      observationalMemory: false,
      workingMemory: { enabled: true, scope: 'resource' },
    },
  });

  const read = async (id: string) => {
    const previous = await memory.getWorkingMemory({ threadId: id, resourceId: id });
    const entries = previous === null ? [] : entriesSchema.parse(JSON.parse(previous));
    return { previous, entries };
  };

  // Mastra's MongoDB adapter replaces the entire string without an atomic merge. Compare
  // the exact snapshot on every write so another replica's edit cannot be overwritten.
  const edit = async (
    destination: ReminderDestination,
    scope: Scope,
    key: string,
    value: string | null,
    canManageServer: boolean,
  ) => {
    if (scope === 'server' && canManageServer !== true) return false;
    const parsed = keySchema.safeParse(key);
    if (!parsed.success) return false;
    const id = resourceId(destination, scope);
    for (let attempt = 0; attempt < 32; attempt++) {
      const { previous, entries } = await read(id);
      const index = entries.findIndex((entry) => entry.key === parsed.data);
      if (value === null) {
        if (index === -1) return false;
        entries.splice(index, 1);
      } else if (index === -1) {
        if (entries.length >= memoryLimits.maximumEntries) return false;
        entries.push({ key: parsed.data, value });
      } else {
        entries[index] = { key: parsed.data, value };
      }

      const filter = { id, workingMemory: previous };
      const updatedAt = new Date();
      const workingMemory = JSON.stringify(entries);
      if (previous === null) {
        try {
          await resources.insertOne({ id, workingMemory, createdAt: updatedAt, updatedAt });
          return true;
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
        }
      } else if (!entries.length) {
        if ((await resources.deleteOne(filter)).deletedCount) return true;
      } else {
        const result = await resources.updateOne(filter, { $set: { workingMemory, updatedAt } });
        if (result.matchedCount) return true;
      }
    }
    throw new Error('Memory edit contention limit exceeded');
  };

  return {
    initialize: async () => {
      await resources.createIndex({ id: 1 }, { unique: true });
    },
    list: async (destination: ReminderDestination, scope: Scope) =>
      (await read(resourceId(destination, scope))).entries,
    set: async (
      destination: ReminderDestination,
      scope: Scope,
      key: string,
      value: string,
      canManageServer: boolean,
    ) => {
      const parsed = valueSchema.safeParse(value);
      return parsed.success && edit(destination, scope, key, parsed.data, canManageServer);
    },
    remove: (
      destination: ReminderDestination,
      scope: Scope,
      key: string,
      canManageServer: boolean,
    ) => edit(destination, scope, key, null, canManageServer),
  };
};
