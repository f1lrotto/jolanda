import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type NewsInput = { store: unknown; publisher: unknown; enabled: boolean; logger: unknown };
type ReminderInput = { store: unknown; publisher: unknown; logger: unknown };
type BriefingInput = ReminderInput & {
  reminders: unknown;
  locale: (guildId: string) => Promise<string>;
};

const state = vi.hoisted(() => ({ current: undefined as Harness | undefined }));

vi.mock('dotenv', () => ({ config: vi.fn() }));
vi.mock('../src/config.js', () => ({ loadConfig: () => state.current!.config }));
vi.mock('../src/security.js', () => ({
  createIdentifierProtector: () => (value: string) => `protected:${value}`,
  safeError: (error: unknown) => ({ type: error instanceof Error ? error.name : typeof error }),
}));
vi.mock('../src/logger.js', () => ({ createAppLogger: () => state.current!.logger }));
vi.mock('../src/mongo-store.js', () => ({ createMongoStore: () => state.current!.store }));
vi.mock('../src/openrouter.js', () => ({ createOpenRouter: () => state.current!.modelRunner }));
vi.mock('../src/jolanda.js', () => ({ createJolanda: () => state.current!.jolanda }));
vi.mock('../src/reel-downloader.js', () => ({
  createReelDownloader: () => state.current!.downloader,
}));
vi.mock('../src/discord-reel-transport.js', () => ({
  createReelDiscordTransport: () => state.current!.transport,
}));
vi.mock('../src/discord-reels.js', () => ({ createDiscordReels: () => state.current!.reels }));
vi.mock('../src/discord-bot.js', () => ({
  createDiscordBot: (input: unknown) => {
    state.current!.discordInput = input;
    return state.current!.discord;
  },
}));
vi.mock('../src/news/index.js', () => ({
  createNewsRuntime: (input: NewsInput) => {
    state.current!.newsInput = input;
    return state.current!.news;
  },
}));
vi.mock('../src/reminder-runtime.js', () => ({
  createReminderRuntime: (input: ReminderInput) => {
    state.current!.reminderInput = input;
    return state.current!.reminders;
  },
}));
vi.mock('../src/briefing/index.js', () => ({
  createBriefingRuntime: (input: BriefingInput) => {
    state.current!.briefingInput = input;
    return state.current!.briefing;
  },
}));

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const makeHarness = (
  options: {
    login?: Promise<void>;
    loginError?: Error;
    runtimeStartError?: Error;
    downloaderError?: Error;
  } = {},
) => {
  const events: string[] = [];
  const asyncEvent = (name: string, error?: Error, wait?: Promise<void>) =>
    vi.fn(async () => {
      events.push(name);
      await wait;
      if (error) throw error;
    });
  const event = (name: string) =>
    vi.fn(() => {
      events.push(name);
    });
  const runtime = (name: string, startError?: Error) => ({
    start: asyncEvent(`${name}.start`, startError),
    shutdown: asyncEvent(`${name}.shutdown`),
  });
  const store = {
    initialize: asyncEvent('store.initialize'),
    close: asyncEvent('store.close'),
    getSettings: vi.fn(async () => ({ locale: 'en' })),
    releases: {},
    briefing: {},
    reminders: {},
    news: {},
    reels: {},
  };
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
  return {
    events,
    config: {
      BRIEFING_MAX_CITIES: 5,
      NEWS_ENABLED: true,
      INSTAGRAM_REELS_ENABLED: Boolean(options.downloaderError),
      INSTAGRAM_YT_DLP_PATH: '/yt-dlp',
      INSTAGRAM_FFPROBE_PATH: '/ffprobe',
      INSTAGRAM_FFMPEG_PATH: '/ffmpeg',
      INSTAGRAM_REELS_MAX_BYTES: 10_000,
      INSTAGRAM_REELS_JOB_TIMEOUT_MS: 1_000,
      DATA_PROTECTION_SECRET: 'a'.repeat(32),
      DISCORD_TOKEN: 'token',
      LOG_LEVEL: 'error' as const,
      JOLANDA_TIME_ZONE: 'Europe/Bratislava',
      MAX_CONCURRENT_TURNS: 2,
      MAX_CONTEXT_MESSAGES: 50,
      MAX_PROMPT_CHARACTERS: 32_000,
      MONGODB_DB_NAME: 'jolanda',
      MONGODB_URI: 'mongodb://fixture',
      NODE_ENV: 'test' as const,
      OPENROUTER_API_KEY: 'key',
      OPENROUTER_APP_URL: undefined,
      PROMPTS_PER_MINUTE: 3,
      TRANSCRIPT_TTL_DAYS: 7,
      monthlySpendLimitMicrodollars: 10_000_000,
      transcriptTtlMs: 604_800_000,
    },
    logger,
    store,
    modelRunner: {},
    jolanda: { shutdown: asyncEvent('jolanda.shutdown') },
    downloader: { initialize: asyncEvent('downloader.initialize', options.downloaderError) },
    transport: {},
    reels: { shutdown: asyncEvent('reels.shutdown') },
    discord: {
      newsPublisher: {},
      reminderPublisher: {},
      briefingPublisher: {},
      start: asyncEvent('discord.start', options.loginError, options.login),
      stopAccepting: event('discord.stopAccepting'),
      images: { shutdown: asyncEvent('images.shutdown') },
      drain: asyncEvent('discord.drain'),
      destroy: event('discord.destroy'),
    },
    news: runtime('news', options.runtimeStartError),
    reminders: runtime('reminders'),
    briefing: runtime('briefing'),
    discordInput: undefined as unknown,
    newsInput: undefined as NewsInput | undefined,
    reminderInput: undefined as ReminderInput | undefined,
    briefingInput: undefined as BriefingInput | undefined,
  };
};
type Harness = ReturnType<typeof makeHarness>;

