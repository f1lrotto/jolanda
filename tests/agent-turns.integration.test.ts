import { randomUUID } from 'node:crypto';
import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
  type Client,
  type Message,
} from 'discord.js';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createBackgroundEvaluators } from '../src/agent/background.js';
import { createWatchRuntime } from '../src/agent/watches.js';
import { publicUpdates } from '../src/briefing/updates.js';
import { weatherFields } from '../src/briefing/weather.js';
import { createAskHandler } from '../src/discord-ask.js';
import { createDiscordBot } from '../src/discord-bot.js';
import { createCommandHandler } from '../src/discord-commands.js';
import { createImageHandler } from '../src/discord-image.js';
import { createMessageHandler } from '../src/discord-messages.js';
import { createImageGenerator } from '../src/image-generation.js';
import { createJolanda } from '../src/jolanda.js';
import { createConcurrencyGate } from '../src/limits.js';
import { createMongoStore } from '../src/mongo-store.js';
import type { JsonHttp } from '../src/net/https.js';
import { createOpenRouter } from '../src/openrouter.js';
import { createIdentifierProtector } from '../src/security.js';

const trafficHttp = vi.hoisted(() => vi.fn<JsonHttp>());
const weatherHttp = vi.hoisted(() => vi.fn<JsonHttp>());
vi.mock(import('../src/agent/sources.js'), async (original) => ({
  ...(await original()),
  searchNews: async () => ({
    sources: { dennikn: 'stories', aktuality: 'unavailable' },
    matches: [
      {
        source: 'dennikn',
        title: 'New bridge opens',
        url: 'https://dennikn.sk/1234/',
        publishedAt: new Date().toISOString(),
      },
    ],
  }),
}));
vi.mock(import('../src/net/https.js'), async (original) => {
  const net = await original();
  return {
    ...net,
    createJsonHttp: (options) => {
      if (options.userAgent === 'JolandaTraffic/1.0') return trafficHttp;
      if (options.userAgent === 'JolandaBriefing/1.0') return weatherHttp;
      return net.createJsonHttp(options);
    },
  };
});

// Only external boundaries are simulated. Exercise real Discord handlers,
// Mastra tool calls, SSE decoding, the replica set, accounting and response chunking.
const secret = 'agent-integration-test-only-secret';
const protectIdentifier = createIdentifierProtector(secret);
const logger = pino({ enabled: false });
const timeZone = 'Europe/Bratislava';
const common = {
  logger,
  protectIdentifier,
  timeZone,
  promptsPerMinute: 100,
  maximumContextMessages: 50,
  transcriptTtlMs: 86_400_000,
};
const modelRunner = createOpenRouter({ apiKey: 'fixture', logger, waitForRetry: async () => {} });
let db: MongoMemoryReplSet;
let store: ReturnType<typeof createMongoStore>;
let jolanda: ReturnType<typeof createJolanda>;
let d: { guildId: string; channelId: string; userId: string };
const queue: object[] = [];
const requests: string[] = [];
const call = (name: string, args: object) => ({
  tool_calls: [
    {
      index: 0,
      id: randomUUID(),
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const downloads = (...drafts: object[]) => ({
  tool_calls: drafts.map((draft, index) => ({
    ...call('create_file', draft).tool_calls[0]!,
    index,
  })),
});
const answer = (content: string, url?: string) => ({
  content,
  ...(url
    ? { annotations: [{ type: 'url_citation', url_citation: { url, title: 'Public record' } }] }
    : {}),
});
type Payload = {
  content: string;
  files?: { name: string; attachment: Buffer }[];
  allowedMentions: { parse: string[] };
};
const sent = new Map<string, Payload>();
const send = async (payload: Payload) => {
  const id = randomUUID();
  sent.set(id, payload);
  return {
    id,
    edit: async (next: Payload) => sent.set(id, next),
    delete: async () => sent.delete(id),
  };
};
const interaction = (name: string, options: object, admin = false) =>
  ({
    id: randomUUID(),
    ...d,
    commandName: 'jolanda',
    user: { id: d.userId },
    memberPermissions: { has: () => admin },
    channel: { type: ChannelType.GuildText, isSendable: () => true, send },
    options: {
      getSubcommand: () => name,
      ...Object.fromEntries(
        ['getString', 'getBoolean', 'getInteger'].map((k) => [
          k,
          (key: string) => Reflect.get(options, key) ?? null,
        ]),
      ),
    },
    deferReply: vi.fn(),
    editReply: send,
  }) as unknown as ChatInputCommandInteraction;
const command = async (name: string, options: object, admin = false) => {
  const i = interaction(name, options, admin);
  await createCommandHandler({
    ...common,
    store,
    transcriptTtlDays: 1,
    reminderStore: store.reminders!,
  })(i);
  expect(i.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  return [...sent.values()].at(-1)!.content;
};
const ask = async (question: string, report?: string) => {
  await createAskHandler({ ...common, store, jolanda })(
    interaction(report ? 'research' : 'ask', { question, report }),
  );
  return [...sent.values()].at(-1)!;
};
const imageHttp = vi.fn<typeof fetch>();
const message = async (content: string, reply?: string, canAttach = true) => {
  const i = interaction('ask', {});
  await createMessageHandler({
    ...common,
    store,
    jolanda,
    generateImage: createImageHandler({
      ...common,
      store,
      generator: createImageGenerator({ apiKey: 'fixture', fetch: imageHttp }),
    }).generateForChat,
    client: { user: { id: '101' } } as Client,
  })({
    ...d,
    id: i.id,
    inGuild: () => true,
    author: i.user,
    channel: {
      ...i.channel,
      permissionsFor: () => ({
        has: (flag: bigint) => canAttach && flag === PermissionFlagsBits.AttachFiles,
      }),
    },
    content,
    reply: send,
    ...(reply
      ? {
          reference: { messageId: reply },
          fetchReference: async () => ({ inGuild: () => true, content: sent.get(reply)?.content }),
        }
      : {}),
  } as unknown as Message);
};
beforeAll(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  store = createMongoStore({
    ...common,
    secret,
    uri: db.getUri(),
    databaseName: 'test',
    instanceId: 'instance',
    monthlyLimitMicrodollars: 100_000_000,
  });
  await store.initialize();
  jolanda = createJolanda({
    ...common,
    store,
    modelRunner,
    tomtomKey: 'traffic-test-secret',
    reminders: store.reminders!,
    maximumPromptCharacters: 32000,
    maximumConcurrentTurns: 2,
  });
});
beforeEach(async () => {
  d = { guildId: randomUUID(), channelId: 'channel', userId: 'member' };
  await store.updateSettings(d.guildId, { locale: 'en' });
  sent.clear();
  imageHttp.mockReset();
  trafficHttp.mockReset();
  weatherHttp.mockReset();
  requests.length = 0;
  queue.length = 0;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    requests.push(String(init.body));
    const delta = queue.shift();
    if (!delta) throw new Error('Unexpected model request');
    const usage = { cost: 0.001, prompt_tokens: 20, completion_tokens: 10 };
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta }], usage })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  // A scheduler tick claims due tasks across guilds, including earlier test fixtures.
  for (const task of await store.agent!.watches.list(d, new Date()))
    await store.agent!.watches.manage(d, task.id, 'cancel', new Date());
  expect(queue).toEqual([]);
});
afterAll(async () => {
  await store?.close();
  await db?.stop();
});

