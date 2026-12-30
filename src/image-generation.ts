import { z } from 'zod';
import type { Locale } from './i18n/plural.js';
import type { Usage } from './types.js';

export const imageModelIds = ['flux-3-klein', 'muse-image-2', 'gpt-image-2.5-flare'] as const;
export type ImageModelId = (typeof imageModelIds)[number];

/**
 * Image models are picked per request and never share the chat model setting. None of these
 * endpoints offers Zero Data Retention, so every request denies training data collection only.
 * Reservations are about five times the observed cost of one image, so a normal generation
 * never exceeds its hold on the server budget.
 */
export const imageModelCatalog = {
  'flux-3-klein': {
    label: 'FLUX 3 Klein',
    detail: { en: 'default · 768', sk: 'predvolený · 768' },
    openRouterId: 'black-forest-labs/flux-3-image-klein',
    options: { resolution: '768' },
    reservationMicrodollars: 40_000,
  },
  'muse-image-2': {
    label: 'Meta Muse Image 2',
    detail: { en: 'alternative', sk: 'alternatíva' },
    openRouterId: 'meta/muse-image-2',
    options: {},
    reservationMicrodollars: 60_000,
  },
  'gpt-image-2.5-flare': {
    label: 'GPT Image 2.5 Flare',
    detail: { en: 'low quality', sk: 'nízka kvalita' },
    openRouterId: 'openai/gpt-image-2.5-flare',
    options: { quality: 'low' },
    reservationMicrodollars: 40_000,
  },
} as const satisfies Record<
  ImageModelId,
  {
    label: string;
    detail: Record<Locale, string>;
    openRouterId: string;
    options: Record<string, string>;
    reservationMicrodollars: number;
  }
>;

export const defaultImageModel: ImageModelId = 'flux-3-klein';
export const maximumImagePromptCharacters = 1_000;
export const imageGenerationTimeoutMs = 120_000;
export const maximumConcurrentImageGenerations = 2;
// Discord's attachment limit for bots in servers without boosts.
export const maximumDiscordImageBytes = 10 * 1024 * 1024;
const maximumResponseBytes = 24 * 1024 * 1024;

export const isImageModelId = (value: string): value is ImageModelId =>
  imageModelIds.some((id) => id === value);

export type ImageFailureCategory =
  | 'rejected'
  | 'no_image'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'invalid_response'
  | 'too_large'
  | 'cancelled';

export class ImageGenerationError extends Error {
  readonly category: ImageFailureCategory;
  readonly status?: number;
  readonly code?: number;
  /** Charged usage when the provider billed the request before it failed locally. */
  readonly usage?: Usage;

  constructor(
    category: ImageFailureCategory,
    details: { status?: number; code?: number; usage?: Usage } = {},
  ) {
    super(`Image generation failed (${category})`);
    this.name = 'ImageGenerationError';
    this.category = category;
    if (details.status !== undefined) this.status = details.status;
    if (details.code !== undefined) this.code = details.code;
    if (details.usage) this.usage = details.usage;
  }
}

const formats = [
  { extension: 'png', matches: (b: Buffer) => b.readUInt32BE(0) === 0x89504e47 },
  { extension: 'jpg', matches: (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    extension: 'webp',
    matches: (b: Buffer) =>
      b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  },
  { extension: 'gif', matches: (b: Buffer) => b.toString('latin1', 0, 4) === 'GIF8' },
] as const;

// The file name comes from the bytes, never from the provider's media type label.
export const imageExtension = (bytes: Buffer) =>
  bytes.length >= 12 ? formats.find((format) => format.matches(bytes))?.extension : undefined;

const imagesSchema = z.object({
  data: z.array(z.object({ b64_json: z.string().nullish() })),
});

const categoryForStatus = (status: number): ImageFailureCategory => {
  if ([408, 504, 524].includes(status)) return 'timeout';
  if (status === 429) return 'rate_limited';
  if ([400, 403, 422].includes(status)) return 'rejected';
  return 'unavailable';
};

const record = (value: unknown) =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
const count = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

// Read the charge on its own, so a malformed image payload never hides a billed request.
const usageFrom = (body: unknown): Usage | undefined => {
  const usage = record(record(body)?.usage);
  const cost = usage?.cost;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) return undefined;
  return {
    costMicrodollars: Math.ceil(cost * 1_000_000),
    promptTokens: count(usage?.prompt_tokens),
    completionTokens: count(usage?.completion_tokens),
    reasoningTokens: 0,
    webSearchRequests: 0,
  };
};

