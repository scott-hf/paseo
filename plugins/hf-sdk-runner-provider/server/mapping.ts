import type {
  ProviderMetric,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { TranscriptRecord } from "./runner.js";

// Maps sdk-runner transcript records ({seq, py_type, raw}; the Claude Agent SDK message dicts) to Paseo
// timeline items. Item ids are stable per record (`s<seq>-<block>` / `call-<tool_use_id>`), so replaying a
// record, or completing a running tool call, replaces the item instead of duplicating it.

export type Mapped =
  | { kind: "item"; item: ProviderTimelineItem; timestamp?: string }
  | { kind: "turn_end"; seq: number; failed: boolean; subtype: string; metrics: ProviderMetric[] };

const OUTPUT_MAX = 20_000;
const SUBAGENT_PREFIX = "[subagent] ";

function clip(text: string): string {
  return text.length <= OUTPUT_MAX ? text : `${text.slice(0, OUTPUT_MAX)}\n... (${text.length - OUTPUT_MAX} more characters)`;
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as any).text) : String(part)))
      .join("\n");
  }
  return content == null ? "" : String(content);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function callDetail(name: string, input: any, output?: string): ProviderToolCallDetail {
  const args = input && typeof input === "object" ? input : {};
  switch (name) {
    case "Bash":
      return { type: "shell", command: str(args.command), ...(output === undefined ? {} : { output }) };
    case "Read":
      return { type: "read", filePath: str(args.file_path), ...(output === undefined ? {} : { content: output }) };
    case "Edit":
      return {
        type: "edit",
        filePath: str(args.file_path),
        oldString: str(args.old_string),
        newString: str(args.new_string),
      };
    case "Write":
      return { type: "write", filePath: str(args.file_path), content: str(args.content) };
    case "Grep":
    case "Glob":
      return {
        type: "search",
        query: str(args.pattern),
        toolName: name === "Grep" ? "grep" : "glob",
        ...(output === undefined ? {} : { content: output }),
      };
    default:
      return { type: "unknown", input: args, output: output ?? null };
  }
}

const INTERRUPT_PLACEHOLDER = /^\[Request interrupted by user(?:[^\]]*)\]$/;

/** The text Claude Code records in place of a turn an interrupt stopped (upstream: isClaudeInterruptPlaceholderText). */
export function isInterruptPlaceholderText(value: unknown): boolean {
  return typeof value === "string" && INTERRUPT_PLACEHOLDER.test(value.trim());
}

export class TranscriptMapper {
  private readonly calls = new Map<string, { name: string; input: unknown }>();

  map(rec: TranscriptRecord): Mapped[] {
    const raw = rec.raw;
    if (!raw || typeof raw !== "object") return [];
    const prefix = raw.parent_tool_use_id ? SUBAGENT_PREFIX : "";
    const out: Mapped[] = [];
    const item = (value: ProviderTimelineItem) => out.push({ kind: "item", item: value, timestamp: rec.ts });

    if (rec.py_type === "UserMessage") {
      const content = raw.content;
      if (typeof content === "string") {
        if (content.trim() && !isInterruptPlaceholderText(content)) item({ type: "user_message", id: `s${rec.seq}-0`, text: prefix + content });
        return out;
      }
      (Array.isArray(content) ? content : []).forEach((block: any, index: number) => {
        if (!block || typeof block !== "object") return;
        if ("tool_use_id" in block) {
          const call = this.calls.get(String(block.tool_use_id));
          const text = clip(blockText(block.content));
          const name = call?.name ?? "tool";
          const detail = callDetail(name, call?.input, text);
          const id = `call-${block.tool_use_id}`;
          item(
            block.is_error
              ? { type: "tool_call", id, callId: String(block.tool_use_id), name, detail, status: "failed", error: text }
              : { type: "tool_call", id, callId: String(block.tool_use_id), name, detail, status: "completed", error: null },
          );
        } else if (typeof block.text === "string" && block.text.trim() && !isInterruptPlaceholderText(block.text)) {
          item({ type: "user_message", id: `s${rec.seq}-${index}`, text: prefix + block.text });
        }
      });
    } else if (rec.py_type === "AssistantMessage") {
      (Array.isArray(raw.content) ? raw.content : []).forEach((block: any, index: number) => {
        if (!block || typeof block !== "object") return;
        const id = `s${rec.seq}-${index}`;
        if ("name" in block && "input" in block) {
          this.calls.set(String(block.id), { name: String(block.name), input: block.input });
          item({
            type: "tool_call",
            id: `call-${block.id}`,
            callId: String(block.id),
            name: String(block.name),
            detail: callDetail(String(block.name), block.input),
            status: "running",
            error: null,
          });
        } else if ("thinking" in block) {
          if (str(block.thinking).trim()) item({ type: "reasoning", id, text: block.thinking });
        } else if (typeof block.text === "string" && block.text.trim()) {
          item({ type: "assistant_message", id, text: prefix + block.text });
        }
      });
    } else if (rec.py_type === "ResultMessage") {
      const metrics: ProviderMetric[] = [];
      if (typeof raw.num_turns === "number") metrics.push({ label: "Turns", value: String(raw.num_turns) });
      if (typeof raw.total_cost_usd === "number") {
        metrics.push({ label: "Cost", value: `$${raw.total_cost_usd.toFixed(2)}` });
      }
      out.push({
        kind: "turn_end",
        seq: rec.seq,
        failed: Boolean(raw.is_error),
        subtype: str(raw.subtype) || "success",
        metrics,
      });
    }
    return out;
  }
}
