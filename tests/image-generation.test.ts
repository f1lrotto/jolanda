import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction } from 'discord.js';
import { createImageHandler } from '../src/discord-image.js';
import { createCommand } from '../src/discord-commands.js';
import {
  createImageGenerator,
  ImageGenerationError,
  type ImageGenerator,
} from '../src/image-generation.js';
import type { JolandaStore } from '../src/types.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const okBody = (image: Buffer | null, cost: number | null = 0.008) => ({
  created: 1,
  data: image ? [{ b64_json: image.toString('base64'), media_type: 'image/webp' }] : [],
  usage: { prompt_tokens: 11, completion_tokens: 4175, cost },
});

const fakeFetch = (status: number, body: unknown) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));

describe('OpenRouter image client', () => {
  it.each([
    ['flux-3-klein', { model: 'black-forest-labs/flux-3-image-klein', resolution: '768' }],
    ['muse-image-2', { model: 'meta/muse-image-2' }],
    ['gpt-image-2.5-flare', { model: 'openai/gpt-image-2.5-flare', quality: 'low' }],
  ] as const)('asks %s for exactly one image without fallbacks', async (model, expected) => {
    const fetch = fakeFetch(200, okBody(png));
    const generator = createImageGenerator({ apiKey: 'key', fetch });
    const image = await generator.generate({
      model,
      prompt: 'a fox',
      signal: new AbortController().signal,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://openrouter.ai/api/v1/images');
    expect(JSON.parse(String(init?.body))).toStrictEqual({
      prompt: 'a fox',
      n: 1,
      ...expected,
      provider: { data_collection: 'deny', allow_fallbacks: false },
    });
    // The provider called it WebP; the bytes say PNG, and the bytes win.
    expect(image.extension).toBe('png');
    expect(image.usage).toMatchObject({ costMicrodollars: 8_000, completionTokens: 4175 });
  });

  it.each([
    [400, 'rejected'],
    [403, 'rejected'],
    [402, 'unavailable'],
    [429, 'rate_limited'],
    [502, 'unavailable'],
    [524, 'timeout'],
  ] as const)('maps HTTP %i to %s and keeps only the code', async (status, category) => {
    const generator = createImageGenerator({
      apiKey: 'key',
      fetch: fakeFetch(status, { error: { code: status, message: 'flagged: a fox' } }),
    });
    const failure = await generator
      .generate({ model: 'flux-3-klein', prompt: 'a fox', signal: new AbortController().signal })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ImageGenerationError);
    expect(failure).toMatchObject({ category, status, code: status });
    expect(JSON.stringify(failure)).not.toContain('flagged');
  });

  it.each([
    ['no image', okBody(null), 'no_image'],
    ['a null image', { data: [{ b64_json: null }], usage: { cost: 0.008 } }, 'no_image'],
    ['non-image bytes', okBody(Buffer.from('<html>not an image</html>')), 'invalid_response'],
    ['a broken image list', { data: 'oops', usage: { cost: 0.008 } }, 'invalid_response'],
    ['an error envelope', { error: { code: 429 }, usage: { cost: 0.008 } }, 'rate_limited'],
  ])('keeps the charge when a billed response has %s', async (_case, body, category) => {
    const generator = createImageGenerator({ apiKey: 'key', fetch: fakeFetch(200, body) });
    await expect(
      generator.generate({
        model: 'muse-image-2',
        prompt: 'x',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ category, usage: { costMicrodollars: 8_000 } });
  });

  it('keeps the charge when token counts are missing and drops textual error codes', async () => {
    const signal = new AbortController().signal;
    const nullTokens = createImageGenerator({
      apiKey: 'key',
      fetch: fakeFetch(200, {
        data: [{ b64_json: png.toString('base64') }],
        usage: { cost: 0.01, completion_tokens: null },
      }),
    });
    await expect(
      nullTokens.generate({ model: 'muse-image-2', prompt: 'x', signal }),
    ).resolves.toMatchObject({ usage: { costMicrodollars: 10_000, completionTokens: 0 } });
    const textual = createImageGenerator({
      apiKey: 'key',
      fetch: fakeFetch(429, { error: { code: 'my_secret_prompt' } }),
    });
    const failure = await textual
      .generate({ model: 'muse-image-2', prompt: 'my secret prompt', signal })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ category: 'rate_limited', status: 429 });
    expect((failure as ImageGenerationError).code).toBeUndefined();
  });

  it('separates its own timeout from a shutdown cancellation', async () => {
    const hang = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
        ),
    );
    const timedOut = createImageGenerator({ apiKey: 'key', fetch: hang, timeoutMs: 10 });
    await expect(
      timedOut.generate({
        model: 'flux-3-klein',
        prompt: 'x',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ category: 'timeout' });
    const shutdown = new AbortController();
    const cancelled = createImageGenerator({ apiKey: 'key', fetch: hang, timeoutMs: 60_000 })
      .generate({ model: 'flux-3-klein', prompt: 'x', signal: shutdown.signal })
      .catch((error: unknown) => error);
    shutdown.abort();
    expect(await cancelled).toMatchObject({ category: 'cancelled' });
  });
});

