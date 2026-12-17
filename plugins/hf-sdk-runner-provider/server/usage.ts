import type { ProviderUsage } from "@getpaseo/plugin/server/provider";
import type { SessionRow } from "./runner.js";

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * The run's context numbers for Paseo's "Context window" popover (`lastUsage.contextWindowUsedTokens` /
 * `contextWindowMaxTokens`). The runner row carries `context_tokens` / `context_max_tokens` from the SDK's
 * `get_context_usage()` (hook-written after each turn; max = the auto-compact window, 100k for a local model).
 * That is model-agnostic, so a local Ollama run needs no per-model context table; a row that has none yet falls
 * back to the last ResultMessage usage for the used count only. Undefined when nothing is known.
 */
export function usageFromRow(row: SessionRow): ProviderUsage | undefined {
  const last = (row.last_usage ?? {}) as Record<string, unknown>;
  const input = num(last.input_tokens);
  const cacheRead = num(last.cache_read_input_tokens);
  const cacheCreate = num(last.cache_creation_input_tokens);
  const fallbackUsed =
    input === undefined && cacheRead === undefined && cacheCreate === undefined
      ? undefined
      : (input ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0);
  const used = num(row.context_tokens) ?? fallbackUsed;
  const max = num(row.context_max_tokens);
  const usage: ProviderUsage = {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(cacheRead === undefined ? {} : { cachedInputTokens: cacheRead }),
    ...(num(last.output_tokens) === undefined ? {} : { outputTokens: num(last.output_tokens) }),
    ...(used === undefined ? {} : { contextWindowUsedTokens: used }),
    ...(max === undefined || max <= 0 ? {} : { contextWindowMaxTokens: max }),
  };
  return Object.keys(usage).length ? usage : undefined;
}
