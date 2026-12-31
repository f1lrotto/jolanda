import {
  escapeMarkdown,
  PermissionFlagsBits,
  SlashCommandSubcommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { Logger } from 'pino';
import { safeMentions, safeMessageFlags } from './discord-response.js';
import { minimizeDiscordContent } from './discord-text.js';
import { messages } from './i18n/index.js';
import {
  defaultImageModel,
  imageModelCatalog,
  imageModelIds,
  ImageGenerationError,
  isImageModelId,
  maximumConcurrentImageGenerations,
  maximumImagePromptCharacters,
  type GeneratedImage,
  type ImageGenerator,
} from './image-generation.js';
import { failureReference } from './jolanda.js';
import { createConcurrencyGate, conversationReplyLimit } from './limits.js';
import { imageLimits } from './image-limits.js';
import { formatUsd } from './money.js';
import { safeError, sanitizeAssistantOutput } from './security.js';
import type { JolandaStore } from './types.js';

const en = (text: string) => ({ 'en-US': text, 'en-GB': text });

export const imageCommand = () =>
  new SlashCommandSubcommandBuilder()
    .setName('image')
    .setDescription('Vytvoriť obrázok z popisu')
    .setDescriptionLocalizations(en('Generate an image from a description'))
    .addStringOption((option) =>
      option
        .setName('prompt')
        .setDescription('Čo má byť na obrázku?')
        .setDescriptionLocalizations(en('What should the image show?'))
        .setRequired(true)
        .setMaxLength(maximumImagePromptCharacters),
    )
    .addStringOption((option) =>
      option
        .setName('model')
        .setDescription('Model obrázka; predvolene Meta Muse Image 2')
        .setDescriptionLocalizations(en('Image model; defaults to Meta Muse Image 2'))
        .addChoices(
          ...imageModelIds.map((id) => {
            const model = imageModelCatalog[id];
            return {
              name: `${model.label} · ${model.detail.sk}`,
              name_localizations: en(`${model.label} · ${model.detail.en}`),
              value: id,
            };
          }),
        ),
    );

// Clip after quoting: each quoted line grows by two characters, and the caption must fit
// Discord's 2,000-character limit together with the model and cost lines.
const quote = (text: string, maximum: number) => {
  const quoted = sanitizeAssistantOutput(escapeMarkdown(text))
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  return quoted.length > maximum ? `${quoted.slice(0, maximum).trimEnd()}…` : quoted;
};

const settlementAttempts = 3;

export const createImageHandler = (input: {
  generator?: ImageGenerator;
  store: JolandaStore;
  promptsPerMinute: number;
  logger: Logger;
  protectIdentifier: (identifier: string) => string;
}) => {
  const gate = createConcurrencyGate(maximumConcurrentImageGenerations);
  const controllers = new Set<AbortController>();
  const active = new Set<Promise<void>>();
  let accepting = true;

  const run = async (interaction: ChatInputCommandInteraction) => {
    if (!interaction.guildId) return;
    const guildId = interaction.guildId;
    await interaction.deferReply();
    const copy = messages((await input.store.getSettings(guildId)).locale);
    const rejections = copy.rejections(
      input.promptsPerMinute,
      imageLimits.count,
      conversationReplyLimit,
    );
    const reply = (content: string, image?: GeneratedImage) =>
      interaction.editReply({
        content,
        allowedMentions: safeMentions,
        flags: safeMessageFlags,
        ...(image
          ? { files: [{ attachment: image.bytes, name: `jolanda.${image.extension}` }] }
          : {}),
      });

    if (!accepting) return void (await reply(rejections.shutting_down));
    if (!input.generator) return void (await reply(copy.common.temporarilyUnavailable));
    if ((await input.store.agent?.disabled(guildId))?.includes('images'))
      return void (await reply(copy.image.disabled));
    if (!interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles))
      return void (await reply(copy.image.missingPermission));
    const prompt = minimizeDiscordContent(interaction.options.getString('prompt', true)).trim();
    if (!prompt) return void (await reply(copy.image.emptyPrompt));
    const requested = interaction.options.getString('model');
    if (requested !== null && !isImageModelId(requested))
      return void (await reply(copy.image.invalidModel));
    const modelId = requested ?? defaultImageModel;
    const model = imageModelCatalog[modelId];

    // Shutdown may have started during the lookups above; nothing may be spent after it.
    if (!accepting) return void (await reply(rejections.shutting_down));
    const release = gate.tryAcquire();
    if (!release) return void (await reply(rejections.server_busy));
    const controller = new AbortController();
    controllers.add(controller);
    const requestKey = input.protectIdentifier(interaction.id);
    const startedAt = Date.now();
    const log = (outcome: string, details: Record<string, unknown> = {}) =>
      input.logger[outcome === 'completed' ? 'info' : 'warn']({
        event: 'image_generation',
        outcome,
        model: modelId,
        durationMs: Date.now() - startedAt,
        requestKey,
        guildKey: input.protectIdentifier(guildId),
        userKey: input.protectIdentifier(interaction.user.id),
        ...details,
      });
    // Retries only the accounting write, never the paid generation. Settlement is idempotent:
    // the store accepts it once, while the request is still processing.
    const settle = async (operation: () => Promise<boolean>) => {
      for (let attempt = 1; attempt <= settlementAttempts; attempt += 1) {
        try {
          if (await operation()) return true;
          input.logger.error({ event: 'image_settlement_rejected', requestKey });
          return false;
        } catch (error) {
          input.logger.error({
            event: 'image_settlement_failed',
            requestKey,
            attempt,
            error: safeError(error),
          });
          if (attempt < settlementAttempts)
            await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        }
      }
      return false;
    };
    try {
      const authorization = await input.store.authorizeTurn({
        requestId: interaction.id,
        guildId,
        channelId: interaction.channelId,
        userId: interaction.user.id,
        reservationMicrodollars: model.reservationMicrodollars,
        now: new Date(),
      });
      if (!authorization.ok) {
        if (authorization.reason !== 'duplicate') await reply(rejections[authorization.reason]);
        return;
      }

      let image: GeneratedImage;
      try {
        image = await input.generator.generate({
          model: modelId,
          prompt,
          signal: controller.signal,
        });
      } catch (error) {
        const failure =
          error instanceof ImageGenerationError ? error : new ImageGenerationError('unavailable');
        // A provider can bill for an image that then fails locally, so keep that charge.
        const usage = failure.usage;
        const settled = await settle(() =>
          usage
            ? input.store.settleRequest({ requestId: interaction.id, usage, status: 'completed' })
            : input.store.failRequest(interaction.id, `image_${failure.category}`),
        );
        log(failure.category, {
          settled,
          ...(failure.status === undefined ? {} : { status: failure.status }),
          ...(failure.code === undefined ? {} : { code: failure.code }),
          ...(failure.usage ? { costMicrodollars: failure.usage.costMicrodollars } : {}),
          ...(error instanceof ImageGenerationError ? {} : { error: safeError(error) }),
        });
        await reply(
          copy.image.failure({
            category: failure.category,
            model: model.label,
            reference: failureReference(requestKey),
          }),
        );
        return;
      }

      const usage = image.usage;
      const settled = await settle(() =>
        input.store.settleRequest({
          requestId: interaction.id,
          usage: usage ?? {
            costMicrodollars: 0,
            promptTokens: 0,
            completionTokens: 0,
            reasoningTokens: 0,
            webSearchRequests: 0,
          },
          status: usage ? 'completed' : 'usage_missing',
        }),
      );
      const caption = [
        `**${copy.image.prompt}:**`,
        quote(prompt, 1_400),
        `🎨 ${model.label} · ${model.detail[copy.locale]} · [no ZDR]`,
        image.usage
          ? copy.image.cost(formatUsd(image.usage.costMicrodollars))
          : copy.image.costUnknown,
      ].join('\n');
      try {
        await reply(caption, image);
      } catch (error) {
        log('delivery_failed', { settled, error: safeError(error) });
        await reply(
          copy.image.failure({
            category: 'delivery',
            model: model.label,
            reference: failureReference(requestKey),
          }),
        ).catch((noticeError: unknown) =>
          input.logger.error({
            event: 'image_failure_notice_failed',
            requestKey,
            error: safeError(noticeError),
          }),
        );
        return;
      }
      // A paid image is still delivered when accounting fails; the outcome says so.
      log(settled ? 'completed' : 'settlement_failed', {
        bytes: image.bytes.length,
        ...(image.usage ? { costMicrodollars: image.usage.costMicrodollars } : {}),
      });
    } finally {
      controllers.delete(controller);
      release();
    }
  };

  const handle = (interaction: ChatInputCommandInteraction) => {
    const task = run(interaction);
    const tracked = task.catch(() => undefined);
    active.add(tracked);
    void tracked.finally(() => active.delete(tracked));
    return task;
  };

  const shutdown = async () => {
    accepting = false;
    for (const controller of controllers) controller.abort(new Error('Jolanda is shutting down'));
    await Promise.allSettled([...active]);
  };

  // Chat owns the turn lease, budget and cancellation. Share capacity with slash commands.
  const generateForChat = async (prompt: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!accepting || !input.generator) throw new ImageGenerationError('unavailable');
    const release = gate.tryAcquire();
    if (!release) throw new ImageGenerationError('rate_limited');
    try {
      return await input.generator.generate({
        model: defaultImageModel,
        prompt: minimizeDiscordContent(prompt),
        signal,
      });
    } finally {
      release();
    }
  };

  return Object.assign(handle, { shutdown, generateForChat });
};
