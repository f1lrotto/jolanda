import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { SourceCitation } from '../citations.js';
import { unquotedRequest } from '../discord-text.js';
import { maximumToolResultCharacters } from '../limits.js';
import { boundedText, record } from '../news/sources/parse.js';
import { publicSourceUrls } from '../security.js';
import type { ModelRunRequest } from '../types.js';

const eurostat = 'https://statsmcp.dev/eu/mcp';
const flights = 'https://flywhereto.com/api/mcp';
const wiki = 'https://mcp.deepwiki.com/mcp';
const parallel = 'https://search.parallel.ai/mcp';
const endpoints = {
  convert: 'https://mcp.frankfurter.dev/',
  search_tables: eurostat,
  get_table_metadata: eurostat,
  query_table: eurostat,
  destinations_from: flights,
  route_details: flights,
  read_wiki_structure: wiki,
  ask_wiki_question: wiki,
  web_search: parallel,
  web_fetch: parallel,
};
const protocolVersion = '2025-06-18';

// Streamable HTTP can return JSON or SSE. Ignore server notifications, tool definitions,
// instructions and metadata; accept only the response to our own request.
const readResult = async (response: Response, id: number) => {
  const type = response.headers.get('content-type')?.split(';')[0];
  if (!response.body || (type !== 'application/json' && type !== 'text/event-stream')) {
    await response.body?.cancel();
    throw new Error('Invalid MCP response');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 128_000) throw new Error('Oversized MCP response');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString();
  const messages =
    type === 'application/json'
      ? [text]
      : text.split(/\r?\n\r?\n/u).map((event) =>
          event
            .split(/\r?\n/u)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5))
            .join('\n'),
        );
  for (const message of messages) {
    if (!message.trim()) continue;
    const rpc = record(JSON.parse(message));
    if (rpc?.jsonrpc === '2.0' && rpc.id === id && !('error' in rpc) && !('method' in rpc))
      return record(rpc.result);
  }
  throw new Error('Missing MCP response');
};

const callServer = async (
  sources: SourceCitation[],
  parent: AbortSignal,
  name: keyof typeof endpoints,
  args: object,
  source: string,
  url: string,
  format = (text: string) => text,
) => {
  const endpoint = endpoints[name];
  const signal = AbortSignal.any([parent, AbortSignal.timeout(16_000)]);
  // No shared session, credentials, cookies, provider discovery or cross-host redirects.
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  });
  const options = { headers, credentials: 'omit', redirect: 'error' } as const;
  const post = async (method: string, id?: number, params?: object) => {
    signal.throwIfAborted();
    const response = await fetch(endpoint, {
      ...options,
      method: 'POST',
      signal,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (!response.ok || id === undefined) {
      await response.body?.cancel();
      if (!response.ok) throw new Error('MCP unavailable');
      return;
    }
    if (method === 'initialize') {
      const session = response.headers.get('mcp-session-id');
      if (session && !/^[!-~]{1,256}$/u.test(session)) {
        await response.body?.cancel();
        throw new Error('Invalid session');
      }
      if (session) headers.set('mcp-session-id', session);
      headers.set('mcp-protocol-version', protocolVersion);
    }
    return readResult(response, id);
  };
  try {
    const server = await post('initialize', 1, {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'jolanda', version: '1' },
    });
    if (server?.protocolVersion !== protocolVersion) throw new Error('Unsupported version');
    await post('notifications/initialized');
    const result = await post('tools/call', 2, { name, arguments: args });
    const content = z
      .array(z.object({ type: z.literal('text'), text: z.string() }))
      .parse(result?.content);
    if (result?.isError) throw new Error('Tool failed');
    const text = format(content.map(({ text }) => text).join('\n')).trim();
    const session = headers.get('mcp-session-id');
    if (!text || (session && text.includes(session))) throw new Error('Invalid result');
    const response = { source, url, untrustedText: boundedText(text, 1750), truncated: false };
    while (JSON.stringify(response).length > maximumToolResultCharacters)
      response.untrustedText = boundedText(
        response.untrustedText,
        response.untrustedText.length - 100,
      );
    response.truncated = response.untrustedText.length < text.replace(/\s+/gu, ' ').length;
    sources.push({ title: source, url });
    return response;
  } catch {
    parent.throwIfAborted();
    return { error: `${source} unavailable. Do not infer missing results.` };
  } finally {
    if (headers.has('mcp-session-id'))
      await fetch(endpoint, { ...options, method: 'DELETE', signal: AbortSignal.timeout(1500) })
        .then((r) => r.body?.cancel())
        .catch(() => {});
  }
};

const code = z
  .string()
  .regex(/^[A-Za-z]{3}$/u)
  .toUpperCase();
const tableUrl = (id: string) =>
  `https://ec.europa.eu/eurostat/databrowser/view/${id}/default/table`;
