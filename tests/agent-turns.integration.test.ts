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
import { createAskHandler } from '../src/discord-ask.js';
import { createDiscordBot } from '../src/discord-bot.js';
import { createCommandHandler } from '../src/discord-commands.js';
import { createMessageHandler } from '../src/discord-messages.js';
import { createJolanda } from '../src/jolanda.js';
import { createConcurrencyGate } from '../src/limits.js';
import { createMongoStore } from '../src/mongo-store.js';
import type { JsonHttp } from '../src/net/https.js';
import { createOpenRouter } from '../src/openrouter.js';
import { createIdentifierProtector } from '../src/security.js';

const trafficHttp = vi.hoisted(() => vi.fn<JsonHttp>());
vi.mock(import('../src/net/https.js'), async (original) => {
  const net = await original();
  return {
    ...net,
    createJsonHttp: (options) =>
      options.userAgent === 'JolandaTraffic/1.0' ? trafficHttp : net.createJsonHttp(options),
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
const message = async (content: string, reply?: string) => {
  const i = interaction('ask', {});
  await createMessageHandler({
    ...common,
    store,
    jolanda,
    client: { user: { id: '101' } } as Client,
  })({
    ...d,
    id: i.id,
    inGuild: () => true,
    author: i.user,
    channel: i.channel,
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
afterEach(() => {
  vi.unstubAllGlobals();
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
  const uploads = [...sent.values()].flatMap((p) => p.files ?? []);
  expect(uploads).toHaveLength(2);
  expect(uploads[1]?.attachment.toString()).toBe('<h1>Revised</h1>');
  for (const payload of sent.values()) expect(payload.allowedMentions.parse).toEqual([]);
});

it('shows the actual attachment name as code without allowing lookalike links', async () => {
  queue.push(
    call('create_file', {
      filename: 'forecast.zip',
      files: [{ filename: 'data.txt', content: '3 °C' }],
    }),
    answer('Attached forecast.zip. See other.zip and https://forecast.zip/example.'),
  );
  const result = await ask('Send a ZIP of the forecast.');
  expect(result.files?.[0]?.name).toBe('forecast.zip');
  expect(result.content).toContain(
    'Attached `forecast.zip`. See [link removed] and [link removed].',
  );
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

it('reports route delays and the source without exposing the TomTom key, and respects the tools switch', async () => {
  for (const [name, lat, lon] of [
    ['Trnava', 48.37, 17.59],
    ['Bratislava', 48.14, 17.1],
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
            trafficDelayInSeconds: 630,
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
  queue.push(
    call('get_traffic', { location: 'Trnava', destination: 'Bratislava' }),
    answer('45 minutes.'),
  );
  const reply = await ask('How long from Trnava to Bratislava by car now?');
  const body = JSON.parse(requests[1]!) as { messages: { content: string }[] };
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
  expect(reply.content).toContain('©TomTom 2026');
  expect(reply.content).toContain('plan.tomtom.com');
  expect(requests.join('') + reply.content).not.toContain('traffic-test-secret');
  await command('feature', { name: 'tools', enabled: false }, true);
  queue.push(answer('Unavailable.'));
  await ask('What is traffic like now?');
  expect(requests[2]).not.toContain('get_traffic');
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
