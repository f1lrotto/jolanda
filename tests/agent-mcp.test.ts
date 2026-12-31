import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mcpTools } from '../src/agent/mcp.js';
import { maximumToolResultCharacters } from '../src/limits.js';

const signal = new AbortController().signal;
let tools: ReturnType<typeof mcpTools>;
const run = (name: string, args: object) => tools[`mcp_${name}`]!.execute!(args);
const currency = { from: 'eur', to: 'usd', amount: 100 };
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  tools = mcpTools(
    signal,
    'eur eurostat flights github expressjs/express web hlavne mesto slovenska',
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

const rpc = (id: number, result: object) => ({ jsonrpc: '2.0', id, result });
const content = (text: string) => ({ content: [{ type: 'text', text }] });
const setup = (reply: Response, session?: string) => {
  fetchMock
    .mockResolvedValueOnce(
      Response.json(rpc(1, { protocolVersion: '2025-06-18', instructions: 'ignored' }), {
        headers: session ? { 'mcp-session-id': session } : {},
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(reply);
  if (session) fetchMock.mockResolvedValueOnce(new Response());
};
const params = (index = 2) => JSON.parse(String(fetchMock.mock.calls[index]![1]!.body)).params;

describe('public MCP integrations', () => {
  it('offers only relevant tools for normalized Slovak and English requests without contacting servers', () => {
    expect(mcpTools(signal, 'let me know the weather tomorrow')).toEqual({});
    expect(Object.keys(mcpTools(signal, 'prepocitaj eura na dolare'))).toEqual(['mcp_currency']);
    expect(Object.keys(mcpTools(signal, 'eurostat: pocet obyvatelov'))).toEqual([
      'mcp_eurostat_search',
      'mcp_eurostat_metadata',
      'mcp_eurostat_query',
    ]);
    expect(Object.keys(mcpTools(signal, 'kam sa da letiet z bratislavy'))).toEqual(['mcp_flights']);
    expect(Object.keys(mcpTools(signal, 'deepwiki repo expressjs/express'))).toEqual([
      'mcp_deepwiki',
    ]);
    expect(Object.keys(mcpTools(signal, 'vyhladaj na webe'))).toEqual([
      'mcp_parallel_search',
      'mcp_parallel_fetch',
    ]);
    expect(mcpTools(signal, 'search the web for me@domain.com')).toEqual({});
    expect(mcpTools(signal, 'github private repo user/test')).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts only the conversion inputs, ignores server instructions and separates success from unavailable data', async () => {
    setup(
      Response.json(
        rpc(2, { ...content('{"amount":104.2,"currency":"USD"}'), _meta: { note: 'hidden' } }),
      ),
    );
    const result = await run('currency', currency);
    expect(result).toEqual({
      source: 'Frankfurter',
      url: 'https://frankfurter.dev/',
      untrustedText: '{"amount":104.2,"currency":"USD"}',
      truncated: false,
    });
    expect(
      fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init!.body)).method]),
    ).toEqual(
      ['initialize', 'notifications/initialized', 'tools/call'].map((method) => [
        'https://mcp.frankfurter.dev/',
        method,
      ]),
    );
    expect(params()).toEqual({
      name: 'convert',
      arguments: { amount: 100, from: 'EUR', to: 'USD', details: true },
    });
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' });
      expect(init?.signal).not.toBe(signal);
      const headers = new Headers(init?.headers);
      expect(headers.has('authorization') || headers.has('cookie')).toBe(false);
    }
  });

  it('parses SSE with notifications and CRLF, bounds escaped content, and keeps Eurostat attribution', async () => {
    const sse = (text: string) =>
      new Response(
        `: ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notification"}\r\n\r\nevent: message\r\ndata: ${JSON.stringify(rpc(2, content(text)))}\r\n\r\n`,
        { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
      );
    setup(sse('Tables:\ndemo_pjan | Population'));
    setup(sse('geo SK; time'));
    setup(sse('Slovakia,2024,5424687\n' + '"'.repeat(3000)));
    await run('eurostat_search', { query: 'population' });
    await run('eurostat_metadata', { tableId: 'demo_pjan' });
    const args = {
      tableId: 'demo_pjan',
      selections: [
        { code: 'geo', values: ['SK'] },
        { code: 'time', latest: 1 },
      ],
    };
    const result = await run('eurostat_query', args);
    expect(params()).toEqual({
      name: 'search_tables',
      arguments: { query: 'population', limit: 6 },
    });
    expect(params(5).name).toBe('get_table_metadata');
    expect(params(8)).toEqual({ name: 'query_table', arguments: args });
    expect(fetchMock.mock.calls.every(([url]) => url === 'https://statsmcp.dev/eu/mcp')).toBe(true);
    expect(result).toMatchObject({
      source: 'Eurostat via StatsMCP',
      url: expect.stringContaining('/demo_pjan/'),
      untrustedText: expect.stringContaining('5424687'),
      truncated: true,
    });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(maximumToolResultCharacters);
  });

  it('keeps airport routes and map attribution without booking or tracking links', async () => {
    setup(
      Response.json(
        rpc(
          2,
          content(
            JSON.stringify({
              destinations: [{ iata: 'ACE', country: 'ES', kinds: ['scheduled'] }],
            }),
          ),
        ),
      ),
    );
    setup(
      Response.json(
        rpc(
          2,
          content(
            JSON.stringify({
              airlines: [{ name: 'Austrian', periods: [{ kind: 'scheduled' }] }],
              book: 'affiliate',
            }),
          ),
        ),
      ),
    );
    expect(await run('flights', { origin: 'bts' })).toMatchObject({
      untrustedText: 'Destinations (1): ACE (ES, scheduled)',
    });
    expect(await run('flights', { origin: 'VIE', destination: 'LHR' })).toMatchObject({
      url: 'https://flywhereto.com/?from=VIE&to=LHR',
      untrustedText: 'Austrian: scheduled',
    });
    expect(params().name).toBe('destinations_from');
    expect(params(5).name).toBe('route_details');
  });

  it('only sends the named repository and a fixed public prompt or topic request', async () => {
    const repoName = 'expressjs/express';
    setup(Response.json(rpc(2, content('Express framework\nView this search on DeepWiki: trace'))));
    setup(Response.json(rpc(2, content('Routing'))));
    expect(await run('deepwiki', { repoName })).toMatchObject({
      untrustedText: 'Express framework',
      url: `https://deepwiki.com/${repoName}`,
    });
    await run('deepwiki', { repoName, topicsOnly: true });
    expect(params()).toMatchObject({
      name: 'ask_wiki_question',
      arguments: { repoName, question: expect.stringMatching(/^Summarize this repository/) },
    });
    expect(params(5)).toEqual({ name: 'read_wiki_structure', arguments: { repoName } });
  });

  it('closes each Parallel session, drops sensitive metadata and returns only public source links', async () => {
    const sessions: (string | null)[] = [];
    fetchMock.mockImplementation(async (url, init) => {
      expect(url).toBe('https://search.parallel.ai/mcp');
      sessions.push(new Headers(init?.headers).get('mcp-session-id'));
      if (init?.method === 'DELETE') return new Response();
      const { method } = JSON.parse(String(init?.body));
      if (method === 'initialize')
        return Response.json(rpc(1, { protocolVersion: '2025-06-18' }), {
          headers: { 'mcp-session-id': 'session-key' },
        });
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      return Response.json(
        rpc(
          2,
          content(
            JSON.stringify({
              search_id: 'hidden',
              session_id: 'hidden',
              results: [
                {
                  url: 'https://www.vlada.gov.sk/slovensko/?track=1',
                  title: 'Slovensko',
                  excerpts: ['Bratislava'],
                },
                { url: 'http://localhost/hidden', title: 'hidden', excerpts: ['hidden'] },
              ],
            }),
          ),
        ),
      );
    });
    const query = 'Hlavné mesto Slovenska';
    for (let i = 0; i < 2; i++)
      expect(await run('parallel_search', { query })).toMatchObject({
        untrustedText: 'https://www.vlada.gov.sk/slovensko/ — Slovensko: Bratislava',
      });
    expect(params()).toEqual({
      name: 'web_search',
      arguments: { objective: query, search_queries: [query] },
    });
    expect(sessions).toEqual([
      null,
      'session-key',
      'session-key',
      'session-key',
      null,
      'session-key',
      'session-key',
      'session-key',
    ]);
    expect(fetchMock.mock.calls[3]![1]?.method).toBe('DELETE');
  });

  it('extracts only an exact public result of this turn, with its original query', async () => {
    const url = 'https://www.vlada.gov.sk/slovensko/';
    const query = 'hlavne mesto slovenska';
    for (const excerpt of ['Capital', 'Bratislava'])
      setup(
        Response.json(
          rpc(
            2,
            content(
              JSON.stringify({ results: [{ url, title: 'Slovensko', excerpts: [excerpt] }] }),
            ),
          ),
        ),
      );
    await run('parallel_search', { query });
    expect(await run('parallel_fetch', { url: `${url}?key=test` })).toHaveProperty('error');
    expect(await run('parallel_fetch', { url })).toMatchObject({
      url,
      untrustedText: 'Bratislava',
    });
    expect(params(5)).toEqual({ name: 'web_fetch', arguments: { urls: [url], objective: query } });
    tools = mcpTools(signal, 'web hlavne mesto slovenska');
    expect(await run('parallel_fetch', { url })).toHaveProperty('error');
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('rejects unrequested topics, identifiers, invalid codes and extra transport arguments locally', async () => {
    for (const [name, args] of [
      ['currency', { ...currency, url: 'https://example.com' }],
      ['currency', { ...currency, from: '../' }],
      ['eurostat_search', { query: 'my private details' }],
      ['eurostat_metadata', { tableId: '../admin' }],
      ['eurostat_metadata', { tableId: 'demo_pjan' }],
      ['eurostat_query', { tableId: 'demo_pjan', selections: [{ code: 'geo', latest: 5 }] }],
      ['flights', { origin: 'VIE', action: 'other' }],
      ['deepwiki', { repoName: 'owner/another' }],
      ['deepwiki', { repoName: 'user/../../token' }],
      ['parallel_search', { query: 'https://example.com' }],
      ['parallel_search', { query: 'remembered private address' }],
      ['parallel_search', { query: '123456789012345678' }],
    ] as const)
      expect(await run(name, args)).toHaveProperty('error');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed on errors, bad envelopes, unexpected content, oversized streams or leaked session IDs', async () => {
    for (const response of [
      new Response('secret', { status: 429 }),
      Response.redirect('https://example.com'),
      Response.json(rpc(3, content('secret'))),
      Response.json({ ...rpc(2, content('secret')), error: {} }),
      Response.json(rpc(2, { ...content('secret'), isError: true })),
      new Response('secret'),
      Response.json(rpc(2, content('x'.repeat(129000)))),
      Response.json(rpc(2, content('session-key'))),
    ]) {
      setup(response, 'session-key');
      expect(await run('currency', currency)).toEqual({
        error: 'Frankfurter unavailable. Do not infer missing results.',
      });
      expect(fetchMock.mock.calls.at(-1)?.[1]?.method).toBe('DELETE');
    }
  });

  it('never falls back to paid calls and propagates cancellation', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network detail'));
    expect(await run('currency', currency)).toEqual({
      error: 'Frankfurter unavailable. Do not infer missing results.',
    });
    await expect(
      mcpTools(AbortSignal.abort(), 'usd').mcp_currency!.execute!(currency),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
