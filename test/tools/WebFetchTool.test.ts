import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { version } from '../../package.json';
import { tool } from '../../src/tools/WebFetchTool/index.js';
import { createToolContext } from '../helpers/tool-context.js';

const httpsRequest = vi.hoisted(() => vi.fn());
vi.mock('https', async importOriginal => ({
  ...await importOriginal<typeof import('https')>(),
  request: httpsRequest,
}));

afterEach(() => httpsRequest.mockReset());

function requestFixture() {
  return Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() });
}

function respond(statusCode: number, headers: IncomingHttpHeaders, body?: string) {
  const req = requestFixture();
  const res = Object.assign(new EventEmitter(), { statusCode, headers, destroy: vi.fn() });
  httpsRequest.mockImplementationOnce((_url, _options, receive: (response: typeof res) => void) => {
    queueMicrotask(() => {
      receive(res);
      if (body !== undefined) res.emit('data', Buffer.from(body));
      res.emit('end');
    });
    return req;
  });
  return { req, res };
}

function fetchUrl(fields = {}) {
  const input = tool.inputSchema.parse({ url: 'https://example.com/docs', ...fields });
  return tool.call(input, createToolContext());
}

describe('WebFetch tool', () => {
  it('forwards the body and returns response metadata with an untrusted content boundary', async () => {
    const { req } = respond(201, { 'content-type': 'text/plain' }, 'created');
    const result = await fetchUrl({ method: 'POST', headers: { Accept: 'text/plain' }, body: 'fixture payload' });
    expect(httpsRequest).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Accept: 'text/plain', 'User-Agent': `kc-cli/${version}` }),
    }), expect.any(Function));
    expect(req.write).toHaveBeenCalledWith('fixture payload');
    expect(req.end).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      isError: false,
      metadata: { status_code: 201, content_type: 'text/plain', content_length: 7 },
    });
    expect(result.output).toContain('<<tool_result trusted=false');
    expect(result.output).toContain('HTTP 201\n\ncreated');
  });

  it('reports a redirect and performs only the original request', async () => {
    respond(302, { location: '/new-docs' });
    expect(await fetchUrl()).toMatchObject({
      isError: false,
      metadata: { status_code: 302, redirect: '/new-docs' },
    });
    expect(httpsRequest).toHaveBeenCalledOnce();
  });

  it('stops reading when the response exceeds the requested limit', async () => {
    const { res } = respond(200, {}, 'too much data');
    expect(await fetchUrl({ max_size: 3 })).toMatchObject({ isError: true, message: 'Response too large (max 3 bytes)' });
    expect(res.destroy).toHaveBeenCalledOnce();
  });

  it('returns a timeout and closes the request', async () => {
    const req = requestFixture();
    httpsRequest.mockImplementationOnce(() => {
      queueMicrotask(() => req.emit('timeout'));
      return req;
    });
    expect(await fetchUrl({ timeout: 2 })).toMatchObject({ isError: true, message: 'Request timed out after 2s' });
    expect(req.destroy).toHaveBeenCalledOnce();
  });

  it('settles with a tool error if the transport emits an error', async () => {
    const req = requestFixture();
    httpsRequest.mockImplementationOnce(() => {
      queueMicrotask(() => req.emit('error', new Error('connection closed')));
      return req;
    });
    expect(await fetchUrl()).toMatchObject({ isError: true, message: 'HTTP request failed: connection closed' });
  });

  it('settles with a tool error if the transport cannot create a request', async () => {
    httpsRequest.mockImplementationOnce(() => { throw new Error('transport unavailable'); });
    expect(await fetchUrl()).toMatchObject({ isError: true, message: 'WebFetch failed: transport unavailable' });
  });
});
