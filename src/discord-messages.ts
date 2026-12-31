import { ChannelType, PermissionFlagsBits, type Client, type Message } from 'discord.js';
import type { Logger } from 'pino';
import type { Jolanda } from './jolanda.js';
import {
  createSlidingWindowGate,
  discordOperationTimeoutMs,
  messageLinkLookupsPerMinute,
} from './limits.js';
import { createResponseSink, safeMentions, safeMessageFlags } from './discord-response.js';
import {
  minimizeDiscordContent,
  parseJolandaPrompt,
  stripJolandaMention,
  unquotedRequest,
} from './discord-text.js';
import { messages } from './i18n/index.js';
import { conversationReplyLimit } from './limits.js';
import { safeError } from './security.js';
import type { JolandaStore, TurnRequest } from './types.js';
import { collectImageAttachments } from './discord-images.js';
import { imageLimits } from './image-limits.js';

const withDeadline = <Value>(
  operation: Promise<Value>,
  timeoutMs: number,
  trackOperation: (task: Promise<unknown>) => void,
) => {
  trackOperation(operation);
  return new Promise<Value>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const timeout = setTimeout(
      () => finish(() => reject(new Error('Discord operation exceeded the configured timeout'))),
      timeoutMs,
    );
    operation.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
};

// A paid, non-ZDR image endpoint must not be available just because a web page,
// an earlier message or a quoted Discord post asked for it. The model checks intent too.
const requestsImage = (question: string) => {
  const text = unquotedRequest(question);
  if (
    /\b(?:not|don['’]?t|never)\s+(?:draw|paint|illustrate|sketch|generate|create|make|render)\b/u.test(
      text,
    )
  )
    return false;
  if (
    /\b(?:draw|paint|illustrate|sketch|nakresli|namaluj|ilustruj|nakreslis|namalujes)\b/u.test(text)
  )
    return true;
  const action =
    /\b(?:generate|create|make|design|render|send|add|include|vygeneruj|generuj|vytvor|sprav|urob|posli|pridaj|priloz|chcem|chci|udelej|vygenerujes)\b/u;
  const visual =
    /\b(?:images?|pictures?|photos?|illustrations?|posters?|artwork|logos?|wallpaper|portraits?|obraz\w*|fot\w*|ilustrac\w*|plagat\w*|plakat\w*|vizual\w*|portret\w*)\b/u;
  return text.split(/[.!?\n]/u).some((sentence) => action.test(sentence) && visual.test(sentence));
};

export const createMessageHandler = (input: {
  client: Client;
  generateImage?: TurnRequest['generateImage'];
  promptsPerMinute: number;
  jolanda: Jolanda;
  store: JolandaStore;
  logger: Logger;
  protectIdentifier: (identifier: string) => string;
  operationTimeoutMs?: number;
}) => {
  const lookupGate = createSlidingWindowGate(messageLinkLookupsPerMinute);
  const promptGate = createSlidingWindowGate(input.promptsPerMinute + 1);
  const operationTimeoutMs = input.operationTimeoutMs ?? discordOperationTimeoutMs;

  return async (
    message: Message,
    trackOperation: (task: Promise<unknown>) => void = () => undefined,
  ) => {
    if (!message.inGuild() || message.author.bot || message.webhookId) return;
    const botUser = input.client.user;
    if (!botUser) return;

    const explicitlyMentioned =
      message.content.includes(`<@${botUser.id}>`) || message.content.includes(`<@!${botUser.id}>`);
    const replyMessageId = message.reference?.messageId;
    const userKey = input.protectIdentifier(message.author.id);
    let referencesJolanda = false;
    if (replyMessageId) {
      if (!lookupGate.tryAcquire(userKey)) return;
      try {
        referencesJolanda = Boolean(
          await withDeadline(
            input.store.findConversationByMessage({
              messageId: replyMessageId,
              guildId: message.guildId,
              channelId: message.channelId,
            }),
            operationTimeoutMs,
            trackOperation,
          ),
        );
      } catch (error) {
        input.logger.info({
          event: 'discord_link_lookup_unavailable',
          error: safeError(error),
          messageKey: input.protectIdentifier(message.id),
        });
        return;
      }
    }
    const byName =
      !explicitlyMentioned &&
      !referencesJolanda &&
      /^\s*(?:jolanda|jolando|jolanka)(?=[\s,:!?]|$)/iu.test(message.content) &&
      (await input.store.agent?.social
        .enabled(message.guildId, message.channelId)
        .catch(() => false));
    if (!explicitlyMentioned && !referencesJolanda && !byName) return;
    if (!promptGate.tryAcquire(userKey)) return;

    // Read settings only once the message is known to be for Jolanda, so ordinary channel
    // traffic never costs a settings lookup.
    const copy = messages((await input.store.getSettings(message.guildId)).locale);
    const prompt = byName
      ? message.content.replace(/^\s*(?:jolanda|jolando|jolanka)[\s,:!?]*/iu, '')
      : stripJolandaMention(message.content, botUser.id);
    const research = /^\+research(?:\s|$)/iu.test(prompt);
    const parsedPrompt = parseJolandaPrompt(research ? prompt.slice(9) : prompt);
    if (!parsedPrompt.ok) {
      await withDeadline(
        message.reply({
          content: copy.commands.contextSyntax,
          allowedMentions: safeMentions,
          flags: safeMessageFlags,
        }),
        operationTimeoutMs,
        trackOperation,
      );
      return;
    }

    let referencedMessage: Message<true> | undefined;
    if (replyMessageId) {
      try {
        const fetched = await withDeadline(
          message.fetchReference(),
          operationTimeoutMs,
          trackOperation,
        );
        if (fetched.inGuild()) referencedMessage = fetched;
      } catch (error) {
        input.logger.info({
          event: 'discord_reference_unavailable',
          error: safeError(error),
          messageKey: input.protectIdentifier(message.id),
        });
      }
    }

    const question = minimizeDiscordContent(parsedPrompt.question);
    const canGenerate =
      explicitlyMentioned &&
      !research &&
      input.generateImage &&
      requestsImage(question) &&
      message.channel.permissionsFor(botUser)?.has(PermissionFlagsBits.AttachFiles);
    const images = [
      ...collectImageAttachments(message.attachments?.values() ?? [], 'latest_message'),
      ...collectImageAttachments(referencedMessage?.attachments?.values() ?? [], 'replied_message'),
    ];
    const outcome = await input.jolanda.handleTurn(
      {
        id: message.id,
        guildId: message.guildId,
        channelId: message.channelId,
        userId: message.author.id,
        ...(canGenerate && input.generateImage ? { generateImage: input.generateImage } : {}),
        canManageServer: message.member?.permissions.has(PermissionFlagsBits.ManageGuild) ?? false,
        ...(research ? { research: 'chat' as const } : {}),
        question,
        remindersSupported: [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(
          message.channel.type,
        ),
        ...(images.length ? { images } : {}),
        ...(parsedPrompt.ambientContext ? { ambientContext: parsedPrompt.ambientContext } : {}),
        ...(replyMessageId
          ? {
              referencedMessage: {
                id: replyMessageId,
                content: minimizeDiscordContent(referencedMessage?.content ?? ''),
                isJolanda: referencesJolanda,
              },
            }
          : {}),
        loadAmbientContext: async (limit) => {
          const fetched = await withDeadline(
            message.channel.messages.fetch({
              before: message.id,
              limit: Math.min(100, limit * 2),
            }),
            operationTimeoutMs,
            trackOperation,
          );
          return fetched
            .filter((candidate) => !candidate.author.bot && Boolean(candidate.content.trim()))
            .sort((left, right) => left.createdTimestamp - right.createdTimestamp)
            .last(limit)
            .map((candidate) => ({
              id: candidate.id,
              content: minimizeDiscordContent(candidate.content),
            }));
        },
      },
      createResponseSink({
        source: message,
        logger: input.logger,
        protectIdentifier: input.protectIdentifier,
        locale: copy.locale,
      }),
    );

    if (outcome.status !== 'rejected' || outcome.reason === 'duplicate') return;
    try {
      await withDeadline(
        message.reply({
          content: copy.rejections(
            input.promptsPerMinute,
            imageLimits.count,
            conversationReplyLimit,
          )[outcome.reason],
          allowedMentions: safeMentions,
          flags: safeMessageFlags,
        }),
        operationTimeoutMs,
        trackOperation,
      );
    } catch (error) {
      input.logger.error({
        event: 'discord_rejection_failed',
        error: safeError(error),
        messageKey: input.protectIdentifier(message.id),
      });
    }
  };
};
