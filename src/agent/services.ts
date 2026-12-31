import { randomBytes } from 'node:crypto';
import type { Db } from 'mongodb';
import { mongoOperationOptions } from '../mongo-context.js';
import type { ReminderDestination, ReminderStore } from '../reminders.js';
import { createFileStore } from './files.js';
import { createMemories } from './memory.js';
import { createProactiveStore } from './proactive.js';
import { createWatches, type WatchSpec } from './watches.js';

export const features = ['memory', 'watches', 'files', 'research', 'tools', 'images'] as const;
type Feature = (typeof features)[number];
export type Proposal =
  | { feature: 'memory'; scope: 'personal' | 'server'; key: string; value?: string }
  | { feature: 'watches'; spec: WatchSpec }
  | { feature: 'watches'; id: string; action: 'pause' | 'resume' | 'cancel' }
  | { feature: 'tools'; id: string; action: 'cancel' | 'edit'; text?: string; instant?: string };

export const createAgentServices = (
  db: Db,
  secret: string,
  protect: (identifier: string) => string,
) => {
  const memory = createMemories(db, secret);
  const watches = createWatches(db, secret);
  const files = createFileStore(db, secret);
  const social = createProactiveStore(db, secret);
  const settings = db.collection<{ _id: string; disabled: Feature[] }>(
    'agentSettings',
    mongoOperationOptions,
  );
  const disabled = async (guildId: string) =>
    (await settings.findOne({ _id: protect(guildId) }))?.disabled ?? [];
  // Proposals never execute on restart. Bind every nonce to the requesting member and channel.
  const pending = new Map<string, { owner: string; expires: number; proposal: Proposal }>();
  const owner = (d: ReminderDestination) =>
    protect(JSON.stringify([d.guildId, d.channelId, d.userId]));
  return {
    memory,
    watches,
    files,
    social,
    disabled,
    initialize: async () => {
      await Promise.all([
        memory.initialize(),
        files.initialize(),
        watches.initialize(),
        social.initialize(),
      ]);
    },
    configure: async (guildId: string, feature: Feature, enabled: boolean) => {
      await settings.updateOne(
        { _id: protect(guildId) },
        enabled ? { $pull: { disabled: feature } } : { $addToSet: { disabled: feature } },
        { upsert: true },
      );
    },
    propose: (d: ReminderDestination, proposal: Proposal, now: Date) => {
      for (const [key, value] of pending) if (value.expires <= +now) pending.delete(key);
      if (pending.size >= 256) throw new Error('Too many outstanding confirmations');
      const id = randomBytes(6).toString('hex');
      pending.set(id, { proposal, owner: owner(d), expires: +now + 300_000 });
      return id;
    },
    confirm: async (
      d: ReminderDestination,
      id: string,
      admin: boolean,
      now: Date,
      reminders?: ReminderStore,
    ) => {
      const entry = pending.get(id);
      if (!entry || entry.owner !== owner(d)) return false;
      pending.delete(id);
      const p = entry.proposal;
      if (entry.expires <= +now || (await disabled(d.guildId)).includes(p.feature)) return false;
      switch (p.feature) {
        case 'memory':
          return p.value === undefined
            ? memory.remove(d, p.scope, p.key, admin)
            : memory.set(d, p.scope, p.key, p.value, admin);
        case 'watches':
          if (
            'spec' in p &&
            (p.spec.mode === 'commute' || p.spec.mode === 'briefing') &&
            (await disabled(d.guildId)).some(
              (feature) => feature === 'memory' || feature === 'tools',
            )
          )
            return false;
          return 'spec' in p
            ? watches.create(d, p.spec, now)
            : watches.manage(d, p.id, p.action, now);
        case 'tools':
          return (
            reminders?.changeInChannel(
              d,
              p.id,
              p.action === 'cancel'
                ? 'cancel'
                : {
                    ...(p.text ? { text: p.text } : {}),
                    ...(p.instant ? { dueAt: new Date(p.instant) } : {}),
                  },
              now,
            ) ?? false
          );
      }
    },
  };
};
export type AgentServices = ReturnType<typeof createAgentServices>;