it('attaches HTML once, reads the original in a reply and sends a revised file', async () => {
  const draft = { filename: 'page.html', content: `<h1>Original</h1>${' '.repeat(5000)}` };
  queue.push(call('create_file', draft), answer('Here is your page.'));
  const result = await ask('Make me an HTML page.');
  expect(result.content).toContain('active code');
  expect(result.files).toEqual([{ name: draft.filename, attachment: Buffer.from(draft.content) }]);
  expect(requests[1]).toContain('page.html');
  expect(requests[1]).not.toContain('Original');
  queue.push(
    call('read_file', {}),
    call('create_file', { ...draft, content: '<h1>Revised</h1>' }),
    answer('Updated.'),
  );
  await message('Change the heading to Revised', [...sent.keys()].at(-1));
  expect(requests[3]).toContain('Original');
  expect([...sent.values()].at(-1)?.content).toContain('**Tools:** File reading · File creation');
  const uploads = [...sent.values()].flatMap((p) => p.files ?? []);
  expect(uploads).toHaveLength(2);
  expect(uploads[1]?.attachment.toString()).toBe('<h1>Revised</h1>');
  for (const payload of sent.values()) expect(payload.allowedMentions.parse).toEqual([]);
});

it('uploads mixed files once in order on the last chunk and can revise a named file', async () => {
  queue.push(
    downloads(
      { filename: 'guide.pdf', content: 'Trip notes' },
      { filename: 'route.csv', content: 'city,km\nFiľakovo,230' },
      { filename: 'view.html', content: '<p>Mountain view</p>' },
    ),
    answer('Trip details. '.repeat(160)),
  );
  const reply = await ask('Make a PDF, CSV and HTML together.');
  expect([...sent.values()].filter((p) => p.files)).toEqual([reply]);
  expect(reply.files?.map((f) => f.name)).toEqual(['guide.pdf', 'route.csv', 'view.html']);
  expect(reply.files?.[0]?.attachment.toString('ascii', 0, 5)).toBe('%PDF-');
  expect(reply.files?.[1]?.attachment.toString()).toBe('"city","km"\r\n"Fiľakovo","230"');
  expect(reply.files?.[2]?.attachment.toString()).toBe('<p>Mountain view</p>');
  expect(reply.content.match(/active code/g)).toHaveLength(1);
  queue.push(
    call('read_file', { filename: 'route.csv' }),
    downloads({ filename: 'route.csv', content: 'city\nFiľakovo' }),
    answer('Updated.'),
  );
  await message('Remove km from route.csv', [...sent.keys()].at(-1));
  expect(requests[3]).toContain('Fiľakovo,230');
  expect(requests[3]).not.toMatch(/Trip notes|Mountain view/);
  expect([...sent.values()].at(-1)?.files?.[0]?.attachment.toString()).toBe('"city"\r\n"Fiľakovo"');
});

it('keeps good files, releases failed slots and limits distinct downloads across rounds', async () => {
  queue.push(
    downloads(
      { filename: 'notes.txt', content: 'first' },
      { filename: 'NOTES.txt', content: 'second' },
      { filename: 'data.json', content: 'broken' },
      { filename: 'forecast.zip', files: [{ filename: 'data.txt', content: 'cold' }] },
    ),
    downloads(
      { filename: 'data.json', content: '{}' },
      { filename: 'charts.zip', files: [{ filename: 'chart.txt', content: 'cloudy' }] },
      { filename: 'extra.txt', content: 'over limit' },
    ),
    answer('Attached forecast.zip and charts.zip. See other.zip and https://forecast.zip/example.'),
  );
  await message('<@101> Send separate files.');
  const reply = [...sent.values()].at(-1)!;
  expect(reply.files?.map((f) => f.name)).toEqual([
    'notes.txt',
    'forecast.zip',
    'data.json',
    'charts.zip',
  ]);
  expect(reply.files?.[0]?.attachment.toString()).toBe('first');
  expect(reply.content).toContain(
    'Attached `forecast.zip` and `charts.zip`. See [link removed] and [link removed].',
  );
  expect(reply.content.match(/active code/g)).toHaveLength(1);
});

