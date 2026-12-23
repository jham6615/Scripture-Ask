// Tests for supabase/functions/ai/model.ts: what is sent to OpenAI for each model.
// Run: deno test --no-lock --no-prompt supabase/tests

import { assertEquals, assertRejects } from 'jsr:@std/assert@1';

import { askModel, DEFAULT_MODEL, requestBody } from '../functions/ai/model.ts';

const R = { messages: [{ role: 'user', content: 'hi, reply in JSON' }], temperature: 0.7, maxTokens: 3500 };

function fake(...replies: [number, unknown][]) {
  const sent: Record<string, unknown>[] = [];
  const fetcher = ((_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    const [status, body] = replies[sent.length - 1];
    return Promise.resolve(Response.json(body, { status }));
  }) as unknown as typeof fetch;
  return { sent, fetcher };
}
const answer = (content: unknown) => ({ choices: [{ message: { content } }] });

Deno.test('the new model gets its own token cap and no paid thinking; gpt-4o-mini keeps the old shape', () => {
  const luna = requestBody(DEFAULT_MODEL, R);
  assertEquals([luna.model, luna.max_completion_tokens, luna.reasoning_effort, luna.max_tokens], ['gpt-6-luna', 3500, 'none', undefined]);
  const mini = requestBody('gpt-4o-mini', R);
  assertEquals([mini.max_tokens, mini.max_completion_tokens, mini.reasoning_effort], [3500, undefined, undefined]);
  for (const b of [luna, mini]) assertEquals([b.temperature, b.response_format], [0.7, { type: 'json_object' }]);
});

Deno.test('a model that refuses temperature is asked once more without it', async () => {
  const f = fake([400, { error: { message: "Unsupported parameter: 'temperature'" } }], [200, answer('{}')]);
  assertEquals(await askModel('k', DEFAULT_MODEL, R, f.fetcher), '{}');
  assertEquals(f.sent.map((b) => 'temperature' in b), [true, false]);
});

Deno.test('other refusals and empty replies are errors, so the question is refunded', async () => {
  const bad = fake([400, { error: { message: 'bad request' } }]);
  await assertRejects(() => askModel('k', DEFAULT_MODEL, R, bad.fetcher), Error, 'OpenAI 400');
  assertEquals(bad.sent.length, 1);
  await assertRejects(() => askModel('k', DEFAULT_MODEL, R, fake([200, answer('')]).fetcher), Error, 'empty');
  await assertRejects(() => askModel('k', DEFAULT_MODEL, R, fake([200, answer(null)]).fetcher), Error, 'empty');
});

Deno.test('a model that never answers is given up on, so the question is refunded', async () => {
  const stalled = ((_url: string, init: RequestInit) =>
    new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
  await assertRejects(() => askModel('k', DEFAULT_MODEL, R, stalled, 20));
});
