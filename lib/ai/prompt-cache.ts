import type { LanguageModel, ModelMessage, SystemModelMessage } from 'ai';

/** Anthropic accepts at most this many cache breakpoints per request */
const MAX_CACHE_BREAKPOINTS = 4;
const ANTHROPIC_EPHEMERAL_CACHE = {
  anthropic: { cacheControl: { type: 'ephemeral' } },
} as const;

/**
 * A Claude model on the Anthropic Messages API. Anthropic-compatible stand-ins
 * (e.g. MiniMax on the same adapter) are excluded: they may reject or ignore
 * cache_control.
 */
export function isAnthropicClaudeModel(model: LanguageModel): boolean {
  if (!model || typeof model !== 'object') return false;
  const { provider, modelId } = model as { provider?: unknown; modelId?: unknown };
  return (
    typeof provider === 'string' &&
    provider.startsWith('anthropic') &&
    typeof modelId === 'string' &&
    modelId.toLowerCase().includes('claude')
  );
}

/**
 * The system prompt and messages as sent: the segment marker removed, and
 * for prompt caching on a Claude model, cache breakpoints on the stable
 * system segments and on the newest message.
 */
export function applyPromptCaching(
  systemPrompt: string | undefined,
  messages: ModelMessage[],
  opts: {
    languageModel: LanguageModel;
    systemPromptSegmentBreak?: string;
    promptCaching?: boolean;
  },
): { system: string | SystemModelMessage[] | undefined; messages: ModelMessage[] } {
  if (systemPrompt === undefined) return { system: undefined, messages };
  const segments = opts.systemPromptSegmentBreak
    ? systemPrompt.split(opts.systemPromptSegmentBreak)
    : [systemPrompt];
  if (!opts.promptCaching || !isAnthropicClaudeModel(opts.languageModel)) {
    return { system: segments.join(''), messages };
  }

  // Empty text blocks are rejected; one breakpoint stays for the newest message
  const blocks = segments.filter((segment) => segment.trim().length > 0);
  const cachedBlocks = Math.min(
    MAX_CACHE_BREAKPOINTS - 1,
    blocks.length > 1 ? blocks.length - 1 : blocks.length,
  );
  const system = blocks.map(
    (content, index): SystemModelMessage => ({
      role: 'system',
      content,
      ...(index < cachedBlocks ? { providerOptions: ANTHROPIC_EPHEMERAL_CACHE } : {}),
    }),
  );
  const last = messages.at(-1);
  return {
    system,
    messages: last
      ? [
          ...messages.slice(0, -1),
          {
            ...last,
            providerOptions: { ...last.providerOptions, ...ANTHROPIC_EPHEMERAL_CACHE },
          } as ModelMessage,
        ]
      : messages,
  };
}