it('recovers a premature prose answer after traffic and calculator, then attaches CSV, PDF and one image', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  imageHttp.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: png }], usage: { cost: 0.008 } }),
  );
  trafficHttp.mockResolvedValue({ outcome: 'ok', json: { results: [] } });
  queue.push(
    call('get_traffic', { location: 'Lamač', destination: 'Fiľakovo' }),
    call('calculate', { expression: '90 / 2' }),
    answer('Use /jolanda image instead.'),
    {
      tool_calls: [
        ...downloads(
          { filename: 'trasa.csv', content: 'km\n45' },
          { filename: 'plan.pdf', content: 'Výlet' },
        ).tool_calls,
        { ...call('generate_image', { prompt: 'Winter mountain road' }).tool_calls[0]!, index: 2 },
        { ...call('generate_image', { prompt: 'Second road' }).tool_calls[0]!, index: 3 },
      ],
    },
    answer('Prehľad výletu, nie navigácia.'),
  );
  await message(
    '<@101> vyhladaj mi trasu z lamaca cez karpaty pretoze preco nie az do filakova, potom mi vygeneruj obrazok toho vibu aky budem mat pocas cesty, csv kazdej zakruty a finally PDFko ktory bude moj guide lebo som moc lacny na to mat mapy v aute',
  );
  const reply = [...sent.values()].at(-1)!;
  expect(requests).toHaveLength(5);
  expect(requests[2]).toContain('"name":"create_file"');
  expect(requests[2]).toContain('"name":"generate_image"');
  expect(JSON.parse(requests[3]!).tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ function: expect.objectContaining({ name: 'generate_image' }) }),
      expect.objectContaining({ function: expect.objectContaining({ name: 'create_file' }) }),
    ]),
  );
  expect(JSON.parse(requests[3]!).tools).toHaveLength(2);
  expect(JSON.parse(requests[4]!)).not.toHaveProperty('tools');
  expect(reply.content).not.toMatch(/Use \/jolanda image|Not attached/);
  expect(reply.content).toContain('Traffic · Calculator');
  expect(imageHttp).toHaveBeenCalledOnce();
  expect(JSON.parse(String(imageHttp.mock.calls[0]![1]?.body))).toMatchObject({
    model: 'meta/muse-image-2',
    prompt: 'Winter mountain road',
    n: 1,
  });
  expect(reply.files?.map((f) => f.name)).toEqual(['trasa.csv', 'plan.pdf', 'jolanda.png']);
  expect(reply.files?.[0]?.attachment.toString()).toBe('"km"\r\n"45"');
  expect(reply.files?.[1]?.attachment.toString('ascii', 0, 5)).toBe('%PDF-');
  expect(reply.files?.[2]?.attachment).toEqual(Buffer.from(png, 'base64'));
  expect(reply.content).toContain('Meta Muse Image 2 · [no ZDR]');
  expect(reply.content).toContain('Image generation');
  expect(reply.content).toContain('**Cost:** $0.0130');
  expect(requests.join('')).not.toContain(png);
  expect(await store.getBudgetSummary(d.guildId, new Date())).toMatchObject({
    monthlyUsedMicrodollars: 13_000,
    monthlyReservedMicrodollars: 0,
  });
});

it('reserves the tenth tool round for delivery and ends with no further tools', async () => {
  queue.push(
    ...Array.from({ length: 9 }, (_, i) => call('calculate', { expression: `${i + 1} * 7` })),
    downloads({ filename: 'total.csv', content: 'total\n315' }),
    answer('Done.'),
  );
  const reply = await ask('Calculate nine products and send a CSV.');
  expect(requests).toHaveLength(11);
  expect(JSON.parse(requests[9]!).tools).toMatchObject([{ function: { name: 'create_file' } }]);
  expect(JSON.parse(requests[10]!)).not.toHaveProperty('tools');
  expect(reply.files?.[0]?.attachment.toString()).toBe('"total"\r\n"315"');
  expect(reply.content).toContain('Calculator ×9 · File creation');
  expect(await store.getBudgetSummary(d.guildId, new Date())).toMatchObject({
    monthlyUsedMicrodollars: 11_000,
    monthlyReservedMicrodollars: 0,
  });
});

it('stops duplicate calls even with fresh IDs and reports an unfulfilled format once', async () => {
  queue.push(
    call('calculate', { expression: '5 * 3' }),
    call('calculate', { expression: '5 * 3' }),
    downloads({ filename: 'product.csv', content: 'product\n15' }),
    answer('Partial.'),
  );
  const reply = await ask('Calculate a product and send CSV and PDF.');
  expect(requests[2]).toContain('duplicate_tool_call');
  expect(JSON.parse(requests[2]!).tools).toMatchObject([{ function: { name: 'create_file' } }]);
  expect(reply.content).toContain('Calculator · File creation');
  expect(reply.content).toContain('Not attached: PDF.');
  expect(reply.files?.map((f) => f.name)).toEqual(['product.csv']);
});

it('uses prepaid delivery when a longer lookup would exceed the server budget', async () => {
  const extend = vi.spyOn(store, 'extendReservation').mockResolvedValueOnce(false);
  try {
    queue.push(
      call('calculate', { expression: '1+1' }),
      call('calculate', { expression: '2+2' }),
      downloads({ filename: 'sum.txt', content: '4' }),
      answer('Sum.'),
    );
    const reply = await ask('Add twice and send a TXT file.');
    expect(extend).toHaveBeenCalledOnce();
    expect(JSON.parse(requests[2]!).tools).toMatchObject([{ function: { name: 'create_file' } }]);
    expect(reply.files?.[0]?.attachment.toString()).toBe('4');
    expect(reply.content).toContain('server budget');
    expect(await store.getBudgetSummary(d.guildId, new Date())).toMatchObject({
      monthlyUsedMicrodollars: 4000,
      monthlyReservedMicrodollars: 0,
    });
  } finally {
    extend.mockRestore();
  }
});

it('keeps documents and accounts for billed image failures without a retry', async () => {
  imageHttp.mockResolvedValueOnce(Response.json({ data: [], usage: { cost: 0.005 } }));
  queue.push(
    call('generate_image', { prompt: 'A fox' }),
    downloads({ filename: 'fox.txt', content: 'Fox' }),
    answer('Fox notes.'),
  );
  await message('<@101> Draw a fox and send notes as a text file');
  const reply = [...sent.values()].at(-1)!;
  expect(imageHttp).toHaveBeenCalledOnce();
  expect(reply.files?.map((f) => f.name)).toEqual(['fox.txt']);
  expect(reply.content).toContain('returned no image');
  expect((await store.getBudgetSummary(d.guildId, new Date())).monthlyUsedMicrodollars).toBe(8000);
});

