// JT-19 test fixture: a tiny scripted OpenAI-compatible provider.
//
// It is NOT a model and NOT a live-provider certification. It exists to prove
// that the packaged CLI can perform a real tool roundtrip end to end:
//   request 1 → FileWrite(proof.txt)
//   request 2 → FileRead(proof.txt)
//   request 3 → FileRestore(undo-last)
//   request 4 → FileWrite(final.txt) — leaves a durable net change so the
//               must_change job is satisfied (JT-06 outcome semantics)
//   request 4 → final text
//
// `mode: 'write'` keeps returning FileWrite after the planning turn so the
// packaging smoke can prove `--job-mode inspect` rejects a write attempt.
//
// `mode: 'error'` answers every request with 401 so the packaging smoke can
// verify the machine-readable failure path and exit code.

import { createServer } from 'node:http';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendChunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function chunk(delta, finishReason = null) {
  return {
    id: 'chatcmpl-smoke',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'gpt-4o',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function toolCallDelta(id, name, args) {
  return {
    tool_calls: [
      {
        index: 0,
        id,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

function respondWithText(res, text, usage = { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  sendChunk(res, chunk({ role: 'assistant', content: text }));
  sendChunk(res, chunk({}, 'stop'));
  sendChunk(res, {
    id: 'chatcmpl-smoke',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'gpt-4o',
    choices: [],
    usage,
  });
  res.write('data: [DONE]\n\n');
  res.end();
}

function respondWithToolCall(res, toolCall) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  sendChunk(res, chunk({ role: 'assistant', content: null }));
  sendChunk(res, chunk(toolCallDelta(toolCall.id, toolCall.name, toolCall.args)));
  sendChunk(res, chunk({}, 'tool_calls'));
  res.write('data: [DONE]\n\n');
  res.end();
}

function toolMessageCount(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.filter((message) => message && message.role === 'tool').length;
}

function nextToolCall(body) {
  const toolMessages = toolMessageCount(body);
  if (toolMessages === 0) {
    return {
      id: 'call_write',
      name: 'FileWrite',
      args: { path: 'proof.txt', content: 'hello from packaged cli\n' },
    };
  }
  if (toolMessages === 1) {
    return { id: 'call_read', name: 'FileRead', args: { path: 'proof.txt' } };
  }
  if (toolMessages === 2) {
    return { id: 'call_undo', name: 'FileRestore', args: { action: 'undo-last' } };
  }
  // The undo restores the pre-job workspace. A must_change job that ends with
  // a net-zero change is correctly `unresolved` (JT-06), so the scripted
  // roundtrip delivers one durable file after proving the undo worked.
  return {
    id: 'call_write_final',
    name: 'FileWrite',
    args: { path: 'final.txt', content: 'roundtrip complete\n' },
  };
}

/**
 * Start the fixture server. Port 0 picks a free port.
 * @param {{ mode?: 'ok' | 'error' | 'write' | 'hang' | 'text' | 'hang-after-text' | 'truncated'; host?: string; port?: number }} [options]
 */
export async function startProviderServer(options = {}) {
  const { mode = 'ok', host = '127.0.0.1', port = 0 } = options;
  /** @type {Array<{ method: string, url: string, body: any, at: number }>} */
  const requests = [];
  let requestCount = 0;

  const server = createServer(async (req, res) => {
    const url = req.url ?? '/';
    if (req.method !== 'POST' || !url.endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }

    let body = null;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      body = null;
    }
    requests.push({ method: req.method, url, body, at: Date.now() });
    requestCount++;

    if (mode === 'error') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'smoke unauthorized', type: 'authentication_error' } }));
      return;
    }

    if (mode === 'hang') {
      // Keep the request open forever: used by the SIGKILL recovery test so the
      // child process is provably killed while a job is in flight.
      return;
    }

    if (mode === 'hang-after-text' || mode === 'truncated') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sendChunk(res, chunk({ role: 'assistant', content: 'Partial response.' }));
      if (mode === 'truncated') res.end();
      return;
    }

    if (mode === 'text') {
      // Plain text for every request; closes the planning phase deterministically
      // so a real subprocess worker can finish a job end to end.
      respondWithText(res, 'Plan complete. Done.');
      return;
    }

    // QueryEngine starts in a planning phase that never executes tools. The
    // scripted model closes that phase with a completion phrase on the first
    // request, then performs the real tool roundtrip in the main phase.
    if (requestCount === 1) {
      respondWithText(res, 'Here is my plan: create proof.txt, read it, then undo the write. Plan complete.');
      return;
    }

    if (mode === 'write') {
      // Used by the read-only enforcement scenario: the model keeps trying to
      // write, and the job contract must reject every attempt.
      respondWithToolCall(res, {
        id: `call_write_${requestCount}`,
        name: 'FileWrite',
        args: { path: 'proof.txt', content: 'unauthorized write\n' },
      });
      return;
    }

    const toolMessages = toolMessageCount(body);
    if (toolMessages >= 4) {
      respondWithText(res, 'smoke complete');
      return;
    }
    respondWithToolCall(res, nextToolCall(body));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(undefined));
  });
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const baseUrl = `http://${host}:${boundPort}`;

  return {
    baseUrl,
    requests,
    close: () =>
      new Promise((resolve) => {
        try {
          server.closeAllConnections?.();
        } catch {
          /* older Node */
        }
        server.close(() => resolve(undefined));
      }),
  };
}
