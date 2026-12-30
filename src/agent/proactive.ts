import {
  ChannelType,
  MessageType,
  PermissionFlagsBits,
  type Client,
  type Message,
} from 'discord.js';
import type { Logger } from 'pino';
import { safeMentions, safeMessageFlags } from '../discord-response.js';
import { minimizeDiscordContent } from '../discord-text.js';
import { maximumDiscordAdapterHandlers } from '../limits.js';
import type { ReminderDestination } from '../reminders.js';
import { safeError, sanitizeAssistantOutput } from '../security.js';
import { createProactiveStore, windowMs } from './proactive-store.js';

export { createProactiveStore };

type Row = { id: string; author: string; text: string; at: number };
type Conversation = {
  version?: string;
  rows: Row[];
  pending: number;
  muted?: boolean;
  expiry?: NodeJS.Timeout;
  quiet?: NodeJS.Timeout;
};

const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
// Conservative local veto before any text leaves the process. The evaluator can still
// decline less obvious cases and must treat the entire sample as untrusted data.
const sensitive = (text: string) => {
  const plain = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return [
    /\b(?:suicid|self[ -]?harm|kill myself|end my life|want to die|samovraz|zabit sa|sa zabit|zabijem sa|chcem zomriet|sebaposkod)/,
    /\b(?:depres|anxiety|uzkost|traum|panic|panik|therap|terap|diagnos|diagnoz|cancer|rakovin|mental health|dusevn|hospital|nemocnic|pregnan|tehot|miscarriage|potrat|medica|psychi|lekar|chorob|zdravotn)/,
    /\b(?:abuse|abused|rape|assault|violence|harass|bully|sikan|znasil|tyran|nasil|zneuz|grie[fv]|funeral|pohreb|died|passed away|zomre|umrel|umrt|death|divorc|rozvod|rozchod|sex|porn|nsfw)/,
    /\b(?:password|heslo|secret|tajomstv|token|bearer|api[ _-]?key|private key|sk-|iban|credit card|bank account|rodne cislo|adresa|my address|confidential|doverne|sukromn|debt|dlh[yuo]?\b)/,
    /(?:\d[ ().+-]*){7}|[a-z\d_-]{32,}/,
  ].some((pattern) => pattern.test(plain));
};
const unsafe = (text: string) => /[@<>`]|:\/\/|\b[\w-]+\.[a-z]{2,}\b/iu.test(text);
const permissions = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
];

export const createProactiveRuntime = ({
  store,
  client,
  logger,
  evaluate,
  random = Math.random,
  quietMs,
}: {
  store: ReturnType<typeof createProactiveStore>;
  client: Client;
  logger: Logger;
  evaluate: (
    destination: ReminderDestination,
    context: string,
    signal: AbortSignal,
    remainingMicrodollars: number,
  ) => Promise<{ content: string | null; costMicrodollars: number }>;
  random?: () => number;
  quietMs?: number;
}) => {
  const conversations = new Map<string, Conversation>();
  const tasks = new Set<Promise<void>>();
  const lifetime = new AbortController();
  let accepting = false;

  const track = (operation: Promise<void>) => {
    const task = operation
      .catch((error: unknown) => {
        logger.warn({ event: 'proactive_failed', error: safeError(error) });
      })
      .finally(() => tasks.delete(task));
    tasks.add(task);
  };
  const forget = (channelId: string) => {
    const state = conversations.get(channelId);
    clearTimeout(state?.quiet);
    clearTimeout(state?.expiry);
    conversations.delete(channelId);
  };
  const prune = (channelId: string, state: Conversation) => {
    clearTimeout(state.expiry);
    state.rows = state.rows.filter((row) => row.at + windowMs > Date.now());
    const oldest = state.rows[0];
    if (oldest) {
      state.expiry = setTimeout(() => prune(channelId, state), oldest.at + windowMs - Date.now());
      state.expiry.unref();
    } else if (!state.pending) forget(channelId);
  };

  const destination = async (guildId: string, channelId: string) => {
    const channel = await client.channels.fetch(channelId, { force: true });
    if (
      channel?.type !== ChannelType.GuildText ||
      channel.id !== channelId ||
      channel.guildId !== guildId ||
      channel.nsfw
    )
      return null;
    const member = await channel.guild.members.fetchMe({ force: true });
    return channel.permissionsFor(member)?.has(permissions) ? channel : null;
  };

  const sample = async (guildId: string, channelId: string, state: Conversation) => {
    prune(channelId, state);
    const { rows, version } = state;
    if (!version || rows.length < 5 || new Set(rows.map((row) => row.author)).size < 2) return;
    // Consume even a losing draw or abstention. New activity invalidates an in-flight
    // suggestion, and must build a fresh sample rather than reusing these messages.
    state.rows = [];
    clearTimeout(state.expiry);
    const first = rows[0]!.at;
    const current = () => conversations.get(channelId) === state && first + windowMs > Date.now();
    try {
      if ((await store.setting(guildId, channelId))?.version !== version || !current()) return;
      if (
        !(await store.claimWindow(channelId, first, rows.at(-1)!.at)) ||
        random() >= 0.25 ||
        !current()
      )
        return;
      if (!client.isReady() || !(await destination(guildId, channelId)) || !current()) return;
      const claim = await store.reserve(guildId, channelId, version);
      if (!claim) return;
      if (!current() || !client.isReady()) {
        await claim.finish(0, false);
        return;
      }
      const signal = AbortSignal.any([
        lifetime.signal,
        AbortSignal.timeout(Math.max(1, Math.min(60_000, first + windowMs - Date.now()))),
      ]);
      const result = await evaluate(
        { guildId, channelId, userId: client.user.id },
        JSON.stringify(rows.map((row) => row.text)),
        signal,
        claim.remaining,
      );
      const content = normalize(result.content ?? '');
      const send =
        content.length > 0 &&
        content.length <= 500 &&
        !unsafe(content) &&
        !sensitive(content) &&
        sanitizeAssistantOutput(content) === content &&
        !signal.aborted &&
        current() &&
        client.isReady();
      const channel = send ? await destination(guildId, channelId).catch(() => null) : null;
      if (!(await claim.finish(result.costMicrodollars, !!channel && current() && !signal.aborted)))
        return;
      if (!channel || !current() || !client.isReady() || signal.aborted) return;
      await channel.send({
        content,
        allowedMentions: safeMentions,
        flags: safeMessageFlags,
        nonce: rows.at(-1)!.id,
        enforceNonce: true,
      });
    } finally {
      if (conversations.get(channelId) === state) forget(channelId);
    }
  };

  const admit = async (
    guildId: string,
    channelId: string,
    state: Conversation,
    row: Row | null,
  ) => {
    try {
      const setting = await store.setting(guildId, channelId);
      if (conversations.get(channelId) !== state) return;
      if (!setting || (row && row.at < setting.since)) {
        forget(channelId);
        return;
      }
      if (!row) {
        state.expiry = setTimeout(() => forget(channelId), windowMs);
        state.expiry.unref();
        return;
      }
      if (state.version !== setting.version) state.rows = [];
      state.version = setting.version;
      if (!state.rows.some((item) => item.id === row.id)) {
        state.rows.push(row);
        state.rows.sort((a, b) => a.at - b.at);
        state.rows = state.rows.slice(-12);
      }
    } catch (error) {
      if (conversations.get(channelId) === state) forget(channelId);
      throw error;
    } finally {
      state.pending--;
    }
    if (state.pending) return;
    prune(channelId, state);
    if (state.rows.length < 5) return;
    state.quiet = setTimeout(
      () => track(sample(guildId, channelId, state)),
      quietMs ?? 20_000 + random() * 25_000,
    );
    state.quiet.unref();
  };

  const offer = (message: Message) => {
    if (!accepting || !message.inGuild() || message.channel.type !== ChannelType.GuildText) return;
    const { channelId, guildId } = message;
    const existing = conversations.get(channelId);
    if (existing?.muted) return;
    if (
      message.author.bot ||
      message.webhookId ||
      message.system ||
      message.type !== MessageType.Default ||
      message.reference ||
      message.channel.nsfw ||
      message.mentions.everyone ||
      message.mentions.users.size ||
      message.mentions.roles.size ||
      !message.content ||
      tasks.size >= maximumDiscordAdapterHandlers
    ) {
      forget(channelId);
      return;
    }
    const text = normalize(message.content);
    if (
      !text ||
      unsafe(text) ||
      /\b(?:[jy]oland[aoeuiy]?|jolanka)\b/iu.test(text) ||
      message.createdTimestamp <= Date.now() - windowMs
    ) {
      forget(channelId);
      return;
    }
    if (sensitive(text)) {
      forget(channelId);
      const muted = { muted: true, rows: [], pending: 1 };
      conversations.set(channelId, muted);
      track(admit(guildId, channelId, muted, null));
      return;
    }
    const state: Conversation =
      existing && (existing.pending || existing.rows.length) ? existing : { rows: [], pending: 0 };
    clearTimeout(state.quiet);
    state.pending++;
    conversations.set(channelId, state);
    track(
      admit(guildId, channelId, state, {
        id: message.id,
        author: message.author.id,
        text: minimizeDiscordContent(text).slice(0, 240),
        at: Math.min(message.createdTimestamp, Date.now()),
      }),
    );
  };

  return {
    start: async () => {
      accepting = !lifetime.signal.aborted;
    },
    offer,
    shutdown: async () => {
      accepting = false;
      lifetime.abort();
      for (const id of conversations.keys()) forget(id);
      await Promise.allSettled([...tasks]);
    },
  };
};