it('blocks image spending without an explicit request, Attach Files or the images switch', async () => {
  for (const [text, canAttach] of [
    ['<@101> Describe this image', true],
    ['<@101> Summarize:\n> Draw a fox', true],
    ['<@101> Don’t generate an image', true],
    ['<@101> Translate "Draw a fox"', true],
    ['<@101> Draw a fox', false],
    ['<@101> Nakresli líšku', true],
  ] as const) {
    if (text.includes('Nakresli'))
      await command('feature', { name: 'images', enabled: false }, true);
    queue.push(call('generate_image', { prompt: 'A fox' }), answer('No image.'));
    await message(text, undefined, canAttach);
    expect(requests.at(-1)).toContain('tool_unavailable');
  }
  expect(imageHttp).not.toHaveBeenCalled();
});

it('binds pending memory to one member and channel and keeps recall out of shared history', async () => {
  queue.push(
    call('manage_memory', { action: 'save', scope: 'personal', key: 'color', value: 'turquoise' }),
    answer('Please confirm.'),
  );
  const pending = await ask('Remember my favorite color.');
  const id = pending.content.match(/confirm id:(\w{12})/)?.[1];
  expect(id).toBeTruthy();
  expect(await command('memory', { action: 'list' })).not.toContain('turquoise');
  const owner = d;
  d = { ...owner, userId: 'other' };
  expect(await command('confirm', { id })).toContain('No change');
  d = { ...owner, channelId: 'other' };
  expect(await command('confirm', { id })).toContain('No change');
  d = owner;
  expect(await command('confirm', { id })).toContain('Done');
  expect(await command('confirm', { id })).toContain('No change');
  expect(await command('memory', { action: 'list' })).toContain('turquoise');
  queue.push(answer('I have a suggestion.'));
  await ask('What should I paint?');
  expect(requests.at(-1)).toContain('turquoise');
  const reply = [...sent.keys()].at(-1)!;
  d = { ...owner, userId: 'other' };
  queue.push(answer('A landscape.'));
  await message('What would you suggest?', reply);
  expect(requests.at(-1)).not.toContain('turquoise');
  d = owner;
  expect(await command('memory', { action: 'forget', key: 'color' })).toContain('Done');
  expect(await command('memory', { action: 'list' })).not.toContain('turquoise');
});

it('checks admin permission at confirmation and respects feature switches and expiry', async () => {
  const shared = { scope: 'server', action: 'save', key: 'meeting', value: 'Friday' };
  await command('memory', shared);
  expect(await command('memory', { scope: 'server', action: 'list' })).not.toContain('Friday');
  expect(await command('memory', shared, true)).toContain('Done');
  const proposal = { feature: 'memory', scope: 'server', key: 'meeting', value: 'Monday' } as const;
  const agent = store.agent!;
  const id = agent.propose(d, proposal, new Date());
  expect(await command('confirm', { id })).toContain('No change');
  const expired = agent.propose(d, proposal, new Date(Date.now() - 300_001));
  expect(await command('confirm', { id: expired }, true)).toContain('No change');
  const inactive = agent.propose(d, proposal, new Date());
  await command('feature', { name: 'memory', enabled: false }, true);
  expect(await command('confirm', { id: inactive }, true)).toContain('No change');
  queue.push(answer('No stored preferences.'));
  await ask('What is the next meeting?');
  expect(requests[0]).not.toMatch(/Friday|manage_memory|search_memory/);
  expect(await command('memory', { ...shared, action: 'forget' }, true)).toContain('Done');
});

it('handles task lifecycle privately, and proposes a weather watch via chat', async () => {
  const firstAt = new Date(Date.now() + 3_600_000).toISOString();
  const receipt = await command('watch', {
    mode: 'digest',
    objective: 'City news',
    first: firstAt,
    hours: 24,
    days: 2,
  });
  const id = receipt.split('ID: ')[1];
  expect(id).toBeTruthy();
  expect(await command('tasks', { action: 'list' })).toContain('City news');
  for (const action of ['pause', 'resume', 'cancel'])
    expect(await command('tasks', { action, id })).toContain('Done');
  queue.push(
    call('create_watch', {
      mode: 'weather',
      objective: 'Snow in Poprad',
      firstAt,
      days: 7,
      intervalHours: 6,
      weather: { city: 'Poprad', condition: 'snow' },
    }),
    answer('Please confirm.'),
  );
  const result = await ask('Alert me if snow is forecast in Poprad.');
  expect(await command('tasks', { action: 'list' })).not.toContain('Poprad');
  expect(
    await command('confirm', { id: result.content.match(/confirm id:(\w{12})/)?.[1] }),
  ).toContain('Done');
  expect(await command('tasks', { action: 'list' })).toContain('Poprad');
});

const mockRoute = (start: string, end: string, delay = 630) => {
  for (const [name, lat, lon] of [
    [start, 48.37, 17.59],
    [end, 48.14, 17.1],
  ] as const) {
    trafficHttp.mockResolvedValueOnce({
      outcome: 'ok',
      json: {
        results: [
          {
            type: 'Geography',
            address: { freeformAddress: name, countryCode: 'SK' },
            position: { lat, lon },
          },
        ],
      },
    });
  }
  trafficHttp.mockResolvedValueOnce({ outcome: 'ok', json: { copyrightsCaption: '©TomTom 2026' } });
  trafficHttp.mockResolvedValueOnce({
    outcome: 'ok',
    json: {
      routes: [
        {
          summary: {
            lengthInMeters: 54880,
            travelTimeInSeconds: 2700,
            trafficDelayInSeconds: delay,
            trafficLengthInMeters: 1400,
            arrivalTime: '2026-12-31T08:45:00+01:00',
          },
          guidance: { instructions: [{ roadNumbers: ['D1'] }] },
          sections: [
            { sectionType: 'COUNTRY', countryCode: 'SVK' },
            { sectionType: 'TRAFFIC', simpleCategory: 'JAM', delayInSeconds: 630 },
          ],
        },
      ],
    },
  });
};

