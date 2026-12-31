import { checkReminderInstant, type ReminderStore } from './reminders.js';
import { prepareTools, proposalPreview, toolSourceUrls } from './agent/tools.js';
import { createResearchRunner, researchPasses } from './agent/research.js';
import { renderReport } from './agent/files.js';
import { formatDateTime } from './i18n/format.js';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { createClockSnapshot } from './clock.js';
import { sourceCitationMarkdown, uniqueSourceCitations, type SourceCitation } from './citations.js';
import { clampDiscordMarkdown } from './discord-text.js';
import {
  additionalRoundMicrodollars,
  conversationReplyLimit,
  costEnvelopeMicrodollars,
  createConcurrencyGate,
  discordOperationTimeoutMs,
  leaseRenewalIntervalMs,
  maximumFileArgumentCharacters,
  maximumResponseCharacters,
  maximumReasoningSummaryCharacters,
  progressHeartbeatIntervalMs,
  providerQuietThresholdMs,
  requestLeaseMs,
  streamUpdateIntervalMs,
} from './limits.js';
import { modelFailureDiagnostic } from './model-failure.js';
import { formatUsd } from './money.js';
import { buildPromptMessages, composeUserContent } from './prompt.js';
import {
  safeError,
  sanitizeAssistantOutput,
  sanitizeStreamingAssistantOutput,
} from './security.js';
import { findModelProfile, getModel, resolveImageModel, type GuildSettings } from './models.js';
import { messages, type Messages } from './i18n/index.js';
import { createImageLoader, ImageInputError, validateImageAttachments } from './discord-images.js';
import {
  defaultImageModel,
  imageModelCatalog,
  ImageGenerationError,
  type GeneratedImage,
} from './image-generation.js';
import type {
  Conversation,
  JolandaStore,
  ModelRunner,
  ModelProgress,
  ModelRunResult,
  ResponseSink,
  TurnOutcome,
  TurnRequest,
  Usage,
} from './types.js';

type ProgressStage = Extract<ModelProgress, { type: 'stage' }>['stage'] | 'finalizing';

const stageMessages = (copy: Messages, waiting: boolean): Record<ProgressStage, string> =>
  waiting
    ? {
        ...copy.progress,
        answering: copy.progress.waitingAnswering,
        finalizing: copy.progress.waitingFinalizing,
      }
    : copy.progress;
type SourceBasis =
  'local' | 'model_only' | 'tools' | 'web_sources' | 'web_without_sources' | 'unreported';
type TurnPlan =
  | { route: 'local'; reason: 'greeting' | 'thanks'; content: string }
  | { route: 'assistant'; reason: 'model_decides' };

const normalizedSocialPrompt = (question: string) =>
  question
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase('en-US')
    .replace(/[!?.…]+$/gu, '')
    .trim();

const englishGreetings = new Set([
  'hi',
  'hello',
  'hey',
  'good morning',
  'good afternoon',
  'good evening',
]);
const slovakGreetings = new Set(['ahoj', 'čau', 'čauko', 'zdravím', 'dobrý deň', 'dobré ráno']);
const englishThanks = new Set(['thanks', 'thank you', 'thx']);
const slovakThanks = new Set(['ďakujem', 'díky', 'dík', 'vďaka']);

const planTurn = (question: string): TurnPlan => {
  const normalized = normalizedSocialPrompt(question);
  if (englishGreetings.has(normalized))
    return { route: 'local', reason: 'greeting', content: 'Hi! How can I help?' };
  if (slovakGreetings.has(normalized))
    return { route: 'local', reason: 'greeting', content: 'Ahoj! Ako môžem pomôcť?' };
  if (englishThanks.has(normalized))
    return { route: 'local', reason: 'thanks', content: "You're welcome!" };
  if (slovakThanks.has(normalized))
    return { route: 'local', reason: 'thanks', content: 'Rado sa stalo!' };
  return { route: 'assistant', reason: 'model_decides' };
};