const stats = 'Eurostat via StatsMCP';
const selection = z
  .strictObject({
    code: z.string().regex(/^[a-z][a-z0-9_]{0,20}$/u),
    values: z
      .array(z.string().regex(/^(?!.*\d{8})[A-Z0-9_-]{1,24}$/u))
      .min(1)
      .max(8)
      .optional(),
    latest: z.int().min(1).max(12).optional(),
  })
  .refine(({ code, values, latest }) => (latest ? code === 'time' && !values : !!values));

const destinations = (text: string) => {
  const { destinations } = z
    .object({
      destinations: z.array(
        z.object({ iata: code, country: z.string(), kinds: z.array(z.string()) }),
      ),
    })
    .parse(JSON.parse(text));
  return `Destinations (${destinations.length}): ${destinations.map(({ iata, country, kinds }) => `${iata} (${country}, ${kinds.join('/')})`).join('; ')}`;
};
const route = (text: string) => {
  const { airlines } = z
    .object({
      airlines: z.array(
        z.object({ name: z.string(), periods: z.array(z.object({ kind: z.string() })) }),
      ),
    })
    .parse(JSON.parse(text));
  return (
    airlines
      .map(({ name, periods }) => `${name}: ${periods.map(({ kind }) => kind).join(', ')}`)
      .join('; ') || 'No airlines listed'
  );
};
const pages = z.object({
  results: z.array(z.object({ url: z.string(), title: z.string(), excerpts: z.array(z.string()) })),
});
const searchResults = (
  text: string,
  sources: SourceCitation[],
  links: Map<string, string>,
  query: string,
) =>
  pages
    .parse(JSON.parse(text))
    .results.slice(0, 3)
    .map(({ url, title, excerpts }) => {
      const [link] = publicSourceUrls([url]);
      if (!link || link.length > 240) return '';
      if (link.startsWith('https://')) links.set(link, query);
      sources.push({ url: link, title });
      return `${link} — ${boundedText(title, 90)}: ${boundedText(excerpts.join(' '), 380)}`;
    })
    .join('\n');