export type GeneratedImage = {
  bytes: Buffer;
  extension: string;
  /** Undefined when OpenRouter did not report the cost. */
  usage: Usage | undefined;
};

export type ImageGenerator = {
  generate: (input: {
    model: ImageModelId;
    prompt: string;
    signal: AbortSignal;
  }) => Promise<GeneratedImage>;
};

export const createImageGenerator = (input: {
  apiKey: string;
  appUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): ImageGenerator => ({
  generate: async ({ model, prompt, signal }) => {
    const definition = imageModelCatalog[model];
    const timeout = AbortSignal.timeout(input.timeoutMs ?? imageGenerationTimeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    const aborted = () =>
      new ImageGenerationError(timeout.aborted && !signal.aborted ? 'timeout' : 'cancelled');
    let response: Response;
    try {
      response = await (input.fetch ?? fetch)('https://openrouter.ai/api/v1/images', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${input.apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'Jolanda Discord Bot',
          ...(input.appUrl ? { 'HTTP-Referer': input.appUrl } : {}),
        },
        // One image from the chosen model only: no provider fallback and no other model.
        body: JSON.stringify({
          model: definition.openRouterId,
          prompt,
          n: 1,
          ...definition.options,
          provider: { data_collection: 'deny', allow_fallbacks: false },
        }),
        signal: combined,
      });
    } catch {
      if (combined.aborted) throw aborted();
      throw new ImageGenerationError('unavailable');
    }

    const length = Number(response.headers.get('content-length') ?? 0);
    if (length > maximumResponseBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new ImageGenerationError('invalid_response', { status: response.status });
    }
    let body: unknown;
    try {
      const text = await response.text();
      if (text.length > maximumResponseBytes) throw new ImageGenerationError('invalid_response');
      body = JSON.parse(text);
    } catch (error) {
      if (combined.aborted) throw aborted();
      if (!response.ok)
        throw new ImageGenerationError(categoryForStatus(response.status), {
          status: response.status,
        });
      if (error instanceof ImageGenerationError) throw error;
      throw new ImageGenerationError('invalid_response', { status: response.status });
    }

    const usage = usageFrom(body);
    const charged = usage ? { usage } : {};
    // Only numeric codes are kept; provider messages and string codes may echo the prompt.
    const envelope = record(record(body)?.error);
    if (!response.ok || envelope) {
      const code = typeof envelope?.code === 'number' ? envelope.code : undefined;
      const status = response.ok ? (code ?? 502) : response.status;
      throw new ImageGenerationError(categoryForStatus(status), {
        status,
        ...(code === undefined ? {} : { code }),
        ...charged,
      });
    }
    const parsed = imagesSchema.safeParse(body);
    if (!parsed.success) throw new ImageGenerationError('invalid_response', charged);
    const encoded = parsed.data.data.find((image) => image.b64_json)?.b64_json;
    if (!encoded) throw new ImageGenerationError('no_image', charged);
    const bytes = Buffer.from(encoded, 'base64');
    const extension = imageExtension(bytes);
    if (!extension) throw new ImageGenerationError('invalid_response', charged);
    if (bytes.length > maximumDiscordImageBytes)
      throw new ImageGenerationError('too_large', charged);
    return { bytes, extension, usage };
  },
});
