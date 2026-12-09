import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { decodeNativeEnvelope } from '../native_envelope';
import {
  buildChatCompletionFixture,
  buildContinuationFixture,
} from '../continuation_fixture';
import {
  postChatCompletion,
  replayAssistantMessage,
  replayToolMessage,
  ProviderCallIdMap,
} from '../live_chat_wire';

const testSchemas = [
  {
    name: 'add',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' } },
      required: ['a'],
    },
  },
];

const openFixtures: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (openFixtures.length > 0) {
    const f = openFixtures.pop();
    if (f) await f.close();
  }
});

async function createServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = http.createServer(handler);
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const f = {
    url: `http://127.0.0.1:${port}/chat`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  openFixtures.push(f);
  return f;
}

describe('cap_live_core_trial_105 continuation probe (a)-(d)', () => {
  it('probe (a): bare assistant message with one native call and string arguments decodes to tool_call, with and without reasoning_details', () => {
    const withReasoning = buildChatCompletionFixture({
      id: 'call_probe_a_with',
      toolName: 'add',
      arguments: JSON.stringify({ a: 12.5 }),
      reasoningDetails: [{ type: 'opaque_thought', signature: 'sig_42' }],
    }).bareMessage;

    const decodedWith = decodeNativeEnvelope(withReasoning, testSchemas);
    expect(decodedWith.kind).toBe('native');
    if (decodedWith.kind === 'native') {
      expect(decodedWith.action).toEqual({
        kind: 'tool_call',
        toolName: 'add',
        arguments: { a: 12.5 },
      });
      expect(decodedWith.continuation.providerToolCallId).toBe('call_probe_a_with');
      expect(decodedWith.continuation.reasoningDetails).toEqual([
        { type: 'opaque_thought', signature: 'sig_42' },
      ]);
    }

    const withoutReasoning = buildChatCompletionFixture({
      id: 'call_probe_a_without',
      toolName: 'add',
      arguments: JSON.stringify({ a: 99 }),
    }).bareMessage;

    const decodedWithout = decodeNativeEnvelope(withoutReasoning, testSchemas);
    expect(decodedWithout.kind).toBe('native');
    if (decodedWithout.kind === 'native') {
      expect(decodedWithout.action).toEqual({
        kind: 'tool_call',
        toolName: 'add',
        arguments: { a: 99 },
      });
      expect(decodedWithout.continuation.providerToolCallId).toBe('call_probe_a_without');
      expect(decodedWithout.continuation.reasoningDetails).toBeUndefined();
    }

    const malformedArgs = buildChatCompletionFixture({
      id: 'call_probe_a_malformed',
      toolName: 'add',
      arguments: 'invalid-json-string',
    }).bareMessage;
    expect(decodeNativeEnvelope(malformedArgs, testSchemas).kind).toBe('rejected');
  });

  it('probe (b): tool_calls absent, null or [] with a legacy action decodes to legacy even with reasoning_details', () => {
    const legacyAction = { kind: 'final_answer', text: 'solved answer' };
    const reasoningDetails = [{ block: 'opaque_signature_block' }];

    const absentCalls = buildChatCompletionFixture({
      legacyAction,
      reasoningDetails,
      arguments: null,
    }).bareMessage;
    delete absentCalls.tool_calls;
    const decodedAbsent = decodeNativeEnvelope(absentCalls, testSchemas);
    expect(decodedAbsent.kind).toBe('legacy');
    if (decodedAbsent.kind === 'legacy') {
      expect(decodedAbsent.action).toMatchObject(legacyAction);
    }

    const nullCalls = buildChatCompletionFixture({
      legacyAction,
      reasoningDetails,
      toolCallsRaw: null,
    }).bareMessage;
    const decodedNull = decodeNativeEnvelope(nullCalls, testSchemas);
    expect(decodedNull.kind).toBe('legacy');
    if (decodedNull.kind === 'legacy') {
      expect(decodedNull.action).toMatchObject(legacyAction);
    }

    const emptyCalls = buildChatCompletionFixture({
      legacyAction,
      reasoningDetails,
      toolCallsRaw: [],
    }).bareMessage;
    const decodedEmpty = decodeNativeEnvelope(emptyCalls, testSchemas);
    expect(decodedEmpty.kind).toBe('legacy');
    if (decodedEmpty.kind === 'legacy') {
      expect(decodedEmpty.action).toMatchObject(legacyAction);
    }
  });

  it('probe (c): non-array tool_calls is rejected whole with zero dispatches', () => {
    const nonArrays = [false, 0, '', '[]', {}, 'tool_calls_scalar'];
    for (const val of nonArrays) {
      const message = buildChatCompletionFixture({
        legacyAction: { kind: 'final_answer', text: 'fallback candidate' },
        toolCallsRaw: val,
        reasoningDetails: [{ block: 'opaque' }],
      }).bareMessage;
      const res = decodeNativeEnvelope(message, testSchemas);
      expect(res.kind).toBe('rejected');
    }
  });

  it('probe (d): the next localhost request echoes tool_calls and reasoning_details unchanged', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];

    const server = await createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        receivedBodies.push(body);

        if (receivedBodies.length === 1) {
          const turn1 = buildChatCompletionFixture({
            id: 'call_turn1',
            toolName: 'add',
            arguments: JSON.stringify({ a: 7 }),
            reasoningDetails: [{ opaque: 'session_state_turn1' }],
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(turn1.envelope));
        } else {
          const turn2 = buildChatCompletionFixture({
            legacyAction: { kind: 'final_answer', text: 'computed' },
            arguments: null,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(turn2.envelope));
        }
      });
    });

    const firstPost = await postChatCompletion({
      endpoint: server.url,
      apiKey: 'sk-probe-key-test',
      body: { messages: [{ role: 'user', content: 'calc' }] },
      deadlineMs: 5000,
      allowLoopbackHttp: true,
    });
    expect(firstPost.ok).toBe(true);
    if (!firstPost.ok) return;

    const parsedTurn1 = JSON.parse(firstPost.bodyText);
    const bareTurn1 = parsedTurn1.choices[0].message;
    const decoded = decodeNativeEnvelope(bareTurn1, testSchemas);
    expect(decoded.kind).toBe('native');

    const idMap = new ProviderCallIdMap();
    idMap.link('call_turn1', 'rt_call_turn1');

    const replayedAssistant = replayAssistantMessage(bareTurn1);
    const toolMessage = replayToolMessage(idMap, 'rt_call_turn1', JSON.stringify({ result: 14 }));

    const secondPost = await postChatCompletion({
      endpoint: server.url,
      apiKey: 'sk-probe-key-test',
      body: {
        messages: [
          { role: 'user', content: 'calc' },
          replayedAssistant,
          toolMessage,
        ],
      },
      deadlineMs: 5000,
      allowLoopbackHttp: true,
    });
    expect(secondPost.ok).toBe(true);

    expect(receivedBodies).toHaveLength(2);
    const secondRequestBody = receivedBodies[1] as {
      messages: Array<Record<string, unknown>>;
    };
    const secondTurnReplayed = secondRequestBody.messages[1];

    expect(secondTurnReplayed.tool_calls).toEqual(bareTurn1.tool_calls);
    expect(secondTurnReplayed.reasoning_details).toEqual(bareTurn1.reasoning_details);
  });

  it('HTTP test: choices[0].message reaches the decoder bare and decodes cleanly', async () => {
    const fixture = buildContinuationFixture({
      id: 'call_http_bare_1',
      toolName: 'add',
      arguments: { a: 101 },
      reasoningDetails: [{ block: 'bare_echo_signature' }],
    });

    const server = await createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(fixture.envelope));
    });

    const wireResult = await postChatCompletion({
      endpoint: server.url,
      apiKey: 'sk-probe-key-test',
      body: { messages: [{ role: 'user', content: 'execute' }] },
      deadlineMs: 5000,
      allowLoopbackHttp: true,
    });

    expect(wireResult.ok).toBe(true);
    if (!wireResult.ok) return;

    const parsed = JSON.parse(wireResult.bodyText);
    const bareMessage = parsed.choices[0].message;

    expect(bareMessage).toEqual(fixture.bareMessage);

    const decoded = decodeNativeEnvelope(bareMessage, testSchemas);
    expect(decoded.kind).toBe('native');
    if (decoded.kind === 'native') {
      expect(decoded.action).toEqual({
        kind: 'tool_call',
        toolName: 'add',
        arguments: { a: 101 },
      });
      expect(decoded.continuation.providerToolCallId).toBe('call_http_bare_1');
      expect(decoded.continuation.reasoningDetails).toEqual([{ block: 'bare_echo_signature' }]);
    }
  });
});