const progressDuration = (milliseconds: number) => {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  return [Math.floor(seconds / 60), seconds % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
};

export const failureReference = (protectedRequestId: string) =>
  protectedRequestId
    .replace(/[^A-Za-z0-9_-]/gu, '')
    .slice(0, 10)
    .toLocaleUpperCase('en-US') || 'UNKNOWN';

const emptyUsage = (costMicrodollars: number): Usage => ({
  costMicrodollars,
  promptTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  webSearchRequests: 0,
});

const sourceBasis = (
  route: TurnPlan['route'],
  result: ModelRunResult,
  sourceUrls: readonly string[],
): SourceBasis => {
  if (route === 'local') return 'local';
  if (sourceUrls.length) return 'web_sources';
  if (result.usage?.webSearchRequests) return 'web_without_sources';
  if (result.toolActivity?.called.length) return 'tools';
  return result.usage ? 'model_only' : 'unreported';
};

const answerWithFooter = (
  copy: Messages,
  content: string,
  basis: SourceBasis,
  sourceCitations: readonly SourceCitation[],
  result: ModelRunResult,
  notices: string[],
) => {
  if (basis === 'local') return content;
  const { usage, toolActivity } = result;
  const counts = new Map<string, number>();
  for (const name of toolActivity?.called ?? []) counts.set(name, (counts.get(name) ?? 0) + 1);
  if (usage?.webSearchRequests) counts.set('web_search', usage.webSearchRequests);

  const citations = new Map(sourceCitations.map((source) => [source.url, source]));
  const tools: string[] = [];
  const labels = new Map(Object.entries(copy.answer.toolNames));
  for (const [name, count] of counts) {
    const label = labels.get(name);
    if (!label) continue;
    const url = toolSourceUrls.get(name);
    const citation = url && citations.get(url);
    const link = citation
      ? sourceCitationMarkdown(citation, 1, (_, title) => (title ? `${label} (${title})` : label))
      : label;
    if (citation) citations.delete(citation.url);
    tools.push(count > 1 ? `${link} ×${count}` : link);
  }
  const maximumSourceListCharacters = 3_000;
  const links = [...citations.values()].reduce<string[]>((lines, citation, index) => {
    const line = `- ${sourceCitationMarkdown(citation, index + 1, copy.answer.sourceLabel)}`;
    return [...lines, line].join('\n').length <= maximumSourceListCharacters
      ? [...lines, line]
      : lines;
  }, []);
  const omitted = citations.size - links.length;
  const footer = [
    ...(tools.length ? [`${copy.answer.tools} ${tools.join(' · ')}`] : []),
    ...(basis === 'web_without_sources' ? [copy.answer.noWebLinks] : []),
    ...links,
    ...(omitted ? [copy.answer.omittedSources(omitted)] : []),
    ...notices,
    usage ? copy.answer.cost(formatUsd(usage.costMicrodollars)) : copy.answer.costUnknown,
  ].join('\n');
  const suffix = `\n\n${footer}`;
  if (content.length + suffix.length <= maximumResponseCharacters) return `${content}${suffix}`;
  const truncation = copy.answer.footerTruncation;
  const retained = Math.max(0, maximumResponseCharacters - suffix.length - truncation.length);
  return `${content.slice(0, retained).trimEnd()}${truncation}${suffix}`;
};

type ExistingConversationResult =
  | {
      ok: true;
      conversation: Conversation | null;
      lockToken: string | null;
      leaseStartedAt: number | null;
    }
  | { ok: false; outcome: TurnOutcome };

const resolveContextLimit = (request: TurnRequest, guildLimit: number, deploymentLimit: number) => {
  const allowed = Math.max(0, Math.min(guildLimit, deploymentLimit));
  const requested = request.ambientContext?.limit;
  if (requested === undefined) return { ok: true as const, limit: 0 };
  if (requested === 'maximum') return { ok: true as const, limit: allowed };
  if (!Number.isSafeInteger(requested) || requested < 0 || requested > allowed)
    return { ok: false as const };
  return { ok: true as const, limit: requested };
};

const waitForDiscordOperation = <Value>(
  operation: (signal: AbortSignal) => Promise<Value>,
  signal: AbortSignal,
  track?: (operation: Promise<unknown>) => void,
) =>
  new Promise<Value>((resolve, reject) => {
    let finished = false;
    const operationController = new AbortController();
    const operationSignal = AbortSignal.any([signal, operationController.signal]);
    const task = Promise.resolve().then(() => operation(operationSignal));
    track?.(task);
    const finish = () => {
      if (finished) return false;
      finished = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
      return true;
    };
    const rejectOnce = (error: unknown) => {
      if (finish()) reject(error);
    };
    const onAbort = () => {
      operationController.abort(signal.reason);
      rejectOnce(signal.reason);
    };
    const timeout = setTimeout(() => {
      const error = new Error('Discord operation exceeded the configured timeout');
      operationController.abort(error);
      rejectOnce(error);
    }, discordOperationTimeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    task.then((value) => {
      if (finish()) resolve(value);
    }, rejectOnce);
    if (signal.aborted) onAbort();
  });

export const createJolanda = (dependencies: {
  reminders?: ReminderStore;
  tomtomKey?: string;
  transitEnabled?: boolean;
  store: JolandaStore;
  modelRunner: ModelRunner;
  logger: Logger;
  maximumContextMessages: number;
  maximumPromptCharacters: number;
  maximumConcurrentTurns: number;
  gate?: ReturnType<typeof createConcurrencyGate>;
  transcriptTtlMs: number;
  timeZone: string;
  protectIdentifier: (identifier: string) => string;
  now?: () => Date;
  createId?: () => string;
  createLockToken?: () => string;
  loadImages?: ReturnType<typeof createImageLoader>;
}) => {
  const now = dependencies.now ?? (() => new Date());
  const createId = dependencies.createId ?? randomUUID;
  const createLockToken = dependencies.createLockToken ?? randomUUID;
  const loadImages = dependencies.loadImages ?? createImageLoader();
  const gate = dependencies.gate ?? createConcurrencyGate(dependencies.maximumConcurrentTurns);
  const research = createResearchRunner(dependencies.modelRunner);
  const controllers = new Set<AbortController>();
  const activeTurns = new Set<Promise<TurnOutcome>>();
  const pendingDiscordOperations = new Set<Promise<unknown>>();
  const pendingSettlements = new Map<string, () => Promise<void>>();
  let accepting = true;

  const trackDiscordOperation = (operation: Promise<unknown>) => {
    pendingDiscordOperations.add(operation);
    void operation.finally(() => pendingDiscordOperations.delete(operation)).catch(() => undefined);
  };

  const resolveConversation = async (request: TurnRequest): Promise<ExistingConversationResult> => {
    if (request.referencedMessage?.isJolanda !== true)
      return { ok: true, conversation: null, lockToken: null, leaseStartedAt: null };

    const conversation = await dependencies.store.findConversationByMessage({
      messageId: request.referencedMessage.id,
      guildId: request.guildId,
      channelId: request.channelId,
    });
    if (!conversation)
      return { ok: false, outcome: { status: 'rejected', reason: 'expired_conversation' } };
    if (conversation.replyCount >= conversationReplyLimit)
      return { ok: false, outcome: { status: 'rejected', reason: 'conversation_limit' } };

    const lockToken = createLockToken();
    const leaseStartedAt = Date.now();
    const lockHeld = await dependencies.store.tryLockConversation(
      conversation.id,
      lockToken,
      now(),
    );
    if (!lockHeld)
      return { ok: false, outcome: { status: 'rejected', reason: 'conversation_busy' } };
    let keepLock = false;
    try {
      const current = await dependencies.store.findConversationByMessage({
        messageId: request.referencedMessage.id,
        guildId: request.guildId,
        channelId: request.channelId,
      });
      if (!current || current.id !== conversation.id)
        return { ok: false, outcome: { status: 'rejected', reason: 'expired_conversation' } };
      if (current.replyCount >= conversationReplyLimit)
        return { ok: false, outcome: { status: 'rejected', reason: 'conversation_limit' } };
      keepLock = true;
      return { ok: true, conversation: current, lockToken, leaseStartedAt };
    } finally {
      if (!keepLock) await dependencies.store.releaseConversation(conversation.id, lockToken);
    }
  };

  const executeTurn = async (
    request: TurnRequest,
    sink: ResponseSink,
    rootSignal: AbortSignal,
  ): Promise<TurnOutcome> => {
    const leaseController = new AbortController();
    const signal = AbortSignal.any([rootSignal, leaseController.signal]);
    const startedAt = Date.now();
    const images = request.images ?? [];
    const agent = dependencies.store.agent;
    const remindersAvailable =
      !request.research && Boolean(dependencies.reminders) && request.remindersSupported !== false;
    const question =
      request.question.trim() || (images.length ? 'Describe the attached images.' : '');
    if (!question) return { status: 'rejected', reason: 'empty_question' };
    const profile =
      request.modelProfile === undefined ? undefined : findModelProfile(request.modelProfile);
    if (request.modelProfile !== undefined && !profile)
      return { status: 'rejected', reason: 'invalid_model' };
    signal.throwIfAborted();

    const resolved = await resolveConversation(request);
    if (!resolved.ok) return resolved.outcome;
    const { conversation, lockToken, leaseStartedAt: conversationLeaseStartedAt } = resolved;
    const releaseGate = gate.tryAcquire();
    if (!releaseGate) {
      if (lockToken && conversation)
        await dependencies.store.releaseConversation(conversation.id, lockToken);
      return { status: 'rejected', reason: 'server_busy' };
    }

    const conversationId = conversation?.id ?? createId();
    let authorized = false;
    let settled = false;
    let modelStarted = false;
    let reservationMicrodollars = 0;
    let partialContent = '';
    let allowedSourceUrls: readonly string[] = [];
    let reasoningSummary = '';
    let lastStreamUpdateAt: number | null = null;
    let modelContext:
      (Pick<GuildSettings, 'model' | 'reasoning'> & { zdrEnforced: boolean }) | undefined;
    let requestedContextMessages = 0;
    let contextMessages = 0;
    let turnPlan: TurnPlan | undefined;
    let stopActiveProgress: () => void = () => undefined;
    let markActiveProgressFinalizing: () => void = () => undefined;
    let leaseRenewalTimer: ReturnType<typeof setInterval> | undefined;
    let leaseExpiryTimer: ReturnType<typeof setTimeout> | undefined;
    let activeLeaseRenewal: Promise<void> | undefined;
    let leaseRenewalStopped = true;
    let confirmedLeaseExpiresAt = 0;

    const loseLease = () => {
      if (leaseController.signal.aborted) return;
      dependencies.logger.error({
        event: 'turn_lease_lost',
        requestKey: dependencies.protectIdentifier(request.id),
      });
      leaseController.abort(new Error('Turn lease ownership was lost'));
    };

    const armLeaseExpiry = () => {
      if (leaseExpiryTimer) clearTimeout(leaseExpiryTimer);
      const remaining = confirmedLeaseExpiresAt - Date.now();
      if (remaining <= 0) {
        loseLease();
        return;
      }
      leaseExpiryTimer = setTimeout(loseLease, remaining);
      leaseExpiryTimer.unref?.();
    };

    const stopLeaseRenewal = async () => {
      leaseRenewalStopped = true;
      if (leaseRenewalTimer) clearInterval(leaseRenewalTimer);
      if (leaseExpiryTimer) clearTimeout(leaseExpiryTimer);
      leaseRenewalTimer = undefined;
      leaseExpiryTimer = undefined;
      await activeLeaseRenewal;
      if (leaseExpiryTimer) clearTimeout(leaseExpiryTimer);
      leaseExpiryTimer = undefined;
    };

    const renewLease = () =>
      dependencies.store.renewTurnLease({
        requestId: request.id,
        ...(conversation && lockToken
          ? { conversationId: conversation.id, conversationLockToken: lockToken }
          : {}),
        now: now(),
      });

    const renewConversation = () =>
      conversation && lockToken
        ? dependencies.store.renewConversation(conversation.id, lockToken, now())
        : Promise.resolve(true);

    const confirmLease = async (renew: () => Promise<boolean>) => {
      const submittedAt = Date.now();
      const renewed = await renew();
      if (renewed) {
        confirmedLeaseExpiresAt = submittedAt + requestLeaseMs;
        if (!leaseRenewalStopped) armLeaseExpiry();
      }
      return renewed;
    };

    const startLeaseRenewal = (
      renew: () => Promise<boolean>,
      expiresAt = confirmedLeaseExpiresAt,
    ) => {
      leaseRenewalStopped = false;
      confirmedLeaseExpiresAt = expiresAt;
      armLeaseExpiry();
      leaseRenewalTimer = setInterval(() => {
        if (activeLeaseRenewal || signal.aborted) return;
        const renewal = confirmLease(renew)
          .then((renewed) => {
            if (!renewed) loseLease();
          })
          .catch((error: unknown) =>
            dependencies.logger.error({
              event: 'turn_lease_renewal_failed',
              error: safeError(error),
              requestKey: dependencies.protectIdentifier(request.id),
            }),
          )
          .finally(() => {
            if (activeLeaseRenewal === renewal) activeLeaseRenewal = undefined;
          });
        activeLeaseRenewal = renewal;
      }, leaseRenewalIntervalMs);
      leaseRenewalTimer.unref?.();
    };

    try {
      signal.throwIfAborted();
      const clock = createClockSnapshot(now(), dependencies.timeZone);
      validateImageAttachments(images);
      const guildSettings = await dependencies.store.getSettings(request.guildId);
      const requestedSettings = profile
        ? { ...guildSettings, model: profile.model, reasoning: profile.reasoning }
        : guildSettings;
      const settings = resolveImageModel(requestedSettings, images.length > 0);
      if (request.research) {
        const disabled = await agent?.disabled(request.guildId);
        if (
          !getModel(settings.model).supportsTools ||
          disabled?.includes('research') ||
          (request.research !== 'chat' && disabled?.includes('files'))
        )
          return { status: 'rejected', reason: 'research_unavailable' };
      }
      const copy = messages(settings.locale);
      modelContext = {
        model: settings.model,
        reasoning: settings.reasoning,
        zdrEnforced: getModel(settings.model).supportsZdr,
      };
      const context = resolveContextLimit(
        request,
        settings.contextLimitMessages,
        dependencies.maximumContextMessages,
      );
      if (!context.ok) return { status: 'rejected', reason: 'context_limit' };
      requestedContextMessages = context.limit;
      const selectedPlan =
        images.length || request.research
          ? ({ route: 'assistant', reason: 'model_decides' } as const)
          : planTurn(question);
      turnPlan = selectedPlan;
      // The tool schemas, channel lists and research notes are added after prompt fitting.
      // Revisions share one file's prompt allowance, even for a batch.
      const extraContext = request.research
        ? 12_000
        : agent && getModel(settings.model).supportsTools
          ? 16_000 + (conversation ? maximumFileArgumentCharacters : 0)
          : 0;
      const costInput = {
        model: settings.model,
        reasoning: settings.reasoning,
        maximumPromptCharacters: dependencies.maximumPromptCharacters + extraContext,
        imageCount: images.length,
      };
      reservationMicrodollars =
        selectedPlan.route === 'local'
          ? 0
          : (request.research ? researchPasses : 1) * costEnvelopeMicrodollars(costInput);
      const imageModel = imageModelCatalog[defaultImageModel];
      if (
        request.generateImage &&
        agent &&
        getModel(settings.model).supportsTools &&
        selectedPlan.route === 'assistant'
      )
        reservationMicrodollars += imageModel.reservationMicrodollars;
      const authorizationLeaseStartedAt = Date.now();
      const authorization = await dependencies.store.authorizeTurn({
        requestId: request.id,
        guildId: request.guildId,
        channelId: request.channelId,
        userId: request.userId,
        reservationMicrodollars,
        now: now(),
      });
      if (!authorization.ok) return { status: 'rejected', reason: authorization.reason };
      authorized = true;
      startLeaseRenewal(
        renewLease,
        Math.min(
          authorizationLeaseStartedAt + requestLeaseMs,
          conversationLeaseStartedAt === null
            ? Number.POSITIVE_INFINITY
            : conversationLeaseStartedAt + requestLeaseMs,
        ),
      );

      // Admission and spend reservation happen before downloading or decoding any images.
      const promptImages = images.length ? await loadImages(images, signal) : [];

      const ambientMessages =
        selectedPlan.route === 'local' || requestedContextMessages === 0
          ? []
          : await waitForDiscordOperation(
              () => request.loadAmbientContext(requestedContextMessages),
              signal,
            );
      const excludedIds = new Set([request.id, request.referencedMessage?.id].filter(Boolean));
      const uniqueAmbientMessages = ambientMessages.filter(
        (message, index, messages) =>
          !excludedIds.has(message.id) &&
          messages.findIndex((candidate) => candidate.id === message.id) === index,
      );
      contextMessages = uniqueAmbientMessages.length;
      const referencedMessage =
        selectedPlan.route !== 'local' &&
        request.referencedMessage &&
        !request.referencedMessage.isJolanda
          ? request.referencedMessage
          : undefined;
      const toolbox =
        agent &&
        selectedPlan.route === 'assistant' &&
        !request.research &&
        getModel(settings.model).supportsTools
          ? await prepareTools(
              agent,
              request,
              conversationId,
              settings.locale,
              now,
              signal,
              dependencies.reminders,
              dependencies.tomtomKey,
              dependencies.transitEnabled,
            )
          : undefined;
      const envelope = {
        question,
        ambientMessages: uniqueAmbientMessages,
        ...(referencedMessage ? { referencedMessage } : {}),
        maximumCharacters: Math.floor(dependencies.maximumPromptCharacters * 0.6),
        images: promptImages,
      };
      // Shared reply history must never retain the requester's private recall context.
      const currentUserContent = composeUserContent(envelope);
      const promptContent = toolbox?.preferences.length
        ? composeUserContent({ ...envelope, preferences: toolbox.preferences })
        : currentUserContent;

      await waitForDiscordOperation(
        (operationSignal) =>
          sink.prepare(
            operationSignal,
            selectedPlan.route === 'local'
              ? null
              : { model: settings.model, reasoning: settings.reasoning },
          ),
        signal,
        trackDiscordOperation,
      );
      modelStarted = true;
      const runModel = async (): Promise<ModelRunResult> => {
        if (selectedPlan.route === 'local')
          return { content: selectedPlan.content, usage: emptyUsage(0) };
        const commute = await toolbox?.directCommute();
        if (commute)
          return {
            content: commute.content,
            usage: emptyUsage(0),
            toolActivity: {
              offered: commute.called,
              called: commute.called,
              functionRounds: commute.called.length,
            },
          };

        const progressStartedAt = Date.now();
        let progressStage: ProgressStage = 'answering';
        let toolProgress = '';
        let lastProviderActivityAt: number | null = null;
        let retry: (Extract<ModelProgress, { type: 'retry' }> & { startsAt: number }) | undefined;
        let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
        let heartbeatUpdatePending = false;

        const stopProgressHeartbeat = () => {
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        };
        stopActiveProgress = stopProgressHeartbeat;
        markActiveProgressFinalizing = () => {
          progressStage = 'finalizing';
          toolProgress = '';
          retry = undefined;
          lastProviderActivityAt = Date.now();
          reasoningSummary = '';
        };
        const renderProgress = async () => {
          if (signal.aborted) return;
          const updateAt = Date.now();
          const quietForMs = updateAt - (lastProviderActivityAt ?? progressStartedAt);
          const providerIsQuiet =
            progressStage !== 'finalizing' && quietForMs >= providerQuietThresholdMs;
          const elapsed = progressDuration(updateAt - progressStartedAt);
          const sanitizedSummary = sanitizeAssistantOutput(reasoningSummary);
          const sanitizedPartial = sanitizeStreamingAssistantOutput(
            remindersAvailable ? '' : partialContent,
            allowedSourceUrls,
          );
          const quietSuffix = providerIsQuiet
            ? copy.progress.noActivityFor(progressDuration(quietForMs))
            : '';
          const stageMessage = toolProgress || stageMessages(copy, providerIsQuiet)[progressStage];
          const retryWaitSeconds = retry
            ? Math.max(0, Math.ceil((retry.startsAt - updateAt) / 1_000))
            : 0;
          const content = retry
            ? copy.progress.retry({
                reason: sanitizeAssistantOutput(retry.reason),
                waitSeconds: retryWaitSeconds,
                attempt: retry.attempt,
                maximum: retry.maximumAttempts,
                elapsed,
              })
            : sanitizedPartial
              ? `${sanitizedPartial}\n\n${stageMessage} · ${elapsed}${quietSuffix}`
              : sanitizedSummary && !toolProgress
                ? `${copy.progress.currentApproach}\n${sanitizedSummary}\n\n⏱ ${elapsed}${
                    providerIsQuiet ? copy.progress.waitingForOpenRouter : ''
                  }${quietSuffix}`
                : `${stageMessage} · ${elapsed}${quietSuffix}`;
          await waitForDiscordOperation(
            (operationSignal) =>
              sink.update(content, sanitizedPartial ? allowedSourceUrls : [], operationSignal),
            signal,
            trackDiscordOperation,
          );
        };
        const heartbeat = () => {
          if (heartbeatUpdatePending || signal.aborted) return;
          heartbeatUpdatePending = true;
          const operation = renderProgress()
            .catch((error: unknown) => {
              if (signal.aborted) return;
              dependencies.logger.info({
                event: 'discord_progress_heartbeat_failed',
                error: safeError(error),
                requestKey: dependencies.protectIdentifier(request.id),
              });
            })
            .finally(() => {
              heartbeatUpdatePending = false;
            });
          trackDiscordOperation(operation);
        };
        heartbeatTimer = setInterval(heartbeat, progressHeartbeatIntervalMs);

        const answer = await (request.research ? research : dependencies.modelRunner).run(
          {
            messages: buildPromptMessages({
              conversation,
              currentUserContent: promptContent,
              maximumCharacters: dependencies.maximumPromptCharacters,
              clock,
              images: promptImages,
            }),
            model: settings.model,
            reasoning: settings.reasoning,
            clock,
            locale: settings.locale,
            allowReminders: remindersAvailable,
            ...(toolbox
              ? {
                  tools: toolbox.tools,
                  pendingAttachments: toolbox.pendingAttachments,
                  reserveRound: async (historyCharacters: number) => {
                    const target =
                      reservationMicrodollars +
                      additionalRoundMicrodollars(costInput, historyCharacters);
                    if (!(await dependencies.store.extendReservation(request.id, target, now())))
                      return false;
                    reservationMicrodollars = target;
                    return true;
                  },
                }
              : {}),
            signal: request.research
              ? AbortSignal.any([signal, AbortSignal.timeout(8 * 60_000)])
              : signal,
          },
          async (delta, sourceUrls = []) => {
            if (signal.aborted) return;
            retry = undefined;
            if (!toolbox?.trafficPending()) partialContent += delta;
            allowedSourceUrls = sourceUrls;
            lastProviderActivityAt = Date.now();
            const updateAt = Date.now();
            if (
              lastStreamUpdateAt !== null &&
              updateAt - lastStreamUpdateAt < streamUpdateIntervalMs
            )
              return;
            lastStreamUpdateAt = updateAt;
            if (!remindersAvailable) await renderProgress();
          },
          async (progress: ModelProgress) => {
            if (signal.aborted) return;
            if (progress.type === 'activity') {
              lastProviderActivityAt = Date.now();
              return;
            }
            if (progress.type === 'tools') {
              const labels = new Map(Object.entries(copy.answer.toolNames));
              const names = progress.names.flatMap((name) => labels.get(name) ?? []);
              toolProgress = names.length
                ? copy.progress.toolRound(progress.round, names.join(' · '))
                : '';
              retry = undefined;
              reasoningSummary = '';
              lastProviderActivityAt = Date.now();
              await renderProgress();
              return;
            }
            if (partialContent) return;
            if (progress.type === 'retry') {
              retry = { ...progress, startsAt: Date.now() + progress.delayMs };
              reasoningSummary = '';
              lastProviderActivityAt = Date.now();
            } else if (progress.type === 'stage') {
              retry = undefined;
              progressStage = progress.stage;
              reasoningSummary = '';
            } else {
              retry = undefined;
              lastProviderActivityAt = Date.now();
              if (toolbox?.trafficPending()) return;
              reasoningSummary = `${reasoningSummary}${progress.delta}`.slice(
                -maximumReasoningSummaryCharacters,
              );
            }
            await renderProgress();
          },
        );
        if (!toolbox?.trafficPending()) return answer;
        const proposal = toolbox.result.proposal;
        if (
          proposal &&
          'spec' in proposal &&
          ['commute', 'briefing'].includes(proposal.spec.mode)
        ) {
          return {
            ...answer,
            content:
              settings.locale === 'sk'
                ? 'Po potvrdení overím dopravu v naplánovanom čase cez TomTom.'
                : 'After confirmation I’ll check TomTom at the scheduled time.',
          };
        }
        return {
          ...answer,
          content:
            settings.locale === 'sk'
              ? 'Aktuálnu dopravu sa nepodarilo overiť. Uveď mesto alebo skontroluj uložené miesta cez `/jolanda memory action:list`.'
              : 'I could not verify live traffic. Specify a town or check saved places with `/jolanda memory action:list`.',
        };
      };
      const result = await runModel();
      markActiveProgressFinalizing();

      allowedSourceUrls = result.allowedSourceUrls ?? allowedSourceUrls;
      // A dedicated API citation is not evidence that OpenRouter searched the web.
      const basis = sourceBasis(selectedPlan.route, result, allowedSourceUrls);
      const sourceCitations = uniqueSourceCitations(
        [...(result.sourceCitations ?? []), ...(toolbox?.sources ?? [])],
        allowedSourceUrls,
      );
      if (toolbox?.sources.length) allowedSourceUrls = sourceCitations.map(({ url }) => url);
      const downloads = toolbox?.result.downloads ?? [];
      const sanitizedAnswer = sanitizeAssistantOutput(
        clampDiscordMarkdown(result.content),
        allowedSourceUrls,
        downloads.map(({ file }) => file.name),
      );
      // A `finish_reason: "length"` answer used to be presented as if it were complete, footer
      // and cost line included. Say so instead of implying the thought was finished.
      const assistantContent =
        result.truncated && sanitizedAnswer
          ? `${sanitizedAnswer}\n\n${copy.answer.truncationNotice}`
          : sanitizedAnswer;
      partialContent = assistantContent;
      if (!assistantContent) throw new Error('OpenRouter returned an empty response');
      // Generate only after the model finishes. A failed or repeated model step cannot
      // buy a second image, and image bytes never enter model history or revision storage.
      let image: GeneratedImage | undefined;
      let imageError: ImageGenerationError | undefined;
      const notices: string[] = [];
      if (result.budgetLimited) notices.push(copy.answer.budgetLimited);
      const pending = toolbox?.pendingAttachments() ?? [];
      if (pending.length)
        notices.push(
          copy.answer.missingAttachments(
            pending
              .map((format) =>
                format === 'image' ? copy.answer.toolNames.generate_image : format.toUpperCase(),
              )
              .join(', '),
          ),
        );
      if (toolbox?.result.imagePrompt && request.generateImage) {
        signal.throwIfAborted();
        try {
          image = await request.generateImage(toolbox.result.imagePrompt, signal);
        } catch (error) {
          imageError =
            error instanceof ImageGenerationError ? error : new ImageGenerationError('unavailable');
          notices.push(
            copy.image.failure({
              category: imageError.category,
              model: imageModel.label,
              reference: failureReference(dependencies.protectIdentifier(request.id)),
            }),
          );
        }
        notices.push(`🎨 ${imageModel.label} · [no ZDR]`);
        if (image && !image.usage) notices.push(copy.image.costUnknown);
      }
      const imageUsage = image?.usage ?? imageError?.usage;
      const usage = { ...(result.usage ?? emptyUsage(0)) };
      if (imageUsage) {
        usage.costMicrodollars += imageUsage.costMicrodollars;
        usage.promptTokens += imageUsage.promptTokens;
        usage.completionTokens += imageUsage.completionTokens;
        if (!result.usage) notices.push(copy.image.cost(formatUsd(imageUsage.costMicrodollars)));
      }
      if (
        downloads.some(
          ({ file }) => !/\.(?:txt|md|markdown|csv|xlsx|pdf|json|ya?ml|xml)$/iu.test(file.name),
        )
      )
        notices.push(
          settings.locale === 'sk'
            ? 'Prílohy môžu obsahovať aktívny kód. Pred otvorením ich skontroluj.'
            : 'Attachments may contain active code. Inspect them before opening.',
        );
      const imageModelNotice =
        settings.model !== requestedSettings.model
          ? copy.answer.imageModel(getModel(settings.model).label)
          : '';
      let displayedContent =
        answerWithFooter(
          copy,
          assistantContent,
          basis,
          sourceCitations,
          result.usage ? { ...result, usage } : result,
          notices,
        ) + imageModelNotice;
      await stopLeaseRenewal();
      signal.throwIfAborted();
      if (!(await confirmLease(renewLease))) {
        leaseController.abort(new Error('Turn lease ownership was lost before settlement'));
        signal.throwIfAborted();
      }
      const settlementAccepted = await dependencies.store.settleRequest({
        requestId: request.id,
        usage,
        status: result.usage || imageUsage ? 'completed' : 'usage_missing',
      });
      if (!settlementAccepted) {
        leaseController.abort(new Error('Turn lease ownership was lost before settlement'));
        signal.throwIfAborted();
      }
      settled = true;
      if (conversation && lockToken) startLeaseRenewal(renewConversation);
      const proposal = toolbox?.result.proposal;
      if (agent && proposal && !result.truncated) {
        const code = agent.propose(request, proposal, now());
        const label =
          settings.locale === 'sk'
            ? 'Návrh na 5 minút, zatiaľ neuložený'
            : 'Pending for 5 minutes, not saved yet';
        const preview = proposalPreview(proposal, settings.locale)
          .replaceAll('`', '′')
          .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');
        displayedContent = `**${label}**\n\`${preview}\`\n\`/jolanda confirm id:${code}\`\n\n${displayedContent}`;
      }
      const report = request.research && request.research !== 'chat' ? request.research : undefined;
      if (report) {
        const draft = { filename: `report.${report}`, content: displayedContent };
        const file = await renderReport(draft.filename, displayedContent).catch(() => undefined);
        if (file) downloads.push({ draft, file });
        else
          displayedContent +=
            settings.locale === 'sk'
              ? '\n\nPrílohu sa nepodarilo vytvoriť. Výsledok je v správe.'
              : '\n\nI could not create the attachment. The result is in this message.';
      }
      const files = downloads.map(({ file }) => file);
      if (image) files.push({ name: `jolanda.${image.extension}`, attachment: image.bytes });
      if (result.reminderDrafts?.length) {
        // Clear any uncommitted model assertion before a possible failure notice.
        partialContent = '';
        if (!remindersAvailable || !dependencies.reminders || result.reminderDrafts.length !== 1)
          throw new Error('Reminder storage unavailable or multiple drafts');
        for (const draft of result.reminderDrafts) {
          const checked = checkReminderInstant({
            dueAt: new Date(draft.instant),
            text: draft.text,
            now: now(),
          });
          if (!checked.ok) throw new Error('Invalid reminder draft');
          signal.throwIfAborted();
          const saved = await dependencies.reminders.create({
            destination: {
              guildId: request.guildId,
              channelId: request.channelId,
              userId: request.userId,
            },
            text: checked.text,
            dueAt: checked.dueAt,
            now: now(),
          });
          if (saved === 'limit_reached') throw new Error('Reminder limit reached');
          displayedContent += `\n\n${copy.reminders.created({ id: saved.id, dueAt: formatDateTime(settings.locale, saved.dueAt, dependencies.timeZone) })}`;
        }
      }

      stopActiveProgress();
      if (conversation && lockToken) {
        if (activeLeaseRenewal) await activeLeaseRenewal;
        if (!(await confirmLease(renewConversation))) loseLease();
        signal.throwIfAborted();
      }
      const assistantMessageIds = await waitForDiscordOperation(
        // Discord delivery cannot be atomic with the Mongo lease. The append transaction below
        // rejects stale ownership if the lock is lost after this final check or during the send.
        (operationSignal) =>
          files.length
            ? sink.finish(displayedContent, allowedSourceUrls, operationSignal, files)
            : sink.finish(displayedContent, allowedSourceUrls, operationSignal),
        signal,
        trackDiscordOperation,
      );
      try {
        const completedAt = now();
        const expiresAt = new Date(completedAt.getTime() + dependencies.transcriptTtlMs);
        if (agent && downloads.length) {
          await agent.files
            .save(
              request,
              conversationId,
              downloads.map(({ draft }) => draft),
              expiresAt,
            )
            .catch(() => dependencies.logger.warn({ event: 'file_revision_save_failed' }));
        }
        await dependencies.store.appendTurn({
          conversationId,
          guildId: request.guildId,
          channelId: request.channelId,
          ownerId: request.userId,
          requestId: request.id,
          ...(lockToken ? { lockToken } : {}),
          assistantMessageIds,
          turn: {
            userContent: currentUserContent,
            assistantContent,
            createdAt: completedAt,
          },
          expiresAt,
        });
      } catch (error) {
        dependencies.logger.error({
          event: 'conversation_persistence_failed',
          error: safeError(error),
          requestKey: dependencies.protectIdentifier(request.id),
          conversationId,
        });
      }

      dependencies.logger.info({
        event: 'jolanda_turn',
        outcome: 'completed',
        requestKey: dependencies.protectIdentifier(request.id),
        conversationId,
        guildKey: dependencies.protectIdentifier(request.guildId),
        channelKey: dependencies.protectIdentifier(request.channelId),
        userKey: dependencies.protectIdentifier(request.userId),
        model: settings.model,
        requestedModel: requestedSettings.model,
        imageCount: promptImages.length,
        attachmentCount: files.length,
        ...(image || imageError
          ? {
              imageGeneration: imageError?.category ?? 'completed',
              imageModel: defaultImageModel,
              imageCostMicrodollars: imageUsage?.costMicrodollars,
            }
          : {}),
        reasoning: settings.reasoning,
        zdrEnforced: getModel(settings.model).supportsZdr,
        inferenceRoute: selectedPlan.route,
        inferenceReason: selectedPlan.reason,
        requestedContextMessages,
        contextMessages,
        costMicrodollars: usage.costMicrodollars,
        reservedMicrodollars: reservationMicrodollars,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        reasoningTokens: usage.reasoningTokens,
        webSearchRequests: usage.webSearchRequests,
        ...(result.toolActivity ? { toolActivity: result.toolActivity } : {}),
        ...(toolbox?.transitDiagnostics.length
          ? { transitDiagnostics: toolbox.transitDiagnostics }
          : {}),
        sourceBasis: basis,
        sourceCount: allowedSourceUrls.length,
        sourceCitationAnnotations: result.sourceCitations?.length ?? 0,
        responseCharacters: assistantContent.length,
        ...(result.truncated ? { truncated: true } : {}),
        ...(result.generationId ? { answerGenerationId: result.generationId } : {}),
        ...(result.diagnostics ? { modelDiagnostics: result.diagnostics } : {}),
        durationMs: Date.now() - startedAt,
      });
      return { status: 'completed', conversationId };
    } catch (error) {
      stopActiveProgress();
      const providerFailure = modelFailureDiagnostic(error);
      const reference = failureReference(dependencies.protectIdentifier(request.id));
      dependencies.logger.error({
        event: 'jolanda_turn',
        outcome: signal.aborted ? 'aborted' : 'failed',
        error: safeError(error),
        requestKey: dependencies.protectIdentifier(request.id),
        conversationId,
        guildKey: dependencies.protectIdentifier(request.guildId),
        channelKey: dependencies.protectIdentifier(request.channelId),
        userKey: dependencies.protectIdentifier(request.userId),
        ...modelContext,
        imageCount: images.length,
        ...(error instanceof ImageInputError ? { imageFailure: error.reason } : {}),
        ...(turnPlan ? { inferenceRoute: turnPlan.route, inferenceReason: turnPlan.reason } : {}),
        requestedContextMessages,
        contextMessages,
        reservedMicrodollars: reservationMicrodollars,
        failureReference: reference,
        ...(providerFailure ? { providerFailure } : {}),
        durationMs: Date.now() - startedAt,
      });

      if (authorized && !settled) {
        const releaseFailedRequest = async () => {
          await stopLeaseRenewal();
          await dependencies.store.failRequest(
            request.id,
            modelStarted ? 'inference_failed' : 'before_inference',
          );
        };
        try {
          await releaseFailedRequest();
          pendingSettlements.delete(request.id);
        } catch (settlementError) {
          pendingSettlements.set(request.id, releaseFailedRequest);
          dependencies.logger.error({
            event: 'turn_settlement_failed',
            error: safeError(settlementError),
            requestKey: dependencies.protectIdentifier(request.id),
          });
        }
      }

      if (error instanceof ImageInputError && !signal.aborted)
        return { status: 'rejected', reason: error.reason };

      if (!signal.aborted)
        await waitForDiscordOperation(
          (operationSignal) =>
            sink.fail(
              remindersAvailable ? '' : partialContent,
              allowedSourceUrls,
              {
                category: providerFailure?.category ?? 'unknown',
                ...(providerFailure ? { stage: providerFailure.stage } : {}),
                ...(providerFailure?.malformedReason
                  ? { malformedReason: providerFailure.malformedReason }
                  : {}),
                reference,
              },
              operationSignal,
            ),
          signal,
          trackDiscordOperation,
        ).catch((sinkError) =>
          dependencies.logger.error({
            event: 'discord_failure_notice_failed',
            error: safeError(sinkError),
            requestKey: dependencies.protectIdentifier(request.id),
          }),
        );
      return { status: 'failed' };
    } finally {
      stopActiveProgress();
      await stopLeaseRenewal();
      releaseGate();
      if (lockToken && conversation) {
        try {
          await dependencies.store.releaseConversation(conversation.id, lockToken);
        } catch (error) {
          dependencies.logger.error({
            event: 'conversation_lock_release_failed',
            error: safeError(error),
            requestKey: dependencies.protectIdentifier(request.id),
            conversationId: conversation.id,
          });
        }
      }
    }
  };

  const handleTurn = (request: TurnRequest, sink: ResponseSink) => {
    if (!accepting)
      return Promise.resolve<TurnOutcome>({ status: 'rejected', reason: 'shutting_down' });
    const controller = new AbortController();
    controllers.add(controller);
    const signal = controller.signal;
    const turn = executeTurn(request, sink, signal);
    activeTurns.add(turn);
    const removeTurn = () => {
      controllers.delete(controller);
      activeTurns.delete(turn);
    };
    void turn.then(removeTurn, removeTurn);
    return turn;
  };

  const shutdown = async () => {
    accepting = false;
    for (const controller of controllers) controller.abort(new Error('Jolanda is shutting down'));
    await Promise.allSettled([...activeTurns]);
    while (pendingDiscordOperations.size) await Promise.allSettled([...pendingDiscordOperations]);
    for (let attempt = 0; attempt < 3 && pendingSettlements.size; attempt += 1) {
      for (const [requestId, settle] of pendingSettlements) {
        try {
          await settle();
          pendingSettlements.delete(requestId);
        } catch (error) {
          dependencies.logger.error({
            event: 'shutdown_settlement_retry_failed',
            error: safeError(error),
            requestKey: dependencies.protectIdentifier(requestId),
            attempt: attempt + 1,
          });
        }
      }
    }
    if (pendingSettlements.size) throw new Error('Jolanda shutdown left unsettled requests');
  };

  return { handleTurn, shutdown };
};

export type Jolanda = ReturnType<typeof createJolanda>;
