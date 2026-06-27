import type {
  OpenRouterChatCompletionRequest,
  OpenRouterChatCompletionResponse,
  OpenRouterConfig,
} from './types.js';

export class OpenRouterClient {
  constructor(private readonly config: OpenRouterConfig) {}

  async chat(messages: OpenRouterChatCompletionRequest['messages']): Promise<{
    content: string;
    inputTokens: number;
    outputTokens: number;
  }> {
    if (!this.config.apiKey) {
      throw new Error(
        'OpenRouter API key is missing. Set OPENROUTER_API_KEY or pixel-agents.openrouter.apiKey.',
      );
    }
    const url = `${this.config.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://github.com/pixel-agents-hq/pixel-agents',
        'X-Title': 'Pixel Agents',
      },
      body: JSON.stringify({
        model: this.config.model,
        messages,
      } satisfies OpenRouterChatCompletionRequest),
    });

    const json = (await response.json().catch(() => ({}))) as OpenRouterChatCompletionResponse;
    if (!response.ok) {
      throw new Error(json.error?.message ?? `OpenRouter request failed (${response.status})`);
    }

    const content = normalizeContent(json.choices?.[0]?.message?.content);
    if (!content) {
      throw new Error('OpenRouter returned an empty response.');
    }

    return {
      content,
      inputTokens: json.usage?.prompt_tokens ?? 0,
      outputTokens: json.usage?.completion_tokens ?? 0,
    };
  }
}

function normalizeContent(
  content:
    | string
    | null
    | undefined
    | Array<{
        type?: string;
        text?: string;
      }>,
): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => part.text)
    .filter((text): text is string => typeof text === 'string' && text.length > 0)
    .join('\n');
}
