import type { Config } from '../config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export const llmEnabled = (c: Config) => Boolean(c.LLM_BASE_URL && c.LLM_API_KEY && c.LLM_MODEL);

/** One call to any OpenAI-compatible chat endpoint. */
export async function chat(config: Config, messages: ChatMessage[], tools: unknown[]): Promise<ChatMessage> {
  const response = await fetch(`${config.LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.LLM_API_KEY}` },
    body: JSON.stringify({ model: config.LLM_MODEL, messages, tools, temperature: 0, max_tokens: 400 }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`LLM returned ${response.status}`);
  const body = (await response.json()) as { choices?: { message?: ChatMessage }[] };
  const message = body.choices?.[0]?.message;
  if (!message) throw new Error('LLM returned no message');
  return message;
}