const createStore = (disabled: string[] = []) =>
  ({
    getSettings: vi.fn(async () => ({ locale: 'en' })),
    authorizeTurn: vi.fn(async () => ({ ok: true as const })),
    settleRequest: vi.fn(async () => true),
    failRequest: vi.fn(async () => true),
    agent: { disabled: vi.fn(async () => disabled) },
  }) as unknown as JolandaStore & {
    authorizeTurn: ReturnType<typeof vi.fn>;
    settleRequest: ReturnType<typeof vi.fn>;
    failRequest: ReturnType<typeof vi.fn>;
  };

const createInteraction = (options: Record<string, string>, canAttach = true) => {
  const editReply = vi.fn(async (options: Record<string, unknown>) => {
    void options;
    return { id: 'reply' };
  });
  const interaction = {
    id: 'interaction-1',
    guildId: 'guild',
    channelId: 'channel',
    user: { id: 'user' },
    appPermissions: { has: () => canAttach },
    options: {
      getString: (name: string, required?: boolean) =>
        options[name] ?? (required ? 'missing' : null),
    },
    deferReply: vi.fn(async () => undefined),
    editReply,
  };
  return { interaction: interaction as unknown as ChatInputCommandInteraction, editReply };
};

const handlerFor = (store: JolandaStore, generator: ImageGenerator) =>
  createImageHandler({
    generator,
    store,
    promptsPerMinute: 3,
    logger: pino({ enabled: false }),
    protectIdentifier: (value) => `protected-${value}`,
  });