export const mcpTools = (
  signal: AbortSignal,
  question: string,
  sources: SourceCitation[] = [],
): NonNullable<ModelRunRequest['tools']> => {
  const call = callServer.bind(null, sources);
  const tools: NonNullable<ModelRunRequest['tools']> = {};
  if (
    /\b(?:frankfurter|currenc(?:y|ies)|exchange rates?|kurz(?:y|om|u)?|menov\w*|eur(?:o|a|os|ach)?|usd|czk|gbp|chf|pln|huf|jpy|cad|aud|dolar\w*|korun\w*|dollars?)\b|[€£$]/u.test(
      question,
    )
  )
    tools.mcp_currency = createTool({
      id: 'mcp_currency',
      description:
        'Convert currency using Frankfurter daily reference rates, not trading prices. Use ISO codes and optionally a past date. Cite Frankfurter.',
      inputSchema: z.strictObject({
        amount: z.number().min(0).max(1e12),
        from: code,
        to: code,
        date: z.iso.date().optional(),
      }),
      execute: async (input) =>
        call(
          signal,
          'convert',
          { ...input, details: true },
          'Frankfurter',
          'https://frankfurter.dev/',
        ),
    });
  if (
    /\b(?:statsmcp|eurostat\w*|statistics|statistik\w*|population|populaci\w*|obyvatel\w*|infla\w*|gdp|hdp|unemployment|nezamestnan\w*|wages?|mzd\w*|births?|natalit\w*)\b/u.test(
      question,
    )
  ) {
    // StatsMCP requires a table from this search or one explicitly supplied by the user.
    const tables = new Set(question.match(/\b[a-z][a-z0-9_]{1,35}\b/gu));
    const tableId = z.string().refine((id) => tables.has(id));
    tools.mcp_eurostat_search = createTool({
      id: 'mcp_eurostat_search',
      description: 'Find Eurostat tables first by public topic. No personal data.',
      inputSchema: z.strictObject({
        query: z.enum([
          'population',
          'unemployment',
          'employment',
          'GDP',
          'inflation',
          'HICP',
          'house prices',
          'earnings',
          'wages',
          'income',
          'poverty',
          'births',
          'deaths',
          'migration',
          'education',
          'energy',
          'tourism',
          'transport',
          'trade',
          'health',
          'emissions',
        ]),
      }),
      execute: async ({ query }) =>
        call(
          signal,
          'search_tables',
          { query, limit: 6 },
          stats,
          'https://ec.europa.eu/eurostat/data/database',
          (text) => {
            for (const match of text.matchAll(/^([a-z][a-z0-9_]{1,35}) \|/gmu))
              tables.add(match[1]!);
            return text;
          },
        ),
    });
    tools.mcp_eurostat_metadata = createTool({
      id: 'mcp_eurostat_metadata',
      description: 'Get Eurostat dimensions and codes using a tableId from search or the user.',
      inputSchema: z.strictObject({ tableId }),
      execute: async (input) =>
        call(signal, 'get_table_metadata', input, stats, tableUrl(input.tableId)),
    });
    tools.mcp_eurostat_query = createTool({
      id: 'mcp_eurostat_query',
      description:
        'Get Eurostat figures using metadata codes. Narrow all dimensions (geo SK, etc.). Use values per code, or latest for time. Cite Eurostat and table link; identify own calculations.',
      inputSchema: z.strictObject({ tableId, selections: z.array(selection).min(1).max(12) }),
      execute: async (input) =>
        call(signal, 'query_table', input, stats, tableUrl(input.tableId), (text) =>
          text.replace(/\n+/gu, '; '),
        ),
    });
  }
  if (
    /\b(?:flywhereto|fly where to|flights?|fly|flying|flies|airlines?|airports?|nonstop|let (?:z|do|na)|priamy let|lety|letov|letisk\w*|letenk\w*|letiet|leti|lieta\w*|odlet\w*|leteck\w*)\b/u.test(
      question,
    )
  )
    tools.mcp_flights = createTool({
      id: 'mcp_flights',
      description:
        'Nonstop routes from an IATA airport; add destination IATA for airlines. Cite Fly Where To? map and Wikipedia (CC BY-SA). Not live schedules, prices or bookings.',
      inputSchema: z.strictObject({ origin: code, destination: code.optional() }),
      execute: async (input) =>
        call(
          signal,
          input.destination ? 'route_details' : 'destinations_from',
          input,
          'Fly Where To? / Wikipedia (CC BY-SA)',
          `https://flywhereto.com/?from=${input.origin}${input.destination ? `&to=${input.destination}` : ''}`,
          input.destination ? route : destinations,
        ),
    });
  if (
    /\b(?:deepwiki|github\w*|repo|repository|repozitar\w*)\b/u.test(question) &&
    !/\b(?:private|sukrom\w*)\b/u.test(question)
  )
    tools.mcp_deepwiki = createTool({
      id: 'mcp_deepwiki',
      description:
        'DeepWiki AI overview or documentation topics for an explicitly named public GitHub owner/repo. Cite DeepWiki; verify important claims.',
      inputSchema: z.strictObject({
        repoName: z.string().regex(/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,99}$/u),
        topicsOnly: z.boolean().optional(),
      }),
      execute: async ({ repoName, topicsOnly }) => {
        if (!question.includes(repoName.toLowerCase()))
          return { error: 'Specify a public owner/repo in the request.' };
        return call(
          signal,
          topicsOnly ? 'read_wiki_structure' : 'ask_wiki_question',
          topicsOnly
            ? { repoName }
            : {
                repoName,
                question: 'Summarize this repository and its core architecture in 150 words.',
              },
          'DeepWiki',
          `https://deepwiki.com/${repoName}`,
          (text) => text.split('View this search on DeepWiki:')[0]!,
        );
      },
    });
  if (
    /\b(?:parallel|web|webe|webu|online|internet\w*|vyhladaj|vygoogli|googli|websearch)\b/u.test(
      question,
    ) &&
    !/(?:@|https?:|\d{5}|\b(?:private|password|secret|token|api key|address|email|sukrom\w*|heslo|tajny|adres\w*)\b)/u.test(
      question,
    )
  ) {
    const words = new Set(question.match(/[\p{L}\d]+/gu));
    const links = new Map<string, string>();
    tools.mcp_parallel_search = createTool({
      id: 'mcp_parallel_search',
      description:
        'Parallel public web search. Use only short topical keywords from this user request, in its language. Never send personal information, quotes, URLs, identifiers, memory or secrets. Cite original sources.',
      inputSchema: z.strictObject({
        query: z
          .string()
          .trim()
          .min(3)
          .max(90)
          .regex(/^[\p{L}\d ]+$/u),
      }),
      execute: async ({ query }) => {
        const terms = unquotedRequest(query).split(/ +/u);
        if (
          terms.length > 10 ||
          !/\p{L}/u.test(query) ||
          terms.some((term) => !words.has(term) || term.length > 24)
        )
          return { error: 'Use public topic keywords from the request only.' };
        return call(
          signal,
          'web_search',
          { objective: query, search_queries: [query] },
          'Parallel Search',
          'https://parallel.ai/',
          (text) => searchResults(text, sources, links, query),
        );
      },
    });
    tools.mcp_parallel_fetch = createTool({
      id: 'mcp_parallel_fetch',
      description:
        'Read longer excerpts only if a Parallel search snippet is insufficient. Copy the exact HTTPS result URL from this turn. Cite the original page.',
      inputSchema: z.strictObject({ url: z.string().max(240) }),
      execute: async ({ url }) => {
        const objective = links.get(url);
        if (!objective) return { error: 'Use a Parallel search result from this request.' };
        return call(
          signal,
          'web_fetch',
          { urls: [url], objective },
          'Parallel',
          url,
          (text) =>
            pages
              .parse(JSON.parse(text))
              .results.find((page) => page.url === url)
              ?.excerpts.join(' ') ?? '',
        );
      },
    });
  }
  return tools;
};
