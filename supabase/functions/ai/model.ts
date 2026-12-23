// The OpenAI call, kept apart from index.ts so the request can be tested (see supabase/tests/model.test.ts).
//
// OpenAI switches gpt-4o-mini off on January 14, 2027 and names gpt-6-luna as its replacement. Until then the
// AI_MODEL secret can be set to gpt-4o-mini to go back without a deploy.

export const DEFAULT_MODEL = 'gpt-6-luna';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

export type ModelRequest = {
  messages: { role: string; content: string }[];
  temperature: number;
  maxTokens: number;
};

/**
 * The request body for a model. Models after gpt-4o think before answering unless told not to; that
 * thinking is billed as output and counts against the token cap, so it's switched off.
 */
export function requestBody(model: string, r: ModelRequest, withTemperature = true): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: r.messages,
    response_format: { type: 'json_object' },
  };
  if (withTemperature) body.temperature = r.temperature;
  if (model.startsWith('gpt-4o')) body.max_tokens = r.maxTokens;
  else {
    body.max_completion_tokens = r.maxTokens;
    body.reasoning_effort = 'none';
  }
  return body;
}

/** Ask the model and return its reply. Throws with OpenAI's status when it refuses, or on an empty reply. */
export async function askModel(
  key: string,
  model: string,
  r: ModelRequest,
  fetcher: typeof fetch = fetch,
  timeoutMs = 90_000,
): Promise<string> {
  // One deadline for both tries, short of the platform's own, so a stalled answer is refunded.
  const signal = AbortSignal.timeout(timeoutMs);
  const send = (withTemperature: boolean) =>
    fetcher(OPENAI_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody(model, r, withTemperature)),
      signal,
    });

  let res = await send(true);
  let problem = res.ok ? '' : await res.text();
  // Some newer models refuse a temperature. The answer matters more than its variety, so ask without one.
  if (res.status === 400 && /temperature/i.test(problem)) {
    res = await send(false);
    problem = res.ok ? '' : await res.text();
  }
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${problem}`);
  const content = (await res.json())?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('OpenAI sent an empty reply');
  return content;
}