const { main } = await import('../src/index.js');
const applications: Awaited<ReturnType<typeof main>>[] = [];

beforeEach(() => {
  state.current = makeHarness();
});

afterEach(async () => {
  for (const application of applications.splice(0)) await application.shutdown('test cleanup');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  state.current = undefined;
});

describe('application composition', () => {
  it('starts the composed runtimes and drains them before shared dependencies', async () => {
    const h = state.current!;
    const application = await main();
    applications.push(application);

    expect(h.events.slice(0, 5)).toEqual([
      'store.initialize',
      'discord.start',
      'news.start',
      'reminders.start',
      'briefing.start',
    ]);
    expect(h.discordInput).toEqual(expect.objectContaining({ store: h.store, jolanda: h.jolanda }));
    expect(h.newsInput?.store).toBe(h.store.news);
    expect(h.newsInput?.publisher).toBe(h.discord.newsPublisher);
    expect(h.newsInput?.enabled).toBe(true);
    expect(h.newsInput?.logger).toBe(h.logger);
    expect(h.reminderInput?.store).toBe(h.store.reminders);
    expect(h.reminderInput?.publisher).toBe(h.discord.reminderPublisher);
    expect(h.reminderInput?.logger).toBe(h.logger);
    expect(h.briefingInput?.store).toBe(h.store.briefing);
    expect(h.briefingInput?.publisher).toBe(h.discord.briefingPublisher);
    expect(h.briefingInput?.reminders).toBe(h.store.reminders);
    expect(h.briefingInput?.logger).toBe(h.logger);
    await expect(h.briefingInput!.locale('guild')).resolves.toBe('en');
    expect(h.store.getSettings).toHaveBeenCalledWith('guild');

    await application.shutdown('test');
    expect(h.events.slice(5)).toEqual([
      'discord.stopAccepting',
      'news.shutdown',
      'reminders.shutdown',
      'briefing.shutdown',
      'jolanda.shutdown',
      'images.shutdown',
      'reels.shutdown',
      'discord.drain',
      'discord.destroy',
      'store.close',
    ]);
  });

  it('cleans up every runtime when startup fails', async () => {
    const failure = new Error('news startup failed');
    const h = makeHarness({ runtimeStartError: failure });
    state.current = h;

    await expect(main()).rejects.toBe(failure);
    expect(h.events.slice(-10)).toEqual([
      'discord.stopAccepting',
      'news.shutdown',
      'reminders.shutdown',
      'briefing.shutdown',
      'jolanda.shutdown',
      'images.shutdown',
      'reels.shutdown',
      'discord.drain',
      'discord.destroy',
      'store.close',
    ]);
  });

  it('closes initialized state when the optional downloader fails validation', async () => {
    const failure = new Error('invalid downloader');
    const h = makeHarness({ downloaderError: failure });
    state.current = h;

    await expect(main()).rejects.toBe(failure);
    expect(h.events).toEqual([
      'store.initialize',
      'downloader.initialize',
      'jolanda.shutdown',
      'store.close',
    ]);
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'reels_startup_failed' }),
    );
  });

  it('does not start runtimes when a signal wins the login race', async () => {
    const login = deferred();
    const h = makeHarness({ login: login.promise });
    state.current = h;
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const starting = main();
    await vi.waitFor(() => expect(h.discord.start).toHaveBeenCalledOnce());
    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    login.resolve();
    applications.push(await starting);

    expect(h.news.start).not.toHaveBeenCalled();
    expect(h.reminders.start).not.toHaveBeenCalled();
    expect(h.briefing.start).not.toHaveBeenCalled();
    expect(h.events.indexOf('discord.drain')).toBeLessThan(h.events.indexOf('store.close'));
  });

  it('reports failed signal drainage without closing Mongo on unsettled turns', async () => {
    const h = state.current!;
    h.jolanda.shutdown.mockImplementationOnce(async () => {
      h.events.push('jolanda.shutdown');
      throw new Error('settlement failed');
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    await main();

    process.emit('SIGINT');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(h.discord.drain).toHaveBeenCalledOnce();
    expect(h.discord.destroy).not.toHaveBeenCalled();
    expect(h.store.close).not.toHaveBeenCalled();
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'shutdown_failed', signal: 'SIGINT' }),
    );
  });
});
