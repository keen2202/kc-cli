import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeState, resetState } from '../../src/bootstrap/state.js';
import { tool } from '../../src/tools/WebSearchTool/index.js';
import { createToolContext } from '../helpers/tool-context.js';

describe('WebSearch tool', () => {
  const fetchSearch = vi.fn<typeof fetch>();
  const query = 'example search';
  let time = Date.UTC(2026, 0, 1);

  beforeEach(() => {
    initializeState();
    time += 60_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(time);
    vi.stubEnv('KC_SEARCH_PROVIDER', undefined);
    vi.stubEnv('KC_SEARCH_API_KEY', 'fixture-key');
    fetchSearch.mockReset();
    vi.stubGlobal('fetch', fetchSearch);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetState();
  });

  function search(fields = {}) {
    return tool.call(tool.inputSchema.parse({ query, ...fields }), createToolContext());
  }

  it('passes filters to Tavily and labels returned snippets as untrusted', async () => {
    fetchSearch.mockResolvedValueOnce(Response.json({ results: [
      { title: 'Result', url: 'https://example.com', content: 'Snippet from the provider', score: 0.818 },
    ] }));
    const result = await search({ numResults: 2, includeDomains: ['example.com'], excludeDomains: ['example.org'] });
    const [url, request] = fetchSearch.mock.calls[0];
    expect(url).toBe('https://api.tavily.com/search');
    expect(request?.method).toBe('POST');
    expect(JSON.parse(String(request?.body))).toMatchObject({
      query, max_results: 2, include_domains: ['example.com'], exclude_domains: ['example.org'],
      include_raw_content: false,
    });
    expect(result).toMatchObject({ isError: false, metadata: { query, resultCount: 1, provider: 'tavily' } });
    expect(result.output).toContain('<<tool_result trusted=false');
    expect(result.output).toContain('**Result** (score: 0.82)');
    expect(result.output).toContain('Snippet from the provider');
  });

  it('uses Brave query parameters and maps its description field', async () => {
    vi.stubEnv('KC_SEARCH_PROVIDER', 'brave');
    fetchSearch.mockResolvedValueOnce(Response.json({ web: { results: [
      { title: 'Result', url: 'https://example.com', description: 'Brave description' },
    ] } }));
    const result = await search({ numResults: 3 });
    const [url, request] = fetchSearch.mock.calls[0];
    const requestUrl = new URL(String(url));
    expect(requestUrl.hostname).toBe('api.search.brave.com');
    expect(Object.fromEntries(requestUrl.searchParams)).toEqual({ q: query, count: '3' });
    expect(request?.headers).toMatchObject({ 'X-Subscription-Token': 'fixture-key' });
    expect(result.output).toContain('Brave description');
    expect(result.metadata).toMatchObject({ provider: 'brave', resultCount: 1 });
  });

  it.each([
    ['tavily', 429, 'Rate limited by Tavily API'],
    ['tavily', 401, 'Invalid Tavily API key'],
    ['tavily', 502, 'Tavily API error: 502'],
    ['brave', 429, 'Rate limited by Brave Search API'],
    ['brave', 403, 'Invalid Brave Search API key'],
    ['brave', 502, 'Brave Search API error: 502'],
  ])('reports %s HTTP %d as a failed search', async (provider, status, message) => {
    vi.stubEnv('KC_SEARCH_PROVIDER', provider);
    fetchSearch.mockResolvedValueOnce(new Response('', { status }));
    const result = await search();
    expect(result.isError).toBe(true);
    expect(result.message).toContain(message);
  });

  it('reports a missing key without contacting the provider', async () => {
    vi.stubEnv('KC_SEARCH_API_KEY', undefined);
    expect((await search()).message).toContain('Search API key not configured');
    expect(fetchSearch).not.toHaveBeenCalled();
  });

  it('locally limits requests and resumes after the window expires', async () => {
    fetchSearch.mockImplementation(async () => Response.json({}));
    for (let request = 0; request < 10; request++) {
      expect(await search()).toMatchObject({ isError: false, metadata: { resultCount: 0 } });
    }
    expect((await search()).message).toContain('Please wait 60 seconds');
    expect(fetchSearch).toHaveBeenCalledTimes(10);
    vi.setSystemTime(time + 60_000);
    expect((await search()).isError).toBe(false);
    expect(fetchSearch).toHaveBeenCalledTimes(11);
  });
});