describe('/jolanda image', () => {
  it('offers the three image models with Muse first as the default', () => {
    const image = createCommand(50)
      .toJSON()
      .options?.find((option) => option.name === 'image');
    expect(image).toMatchObject({
      options: [
        { name: 'prompt', required: true, max_length: 1000 },
        {
          name: 'model',
          choices: [
            { value: 'muse-image-2', name: 'Meta Muse Image 2 · predvolený' },
            { value: 'flux-3-klein' },
            { value: 'gpt-image-2.5-flare' },
          ],
        },
      ],
    });
  });

  it.each([
    [undefined, 'muse-image-2', 60_000, 'Meta Muse Image 2 · default'],
    ['flux-3-klein', 'flux-3-klein', 40_000, 'FLUX 3 Klein · alternative · 768'],
    ['gpt-image-2.5-flare', 'gpt-image-2.5-flare', 40_000, 'GPT Image 2.5 Flare · low quality'],
  ])(
    'posts the %s image publicly and charges its reported cost',
    async (picked, model, reservation, label) => {
      const store = createStore();
      const generate = vi.fn(async () => ({
        bytes: png,
        extension: 'png',
        usage: {
          costMicrodollars: 6_945,
          promptTokens: 15,
          completionTokens: 229,
          reasoningTokens: 0,
          webSearchRequests: 0,
        },
      }));
      const { interaction, editReply } = createInteraction({
        prompt: 'a fox <@123456789012345678> *bold*',
        ...(picked ? { model: picked } : {}),
      });
      await handlerFor(store, { generate })(interaction);

      expect(generate).toHaveBeenCalledWith(
        expect.objectContaining({ model, prompt: 'a fox @participant *bold*' }),
      );
      expect(store.authorizeTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'interaction-1',
          reservationMicrodollars: reservation,
        }),
      );
      expect(store.settleRequest).toHaveBeenCalledWith({
        requestId: 'interaction-1',
        usage: expect.objectContaining({ costMicrodollars: 6_945 }),
        status: 'completed',
      });
      const delivered = editReply.mock.calls.at(-1)![0];
      expect(delivered).toMatchObject({
        allowedMentions: { parse: [] },
        files: [{ attachment: png, name: 'jolanda.png' }],
      });
      expect(delivered.content).toContain('> a fox @participant \\*bold\\*');
      expect(delivered.content).toContain(`🎨 ${label}`);
      expect(delivered.content).toContain('[no ZDR]');
      expect(delivered.content).toContain('**Image cost:** $0.0069');
    },
  );

  it('releases the reservation and never tries another model when generation fails', async () => {
    const store = createStore();
    const generate = vi.fn(async () => {
      throw new ImageGenerationError('rejected', { status: 400 });
    });
    const { interaction, editReply } = createInteraction({
      prompt: 'a fox',
      model: 'muse-image-2',
    });
    await handlerFor(store, { generate })(interaction);

    expect(generate).toHaveBeenCalledTimes(1);
    expect(store.failRequest).toHaveBeenCalledWith('interaction-1', 'image_rejected');
    expect(store.settleRequest).not.toHaveBeenCalled();
    const notice = editReply.mock.calls.at(-1)![0];
    expect(notice.files).toBeUndefined();
    expect(notice.content).toMatch(/^⚠️ Meta Muse Image 2 rejected this prompt\./u);
    expect(notice.content).toContain('I never switch models automatically.');
  });

  it('keeps the charge when Discord rejects the finished image', async () => {
    const store = createStore();
    const usage = {
      costMicrodollars: 8_000,
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      webSearchRequests: 0,
    };
    const { interaction, editReply } = createInteraction({ prompt: 'a fox' });
    editReply.mockRejectedValueOnce(new Error('Request entity too large'));
    await handlerFor(store, { generate: async () => ({ bytes: png, extension: 'png', usage }) })(
      interaction,
    );
    expect(store.settleRequest).toHaveBeenCalledWith(expect.objectContaining({ usage }));
    expect(editReply.mock.calls.at(-1)![0].content).toContain('could not send the image');
  });

  it.each([
    ['the server disabled images', createStore(['images']), true, 'disabled on this server'],
    ['the bot cannot attach files', createStore(), false, 'I need Attach Files'],
  ])('spends nothing when %s', async (_case, store, canAttach, text) => {
    const generate = vi.fn();
    const { interaction, editReply } = createInteraction({ prompt: 'a fox' }, canAttach);
    await handlerFor(store, { generate })(interaction);
    expect(store.authorizeTurn).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(editReply.mock.calls.at(-1)![0].content).toContain(text);
  });

  it('applies the shared prompt rate limit before generating', async () => {
    const store = createStore();
    store.authorizeTurn.mockResolvedValueOnce({ ok: false, reason: 'rate_limited' });
    const generate = vi.fn();
    const { interaction, editReply } = createInteraction({ prompt: 'a fox' });
    await handlerFor(store, { generate })(interaction);
    expect(generate).not.toHaveBeenCalled();
    expect(editReply.mock.calls.at(-1)![0].content).toContain('at most 3 prompts');
  });

  it('retries a failed accounting write without generating again', async () => {
    const store = createStore();
    store.settleRequest.mockRejectedValueOnce(new Error('Mongo blip'));
    const generate = vi.fn(async () => ({
      bytes: png,
      extension: 'png',
      usage: {
        costMicrodollars: 8_000,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        webSearchRequests: 0,
      },
    }));
    const { interaction, editReply } = createInteraction({ prompt: 'a fox' });
    await handlerFor(store, { generate })(interaction);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(store.settleRequest).toHaveBeenCalledTimes(2);
    expect(editReply.mock.calls.at(-1)![0].files).toHaveLength(1);
  });

  it('spends nothing when shutdown starts while the feature lookup is pending', async () => {
    const store = createStore();
    let resolveLookup!: (value: []) => void;
    vi.mocked(store.agent!.disabled).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLookup = resolve;
      }),
    );
    const generate = vi.fn();
    const handler = handlerFor(store, { generate });
    const { interaction, editReply } = createInteraction({ prompt: 'a fox' });
    const running = handler(interaction);
    await vi.waitFor(() => expect(store.agent!.disabled).toHaveBeenCalled());
    const stopping = handler.shutdown();
    resolveLookup([]);
    await Promise.all([running, stopping]);
    expect(store.authorizeTurn).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(editReply.mock.calls.at(-1)![0].content).toContain('restarting');
  });

  it('keeps the caption within Discord limits for a long multi-line prompt', async () => {
    const store = createStore();
    const { interaction, editReply } = createInteraction({ prompt: 'x\n'.repeat(499) + 'x' });
    await handlerFor(store, {
      generate: async () => ({ bytes: png, extension: 'png', usage: undefined }),
    })(interaction);
    const delivered = editReply.mock.calls.at(-1)![0];
    expect(String(delivered.content).length).toBeLessThanOrEqual(2_000);
    expect(delivered.content).toContain('**Image cost:** Unknown');
    expect(store.settleRequest).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'usage_missing' }),
    );
  });
});