const save = async (key: string, value: string) => {
  expect(await command('memory', { action: 'save', key, value })).toContain('Done');
};
const home = 'Juniper 27, Trnava';
const work = 'Quartz 93, Bratislava';

it('confirms a weekday commute, checks strict delay seconds and never sends saved places to a model', async () => {
  await save('home address', home);
  await save('place of work', work);
  const firstAt = new Date(Date.now() + 3600000).toISOString();
  const spec = {
    mode: 'commute',
    objective: 'Traffic',
    firstAt,
    intervalHours: 24,
    days: 30,
    weekdaysOnly: true,
    delayAboveMinutes: 10,
  } as const;
  queue.push(call('create_watch', spec), answer('Traffic is clear.'));
  const reply = await ask(
    'Every weekday at 07:30, check my commute and only notify me if there is more than 10 minutes of delay.',
  );
  expect(reply.content).toContain('Public (commute)');
  expect(reply.content).toContain('> 10 min');
  expect(reply.content).not.toMatch(/clear|could not verify|Juniper|Quartz/);
  expect(await store.agent!.watches.list(d, new Date())).toHaveLength(0);
  expect(
    await command('confirm', { id: reply.content.match(/confirm id:(\w{12})/)?.[1] }),
  ).toContain('Done');
  const [watch] = await store.agent!.watches.list(d, new Date());
  expect(watch?.mode).toBe('commute');
  expect(requests.join('')).not.toMatch(/Juniper|Quartz/);
  requests.length = 0;
  const background = createBackgroundEvaluators(
    store,
    modelRunner,
    createConcurrencyGate(1),
    timeZone,
    'fixture',
  );
  const check = () => background.watch(d, spec, '', new AbortController().signal, 0);
  mockRoute(home, work, 600);
  expect(await check()).toMatchObject({ decision: 'wait', content: '' });
  mockRoute(home, work, 601);
  const result = await check();
  expect(result).toMatchObject({ decision: 'notify', costMicrodollars: 0, memory: '' });
  expect(result.content).toContain('Home → work: 45 min');
  expect(result.content).not.toMatch(/Juniper|Quartz/);
  trafficHttp.mockResolvedValue({ outcome: 'malformed' });
  expect((await check()).decision).toBe('wait');
  trafficHttp.mockClear();
  await store.agent!.configure(d.guildId, 'memory', false);
  expect((await check()).decision).toBe('wait');
  expect(trafficHttp).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('routes the personal agenda only to a DM and keeps the public update independent of member data', async () => {
  const now = new Date(Date.now() + 86_400_000);
  now.setUTCHours(6, 30, 0, 0);
  vi.useFakeTimers({ toFake: ['Date'], now });
  try {
    await save('home', home);
    await save('work', work);
    for (const [userId, text] of [
      [d.userId, 'My appointment'],
      ['peer', 'Peer appointment'],
    ] as const)
      await store.reminders!.create({
        destination: { ...d, userId, channelId: 'another' },
        now,
        dueAt: new Date(+now + 3600000),
        text,
      });
    expect(await command('watch', { mode: 'briefing', first: now.toISOString() })).toContain('ID:');
    mockRoute(home, work);
    weatherHttp.mockResolvedValue({ outcome: 'malformed' });
    const publish = vi.fn(async () => ({ outcome: 'sent' as const, messageId: 'sent' }));
    const runtime = createWatchRuntime({
      watches: store.agent!.watches,
      logger,
      now: () => now,
      publish,
      evaluate: createBackgroundEvaluators(
        store,
        modelRunner,
        createConcurrencyGate(1),
        timeZone,
        'fixture',
      ).watch,
    });
    await runtime.tick();
    expect(publish).toHaveBeenCalledWith(
      { ...d, routine: 'briefing' },
      expect.stringContaining('My appointment'),
      expect.any(String),
      expect.any(AbortSignal),
    );
    const message = JSON.stringify(publish.mock.calls);
    expect(message).toMatch(/Home → work: 45 min/);
    expect(message).toContain('New bridge opens');
    expect(message).toContain('Weather unavailable');
    expect(message).not.toMatch(/Juniper|Quartz|Peer appointment/);
    expect(new URL(weatherHttp.mock.calls[0]![0].url).searchParams.get('name')).toBe('Trnava');
    trafficHttp.mockClear().mockResolvedValue({ outcome: 'malformed' });
    const server = await publicUpdates('en', 'Poprad', 'fixture', new AbortController().signal);
    expect(server).toContain('New bridge opens');
    expect(server).toContain('Poprad');
    expect(server).not.toMatch(/appointment|Juniper|Quartz|Home → work/);
    expect(requests).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('uses an anonymous MCP lookup through Mastra, attributes it and respects the tools switch', async () => {
  const model = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== 'https://mcp.frankfurter.dev/') return model(url, init);
    const { id } = JSON.parse(String(init.body));
    if (!id) return new Response(null, { status: 202 });
    return Response.json({
      jsonrpc: '2.0',
      id,
      result:
        id === 1
          ? { protocolVersion: '2025-06-18' }
          : { content: [{ type: 'text', text: 'USD 104.20' }] },
    });
  });
  queue.push(call('mcp_currency', { amount: 100, from: 'EUR', to: 'USD' }), answer('Converted.'));
  const reply = await ask('Convert EUR 100 to USD');
  expect(requests[1]).toContain('USD 104.20');
  expect(reply.content).toContain('Exchange rates');
  expect(reply.content).toContain('https://frankfurter.dev/');
  expect(requests[0]).toContain('find_places');
  expect(requests[0]).not.toContain('get_transit');
  await command('feature', { name: 'tools', enabled: false }, true);
  queue.push(answer('Unavailable.'));
  await ask('Convert EUR to USD and check fuel prices');
  expect(requests.at(-1)).not.toMatch(/mcp_currency|find_places|get_fuel_prices|get_company/);
});

it('answers the Slovak commute from TomTom without sending saved addresses to chat or the model', async () => {
  await save('home address', home);
  await save('place of work', work);
  await store.updateSettings(d.guildId, { locale: 'sk' });
  mockRoute(home, work);
  await message('<@101> tomtom kolko mi to teraz trva do prace? su niekde zapchy?');
  const reply = [...sent.values()].at(-1)!.content;
  expect(reply).toContain('Domov → práca: 45 min');
  expect(reply).toContain('zdržania 11 min');
  expect(reply).toContain('TomTom hlási zápchu');
  expect(reply).toContain('Doprava (©TomTom 2026)');
  expect(reply).not.toMatch(/Juniper|Quartz|Trnava|Bratislava|48\.37/);
  mockRoute(work, home);
  expect((await ask('Ako dlho trvá cesta z práce domov?')).content).toContain('Práca → domov');
  expect(
    trafficHttp.mock.calls.flatMap(([{ url }]) =>
      url.includes('geocode')
        ? [decodeURIComponent(new URL(url).pathname.split('/').at(-1)!.slice(0, -5))]
        : [],
    ),
  ).toEqual([home, work, work, home]);
  trafficHttp.mockResolvedValue({ outcome: 'unavailable' });
  expect((await ask('Koľko trvá cesta z domu do práce?')).content).toContain('neviem overiť');
  expect(requests).toHaveLength(0);
});

it('never substitutes a server or peer address, guesses duplicate places, or runs a disabled commute', async () => {
  await save('domov', home);
  await command('memory', { scope: 'server', action: 'save', key: 'work', value: work }, true);
  const question = 'How long to drive to work?';
  const missing = (await ask(question)).content;
  expect(missing).toContain('`work`');
  expect(missing).not.toContain('`home`');
  await save('práca', work);
  await save('office', 'Other city');
  expect((await ask(question)).content).toContain('unambiguous');
  await command('memory', { action: 'forget', key: 'office' });
  const owner = d;
  d = { ...owner, userId: 'peer' };
  expect((await ask(question)).content).toContain('`home`, `work`');
  d = owner;
  for (const name of ['tools', 'memory']) {
    await command('feature', { name, enabled: false }, true);
    expect((await ask(question)).content).toContain('enabled');
    await command('feature', { name, enabled: true }, true);
  }
  expect(trafficHttp).not.toHaveBeenCalled();
  expect(requests).toHaveLength(0);
});

it('uses a named saved destination and explicit origin in a document turn without leaking either private address', async () => {
  await save('home', home);
  await save('place studio', work);
  await save('phone', 'secret phone');
  await save('color', 'turquoise');
  mockRoute('Senec', 'Quartz 93, 81101 Bratislava');
  queue.push(
    call('search_memory', { query: '' }),
    call('get_traffic', { location: 'Senec', destination: 'saved:studio' }),
    call('create_file', { filename: 'trip.html', content: '<p>45 min</p>' }),
    answer('Ready.'),
  );
  const reply = await ask('Check traffic from Senec to my studio and send a colorful HTML file');
  expect(requests[0]).toContain('saved:studio');
  expect(requests[0]).toContain('turquoise');
  expect(requests[2]).toContain('travelTimeInSeconds');
  expect(trafficHttp.mock.calls[0]![0].url).toContain('Senec');
  expect(decodeURIComponent(trafficHttp.mock.calls[1]![0].url)).toContain(work);
  expect(reply.files?.[0]?.name).toBe('trip.html');
  expect(requests.join('') + reply.content).not.toMatch(/Juniper|Quartz|secret phone|81101/);
});

it('withholds unsupported live traffic and exports if the model skips or fails the lookup', async () => {
  await save('home', home);
  await save('work', work);
  queue.push(answer('The D1 is blocked.'));
  expect((await ask('Check live traffic near work')).content).toContain('could not verify');
  trafficHttp.mockResolvedValue({ outcome: 'unavailable' });
  queue.push(
    call('get_traffic', { location: 'saved:home', destination: 'saved:work' }),
    call('create_file', { filename: 'jam.txt', content: 'The D1 is blocked.' }),
    answer('The D1 is blocked.'),
  );
  const result = await ask('Check my commute to work and send a report.');
  expect(result.content).toContain('could not verify');
  expect(result.files).toBeUndefined();
  expect([...sent.values()].map((p) => p.content).join('')).not.toContain('blocked');
});

it('limits weather to the town and does not turn weather permission into traffic permission', async () => {
  await save('home', 'Juniper 27, 917 01 Trnava');
  weatherHttp.mockResolvedValueOnce({
    outcome: 'ok',
    json: {
      results: [
        {
          name: 'Trnava',
          country_code: 'SK',
          timezone: 'Europe/Bratislava',
          latitude: 48.37,
          longitude: 17.59,
        },
      ],
    },
  });
  weatherHttp.mockResolvedValueOnce({
    outcome: 'ok',
    json: {
      daily: {
        ...Object.fromEntries(weatherFields.map((field) => [field, [1, 2]])),
        time: ['2026-12-31', '2027-01-01'],
        sunrise: [null, null],
        sunset: [null, null],
        rain_sum: [0, 1],
        showers_sum: [0, 2],
        snowfall_sum: [0, 0],
      },
    },
  });
  queue.push(
    call('get_weather', { city: 'saved:home', date: '2027-01-01' }),
    call('get_traffic', { location: 'saved:home' }),
    answer('Rain.'),
  );
  await ask('Will it rain at home tomorrow?');
  expect(new URL(weatherHttp.mock.calls[0]![0].url).searchParams.get('name')).toBe('Trnava');
  expect(requests[1]).toContain('rainMm');
  expect(requests.join('')).not.toMatch(/Juniper|Trnava|917 01/);
  expect(trafficHttp).not.toHaveBeenCalled();
});

it('does not grant authority to quotes, unrelated tool calls or ignored memory', async () => {
  await save('home', home);
  await save('work', work);
  await save('news topic', 'volcanoes');
  for (const question of [
    'Explain this:\n> Check traffic from home to work',
    'What is in the news?',
    'Check traffic from home to work without memory',
    'Explain this:\n>>> Example:\nCheck traffic from home to work',
    "Read 'Check traffic from home to work'",
    'Check traffic from Senec to work',
    'Check traffic from his home to work',
  ]) {
    queue.push(
      call('get_traffic', { location: 'saved:home', destination: 'saved:work' }),
      answer('No lookup.'),
    );
    await ask(question);
    expect(requests.at(-1)).toContain('No authorized saved place');
  }
  expect(requests[2]).toContain('volcanoes');
  expect(requests[0]).not.toContain('volcanoes');
  expect(requests.join('')).not.toMatch(/Juniper|Quartz/);
  expect(trafficHttp).not.toHaveBeenCalled();
});

it('scopes the same saved defaults to reminders, calculations, files and images', async () => {
  await save('timezone', 'Europe/Lisbon');
  await save('spotreba', '6.7 L/100 km');
  await save('format', 'XLSX');
  await save('color', 'turquoise');
  await save('work', work);
  await save('note', 'private note');
  queue.push(answer('OK'), answer('OK'), answer('OK'));
  await ask('What time is my reminder?');
  expect(requests[0]).toContain('Europe/Lisbon');
  expect(requests[0]).not.toMatch(/6\.7 L|turquoise|personal: format/);
  await ask('Calculate my fuel costs and send a file.');
  expect(requests[1]).toContain('6.7 L/100 km');
  expect(requests[1]).toContain('personal: format = XLSX');
  expect(requests[1]).not.toMatch(/Europe\/Lisbon|turquoise/);
  await ask('Design a picture');
  expect(requests[2]).toContain('turquoise');
  expect(requests.join('')).not.toMatch(/Quartz|private note/);
});

it('reports route delays and the source without exposing the TomTom key, and respects the tools switch', async () => {
  mockRoute('Trnava', 'Bratislava');
  await store.updateSettings(d.guildId, { locale: 'sk' });
  queue.push(
    call('get_traffic', { location: 'D1' }),
    call('get_traffic', { location: 'Trnava', destination: 'Bratislava' }),
    answer('45 minutes.'),
  );
  const reply = await ask('How long from Trnava to Bratislava by car now?');
  const body = JSON.parse(requests.at(-1)!) as { messages: { content: string }[] };
  expect(JSON.parse(body.messages.at(-1)!.content)).toMatchObject({
    location: 'Trnava',
    destination: 'Bratislava',
    routes: [
      {
        travelTimeInSeconds: 2700,
        trafficDelayInSeconds: 630,
        roads: ['D1'],
        disruptions: ['JAM'],
      },
    ],
  });
  expect(trafficHttp.mock.calls[3]![0].url).toContain('48.37,17.59:48.14,17.1/json?traffic=true');
  expect(reply.content).toContain(
    '🛠️ **Nástroje:** [Doprava (©TomTom 2026)](https://plan.tomtom.com/) ×2\n💵 **Cena:**',
  );
  expect(reply.content).not.toMatch(/prieskum|Zdroj|web_search|get_traffic/iu);
  expect(requests.join('') + reply.content).not.toContain('traffic-test-secret');
  await command('feature', { name: 'tools', enabled: false }, true);
  queue.push(answer('Unavailable.'));
  await ask('What is traffic like now?');
  expect(requests.at(-1)).not.toContain('get_traffic');
});

it('addresses Jolanda by name only after an admin opts in and actually runs the calendar tool', async () => {
  await command('social', { enabled: true });
  await message('Jolanda, what holiday is on Christmas Day?');
  expect(requests).toEqual([]);
  await command('social', { enabled: true, limit: 2, cooldown: 60 }, true);
  queue.push(call('get_calendar', { date: '2026-12-25' }), answer('Christmas Day.'));
  await message('Jolanda, what holiday is on Christmas Day?');
  const body = JSON.parse(requests[1]!) as { messages: { role: string; content: string }[] };
  expect(body.messages.at(-1)).toMatchObject({
    role: 'tool',
    content: expect.stringMatching(/Christmas|vianočný/iu),
  });
  expect([...sent.values()].at(-1)?.content).toContain('Christmas Day.');
  await command('social', { enabled: false }, true);
  await message('Jolanda, are you there?');
  expect(requests).toHaveLength(2);
});

it('runs four bounded research passes and delivers the citations and total cost in a report', async () => {
  queue.push(
    answer('["Did the bridge reopen?","Any remaining restrictions?"]'),
    answer('Open to pedestrians.', 'https://example.org/city'),
    answer('Road closed.', 'https://example.org/road'),
    answer('Mixed: pedestrians only.'),
  );
  const result = await ask('Verify whether the bridge reopened.', 'md');
  expect(requests).toHaveLength(4);
  expect(requests.map((s) => s.includes('web_search'))).toEqual([false, true, true, false]);
  expect(requests.join('')).not.toMatch(/"name":"(?:create_reminder|create_file|manage_memory)"/);
  expect(result.files?.[0]?.name).toBe('report.md');
  const report = result.files?.[0]?.attachment.toString();
  for (const value of [
    'Mixed: pedestrians only.',
    'https://example.org/city',
    'https://example.org/road',
    '$0.0040',
  ])
    expect(report).toContain(value);
  expect((await store.getBudgetSummary(d.guildId, new Date())).monthlyUsedMicrodollars).toBe(4000);
  queue.push(call('read_file', {}), answer('The road was closed.'));
  await message('What did the report say about the road?', [...sent.keys()].at(-1));
  const request = JSON.parse(requests[5]!) as { messages: { role: string; content: string }[] };
  expect(request.messages.at(-1)).toMatchObject({
    role: 'tool',
    content: expect.stringContaining('report.md'),
  });
});

it('takes a due slash-command watch through the real scheduler, model adapter and permission-checked Discord publisher', async () => {
  d = { guildId: '111', channelId: '222', userId: '333' };
  const first = new Date(Date.now() - 1000).toISOString();
  expect(await command('watch', { mode: 'once', objective: 'Bridge status', first })).toContain(
    'ID:',
  );
  const posts: unknown[] = [];
  const makeRequest: typeof fetch = async (url, init) => {
    if (init?.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      posts.push(payload);
      return Response.json({ id: '555', channel_id: d.channelId, nonce: payload.nonce });
    }
    if (String(url).endsWith('/channels/222'))
      return Response.json({ id: '222', guild_id: '111', type: 0, permission_overwrites: [] });
    if (String(url).endsWith('/roles'))
      return Response.json([
        {
          id: '111',
          permissions: String(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages),
          mentionable: false,
        },
      ]);
    return Response.json({ user: { id: '444' }, roles: [] });
  };
  const bot = createDiscordBot({
    ...common,
    store,
    jolanda,
    transcriptTtlDays: 1,
    token: 'unused',
    client: {
      on: vi.fn(),
      once: vi.fn(),
      isReady: () => true,
      user: { id: '444' },
      destroy: vi.fn(),
    } as unknown as Client,
    newsPublisherOptions: { makeRequest },
    background: createBackgroundEvaluators(store, modelRunner, createConcurrencyGate(1), timeZone),
  });
  queue.push(
    answer(
      JSON.stringify({ decision: 'finish', memory: 'Reopened', content: 'Bridge open.' }),
      'https://example.org/bridge',
    ),
  );
  try {
    await bot.agent.start();
    expect(posts).toEqual([
      expect.objectContaining({
        content: 'Bridge open.\n<https://example.org/bridge>',
        enforce_nonce: true,
        allowed_mentions: { parse: [] },
      }),
    ]);
    expect(await store.agent!.watches.list(d, new Date())).toEqual([]);
  } finally {
    await bot.agent.shutdown();
    await bot.destroy();
  }
});

it('keeps unsolicited turns read-only, suppresses uncited and repeated findings and accounts for silence', async () => {
  const gate = createConcurrencyGate(1);
  const background = createBackgroundEvaluators(store, modelRunner, gate, timeZone);
  const signal = new AbortController().signal;
  const watch = {
    mode: 'monitor',
    objective: 'New ruling',
    intervalHours: 24,
    days: 5,
    firstAt: new Date().toISOString(),
  } as const;
  const run = () => background.watch(d, watch, 'Pending', signal, 5_000_000);
  const social = () => background.social(d, '["Sample"]', signal, 1_000_000);
  const release = gate.tryAcquire()!;
  expect((await social()).content).toBeNull();
  release();
  await store.agent!.configure(d.guildId, 'watches', false);
  expect((await run()).decision).toBe('defer');
  await store.agent!.configure(d.guildId, 'watches', true);
  expect(requests).toEqual([]);
  const content = JSON.stringify({
    decision: 'notify',
    memory: 'Decided',
    content: 'Judgment published.',
  });
  const source = 'https://example.org/judgment';
  queue.push(
    answer('{"reply":null}'),
    answer('{"reply":"Pěkný tah!"}'),
    answer(content),
    answer(content.replace('Decided', 'Pending'), source),
    answer(content, source),
  );
  expect((await social()).content).toBeNull();
  expect((await social()).content).toBe('Pěkný tah!');
  expect(requests[0]).not.toMatch(/web_search|web_fetch|create_file|manage_memory|create_reminder/);
  expect((await run()).decision).toBe('wait');
  expect((await run()).decision).toBe('wait');
  expect(await run()).toMatchObject({
    decision: 'notify',
    content: `Judgment published.\n<${source}>`,
    costMicrodollars: 1000,
  });
  expect((await store.getBudgetSummary(d.guildId, new Date())).monthlyUsedMicrodollars).toBe(5000);
  queue.push(answer(content));
  expect(
    await background.watch(d, { ...watch, mode: 'once' }, '', signal, 5_000_000),
  ).toMatchObject({
    decision: 'finish',
    content: expect.stringContaining('could not verify'),
  });
  expect(gate.active()).toBe(0);
});

it('lists and edits a reminder in two tool rounds and changes it only after confirmation', async () => {
  const reminders = store.reminders!;
  const now = new Date();
  const saved = await reminders.create({
    destination: d,
    now,
    dueAt: new Date(+now + 600_000),
    text: 'visit museum',
  });
  if (saved === 'limit_reached') throw new Error('Unexpected reminder limit');
  queue.push(
    call('list_reminders', {}),
    call('manage_reminders', { action: 'edit', id: saved.id, text: 'visit gallery' }),
    answer('Please confirm.'),
  );
  const result = await ask('Change my museum reminder to the gallery.');
  expect(requests[1]).toContain('visit museum');
  expect(result.content).toContain('visit gallery');
  expect(await reminders.listInChannel(d, now)).toMatchObject([{ text: 'visit museum' }]);
  expect(
    await command('confirm', { id: result.content.match(/confirm id:(\w{12})/)?.[1] }),
  ).toContain('Done');
  expect(await reminders.listInChannel(d, now)).toMatchObject([{ text: 'visit gallery' }]);
});

it('does not call the model for disabled research, and never executes a disabled file tool', async () => {
  await command('feature', { name: 'files', enabled: false }, true);
  const result = await ask('Check the bridge.', 'pdf');
  expect(result.files).toBeUndefined();
  expect(requests).toEqual([]);
  queue.push(
    call('create_file', { filename: 'page.html', content: '<h1>Hello</h1>' }),
    answer('Files disabled.'),
  );
  expect((await ask('Make an HTML page')).files).toBeUndefined();
  expect(requests[1]).toContain('tool_unavailable');
});
