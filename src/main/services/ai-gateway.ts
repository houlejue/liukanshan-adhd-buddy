import { buildMessages } from "./task-decomposer/planner";
import { readChatTool, type ChatRouteInput, type ChatTool } from "../../shared/chat-tool";
import type {
  AiApiFormat,
  AiReasoningEffort,
  AiStepResult,
  ProposeStepInput,
  TestAiConfigResult,
} from "../../shared/types";
import { isHttpUrl, parseModelPayload, resolveAnthropicFallbackUrl, resolveEndpointUrl } from "../../shared/validators";
import { loadAiConfig, type AiConfig } from "./ai-config";
import { shouldAskModel } from "../../shared/intent";
import { demoProposal, fallbackProposal, isDemoTask, presentProposal, shouldUseDemoScript } from "./ai-proposals";

const BASE_TIMEOUT_MS = 15_000;
const ANTHROPIC_VERSION = "2023-06-01";
const shrinkCounts = new Map<string, number>();

export interface GatewayMessage {
  role: string;
  content: string;
}

interface RequestOptions {
  temperature: number;
  jsonMode: boolean;
}

interface ResponsesFlags {
  includeFormat: boolean;
  includeTemperature: boolean;
  includeReasoning: boolean;
  includeMaxTokens: boolean;
  storeFalse: boolean;
  stream: boolean;
}

interface ChatFlags {
  includeFormat: boolean;
  includeTemperature: boolean;
  includeReasoning: boolean;
  includeMaxTokens: boolean;
  useMaxCompletionTokens: boolean;
  stream: boolean;
}

interface AnthropicFlags {
  includeTemperature: boolean;
  includeThinking: boolean;
  stream: boolean;
  authMode: "x-api-key" | "bearer";
}

class GatewayHttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    readonly endpoint: string,
  ) {
    super(`接口状态 ${status}`);
  }
}

const STREAM_RETRY_STATUSES = new Set([400, 403, 422, 500, 502]);

function rejectsStreamError(detail: string): boolean {
  const lower = detail.toLowerCase();
  if (lower.includes("不支持流式") || lower.includes("仅支持非流")) return true;
  return lower.includes("stream") && (
    lower.includes("not support")
    || lower.includes("unsupported")
    || lower.includes("must be false")
    || lower.includes("cannot be true")
  );
}

function wantsStreamError(detail: string): boolean {
  if (rejectsStreamError(detail)) return false;
  const lower = detail.toLowerCase();
  return lower.includes("stream") || lower.includes("非流") || lower.includes("流式");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function readJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isEventStream(response: Response, bodyText: string): boolean {
  const ct = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (ct.includes("text/event-stream")) return true;
  const trimmed = bodyText.trimStart();
  return trimmed.startsWith("event:") || trimmed.startsWith("data:");
}

function splitSseDataLines(sseText: string): unknown[] {
  const events: unknown[] = [];
  for (const rawLine of sseText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    const parsed = readJsonSafe(data);
    if (parsed !== null) events.push(parsed);
  }
  return events;
}

/**
 * Estimates token count conservatively for mixed CJK and Latin text.
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x30ff)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.5 + other * 0.28) + 4;
}

/**
 * Trims conversation history from oldest to newest so system + history + prompt + output stay within `contextWindow`.
 */
export function trimHistoryToContext(
  systemPrompt: string,
  history: GatewayMessage[],
  currentUser: string,
  contextWindow: number,
  maxOutputTokens: number,
): GatewayMessage[] {
  if (!history.length) return [];
  const reservedOutput = Math.min(maxOutputTokens, Math.floor(contextWindow * 0.5));
  let remaining = contextWindow - reservedOutput - estimateTokens(systemPrompt) - estimateTokens(currentUser);
  if (remaining <= 0) return [];

  const kept: GatewayMessage[] = [];
  const recent = history.slice(-20);
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const item = recent[i];
    const text = item.content.trim();
    if (!text) continue;
    const cost = estimateTokens(text);
    if (cost > remaining) break;
    remaining -= cost;
    kept.unshift({ role: item.role === "assistant" ? "assistant" : "user", content: text });
  }
  return kept;
}

/**
 * Maps a reasoning effort tier to Anthropic extended-thinking `budget_tokens` and ensures `max_tokens > budget_tokens`.
 */
export function anthropicThinkingBudget(
  effort: AiReasoningEffort,
  maxOutputTokens: number,
): { budgetTokens: number; maxTokens: number } | null {
  if (effort === "none") return null;
  const desiredMap: Record<Exclude<AiReasoningEffort, "none">, number> = {
    minimal: 1024,
    low: 2048,
    medium: 4096,
    high: 8192,
    xhigh: 16384,
    max: 24576,
    ultra: 32768,
  };
  const desired = desiredMap[effort];
  const budgetTokens = maxOutputTokens >= 2048
    ? Math.min(desired, Math.max(1024, maxOutputTokens - 1024))
    : 1024;
  const maxTokens = Math.max(maxOutputTokens, budgetTokens + 1024);
  return { budgetTokens, maxTokens };
}

function timeoutForConfig(config: Pick<AiConfig, "supportsThinking" | "reasoningEffort">): number {
  if (!config.supportsThinking || config.reasoningEffort === "none") return BASE_TIMEOUT_MS;
  if (config.reasoningEffort === "minimal" || config.reasoningEffort === "low") return 30_000;
  if (config.reasoningEffort === "medium" || config.reasoningEffort === "high") return 60_000;
  return 90_000;
}

/**
 * Builds an OpenAI Responses API (`/responses`) request payload.
 */
export function buildResponsesPayload(
  config: Pick<AiConfig, "model" | "supportsThinking" | "reasoningEffort" | "maxOutputTokens">,
  messages: GatewayMessage[],
  flags: ResponsesFlags,
  temperature = 0.4,
): Record<string, unknown> {
  const instructions = messages
    .filter((item) => item.role === "system")
    .map((item) => item.content.trim())
    .filter(Boolean)
    .join("\n\n");
  const input = messages
    .filter((item) => item.role !== "system")
    .map((item) => ({
      role: item.role === "assistant" ? "assistant" : "user",
      content: [
        {
          type: item.role === "assistant" ? "output_text" : "input_text",
          text: item.content,
        },
      ],
    }));

  const hasJsonWord = input.some((item) => item.content.some((part) => /json/i.test(part.text)));
  if (flags.includeFormat && input.length > 0 && !hasJsonWord) {
    const last = input[input.length - 1];
    last.content[last.content.length - 1] = {
      ...last.content[last.content.length - 1],
      text: `${last.content[last.content.length - 1].text}\n\n请只返回 JSON。`,
    };
  }

  const thinkingActive = flags.includeReasoning && config.supportsThinking && config.reasoningEffort !== "none";
  const body: Record<string, unknown> = {
    model: config.model,
    input,
  };
  if (instructions) body.instructions = instructions;
  if (flags.includeMaxTokens) body.max_output_tokens = config.maxOutputTokens;
  if (thinkingActive) {
    body.reasoning = { effort: config.reasoningEffort };
  } else if (flags.includeTemperature) {
    body.temperature = temperature;
  }
  if (flags.includeFormat) body.text = { format: { type: "json_object" } };
  if (flags.storeFalse) body.store = false;
  if (flags.stream) body.stream = true;
  return body;
}

/**
 * Builds an OpenAI Chat Completions API (`/chat/completions`) request payload.
 */
export function buildChatCompletionsPayload(
  config: Pick<AiConfig, "model" | "supportsThinking" | "reasoningEffort" | "maxOutputTokens">,
  messages: GatewayMessage[],
  flags: ChatFlags,
  temperature = 0.4,
): Record<string, unknown> {
  const thinkingActive = flags.includeReasoning && config.supportsThinking && config.reasoningEffort !== "none";
  const body: Record<string, unknown> = {
    model: config.model,
    messages,
  };
  if (flags.includeMaxTokens) {
    if (flags.useMaxCompletionTokens) body.max_completion_tokens = config.maxOutputTokens;
    else body.max_tokens = config.maxOutputTokens;
  }
  if (thinkingActive) {
    body.reasoning_effort = config.reasoningEffort;
  } else if (flags.includeTemperature) {
    body.temperature = temperature;
  }
  if (flags.includeFormat) body.response_format = { type: "json_object" };
  if (flags.stream) body.stream = true;
  return body;
}

/**
 * Extracts assistant text from an OpenAI Responses API JSON payload (with Chat fallback).
 */
export function extractResponsesText(payload: unknown): string {
  const root = asRecord(payload);
  if (!root) return "";
  if (typeof root.output_text === "string" && root.output_text.trim()) {
    return root.output_text;
  }
  if (Array.isArray(root.output)) {
    const chunks: string[] = [];
    for (const item of root.output) {
      const entry = asRecord(item);
      if (!entry || entry.type === "reasoning") continue;
      if (typeof entry.text === "string" && entry.text) {
        chunks.push(entry.text);
        continue;
      }
      if (!Array.isArray(entry.content)) continue;
      for (const part of entry.content) {
        const block = asRecord(part);
        if (!block) continue;
        if (
          (block.type === "output_text" || block.type === "text" || !block.type)
          && typeof block.text === "string"
        ) {
          chunks.push(block.text);
        }
      }
    }
    const joined = chunks.join("");
    if (joined.trim()) return joined;
  }
  if (Array.isArray(root.choices)) {
    const first = asRecord(root.choices[0]);
    const message = asRecord(first?.message);
    if (typeof message?.content === "string") return message.content;
  }
  return "";
}

/**
 * Parses streamed SSE chunks from an OpenAI Responses API response.
 */
export function parseResponsesSse(sseText: string): string {
  const deltas: string[] = [];
  let doneText = "";
  let completedText = "";
  for (const evt of splitSseDataLines(sseText)) {
    const obj = asRecord(evt);
    if (!obj) continue;
    if (obj.type === "response.output_text.delta" && typeof obj.delta === "string") {
      deltas.push(obj.delta);
      continue;
    }
    if (obj.type === "response.output_text.done" && typeof obj.text === "string") {
      doneText = obj.text;
      continue;
    }
    if (obj.type === "response.completed" && obj.response) {
      const extracted = extractResponsesText(obj.response);
      if (extracted) completedText = extracted;
      continue;
    }
    if (Array.isArray(obj.choices)) {
      const first = asRecord(obj.choices[0]);
      const delta = asRecord(first?.delta);
      if (typeof delta?.content === "string") {
        deltas.push(delta.content);
      } else {
        const message = asRecord(first?.message);
        if (typeof message?.content === "string") deltas.push(message.content);
      }
    }
  }
  return deltas.join("") || doneText || completedText;
}

/**
 * Builds an Anthropic Messages API (`/anthropic/v1/messages`) request payload.
 */
export function buildAnthropicPayload(
  config: Pick<AiConfig, "model" | "supportsThinking" | "reasoningEffort" | "maxOutputTokens">,
  messages: GatewayMessage[],
  flags: Pick<AnthropicFlags, "includeTemperature" | "includeThinking" | "stream">,
  temperature = 0.4,
): Record<string, unknown> {
  const system = messages
    .filter((item) => item.role === "system")
    .map((item) => item.content.trim())
    .filter(Boolean)
    .join("\n\n");
  const mapped = messages
    .filter((item) => item.role !== "system")
    .map((item) => ({
      role: item.role === "assistant" ? "assistant" : "user",
      content: item.content,
    }));

  const thinking = flags.includeThinking && config.supportsThinking
    ? anthropicThinkingBudget(config.reasoningEffort, config.maxOutputTokens)
    : null;

  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: thinking ? thinking.maxTokens : config.maxOutputTokens,
    messages: mapped,
  };
  if (system) body.system = system;
  if (thinking) {
    body.thinking = { type: "enabled", budget_tokens: thinking.budgetTokens };
  } else if (flags.includeTemperature) {
    body.temperature = temperature;
  }
  if (flags.stream) body.stream = true;
  return body;
}

/**
 * Extracts text blocks from an Anthropic Messages JSON payload.
 */
export function extractAnthropicText(payload: unknown): string {
  const root = asRecord(payload);
  if (!root) return "";
  if (typeof root.content === "string") return root.content;
  if (Array.isArray(root.content)) {
    const chunks: string[] = [];
    for (const part of root.content) {
      const block = asRecord(part);
      if (!block || block.type === "thinking") continue;
      if ((block.type === "text" || !block.type) && typeof block.text === "string") {
        chunks.push(block.text);
      }
    }
    const joined = chunks.join("");
    if (joined.trim()) return joined;
  }
  return extractResponsesText(payload);
}

/**
 * Parses streamed SSE chunks from an Anthropic Messages API response.
 */
export function parseAnthropicSse(sseText: string): string {
  const chunks: string[] = [];
  for (const evt of splitSseDataLines(sseText)) {
    const obj = asRecord(evt);
    if (!obj) continue;
    if (obj.type === "content_block_delta") {
      const delta = asRecord(obj.delta);
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        chunks.push(delta.text);
      }
      continue;
    }
    if (obj.type === "content_block_start") {
      const block = asRecord(obj.content_block);
      if (block?.type === "text" && typeof block.text === "string") {
        chunks.push(block.text);
      }
    }
  }
  return chunks.join("") || parseResponsesSse(sseText);
}

/**
 * Extracts an error message from a JSON payload when an API embeds errors inside HTTP 200 bodies.
 */
export function extractJsonError(payload: unknown): string {
  const root = asRecord(payload);
  if (!root) return "";
  const err = asRecord(root.error);
  if (typeof err?.message === "string" && err.message.trim()) return err.message.trim();
  const nestedResp = asRecord(root.response);
  const nestedErr = asRecord(nestedResp?.error);
  if (typeof nestedErr?.message === "string" && nestedErr.message.trim()) return nestedErr.message.trim();
  return typeof root.message === "string" ? root.message.trim() : "";
}

/**
 * Extracts an error message from SSE failure events (`response.failed` or `error`) when an empty stream fails inline.
 */
export function extractSseError(sseText: string): string {
  for (const evt of splitSseDataLines(sseText)) {
    const obj = asRecord(evt);
    if (!obj) continue;
    if (obj.type === "response.failed" || obj.type === "error") {
      const msg = extractJsonError(obj);
      if (msg) return msg;
    }
    if (obj.error) {
      const msg = extractJsonError(obj);
      if (msg) return msg;
    }
  }
  return "";
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function requestViaResponses(
  config: AiConfig,
  messages: GatewayMessage[],
  options: RequestOptions,
  signal: AbortSignal,
): Promise<{ text: string; endpoint: string }> {
  const endpoint = resolveEndpointUrl(config.baseUrl, "responses");
  let flags: ResponsesFlags = {
    includeFormat: options.jsonMode,
    includeTemperature: true,
    includeReasoning: true,
    includeMaxTokens: true,
    storeFalse: false,
    stream: config.stream,
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const body = buildResponsesPayload(config, messages, flags, options.temperature);
    const response = await postJson(
      endpoint,
      { Authorization: `Bearer ${config.apiKey}` },
      body,
      signal,
    );
    let status = response.status;
    let detail = "";
    if (response.ok) {
      const raw = await response.text();
      const eventStream = isEventStream(response, raw);
      const text = eventStream
        ? parseResponsesSse(raw)
        : (extractResponsesText(readJsonSafe(raw)) || parseResponsesSse(raw));
      if (text.trim()) return { text, endpoint };
      const inlineError = eventStream ? extractSseError(raw) : extractJsonError(readJsonSafe(raw));
      if (!inlineError) return { text, endpoint };
      detail = inlineError;
      status = 400;
    } else {
      detail = await response.text().catch(() => "");
    }
    if (status !== 400) {
      if (STREAM_RETRY_STATUSES.has(status) && !flags.stream && wantsStreamError(detail)) {
        flags = { ...flags, stream: true };
        continue;
      }
      throw new GatewayHttpError(status, detail, endpoint);
    }
    const lower = detail.toLowerCase();
    const dropReasoning = flags.includeReasoning && (lower.includes("reasoning") || lower.includes("effort"));
    const dropMaxTokens = flags.includeMaxTokens && lower.includes("max_output_tokens");
    const nextStream = flags.stream ? !rejectsStreamError(detail) : wantsStreamError(detail);
    let nextFlags: ResponsesFlags = {
      includeFormat: false,
      includeTemperature: false,
      includeReasoning: dropReasoning ? false : flags.includeReasoning,
      includeMaxTokens: dropMaxTokens ? false : flags.includeMaxTokens,
      storeFalse: flags.storeFalse || lower.includes("store"),
      stream: nextStream,
    };
    const changed = nextFlags.includeFormat !== flags.includeFormat
      || nextFlags.includeTemperature !== flags.includeTemperature
      || nextFlags.includeReasoning !== flags.includeReasoning
      || nextFlags.includeMaxTokens !== flags.includeMaxTokens
      || nextFlags.storeFalse !== flags.storeFalse
      || nextFlags.stream !== flags.stream;
    if (!changed) {
      if (flags.includeReasoning || flags.includeMaxTokens) {
        nextFlags = { ...nextFlags, includeReasoning: false, includeMaxTokens: false };
      } else {
        throw new GatewayHttpError(400, detail, endpoint);
      }
    }
    flags = nextFlags;
  }
  throw new GatewayHttpError(400, "", endpoint);
}

async function requestViaChatCompletions(
  config: AiConfig,
  messages: GatewayMessage[],
  options: RequestOptions,
  signal: AbortSignal,
): Promise<{ text: string; endpoint: string }> {
  const endpoint = resolveEndpointUrl(config.baseUrl, "chat_completions");
  const headers = { Authorization: `Bearer ${config.apiKey}` };
  let flags: ChatFlags = {
    includeFormat: options.jsonMode,
    includeTemperature: true,
    includeReasoning: true,
    includeMaxTokens: true,
    useMaxCompletionTokens: false,
    stream: config.stream,
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const body = buildChatCompletionsPayload(config, messages, flags, options.temperature);
    const response = await postJson(endpoint, headers, body, signal);
    let status = response.status;
    let detail = "";
    if (response.ok) {
      const raw = await response.text();
      const eventStream = isEventStream(response, raw);
      const text = eventStream
        ? parseResponsesSse(raw)
        : (extractResponsesText(readJsonSafe(raw)) || parseResponsesSse(raw));
      if (text.trim()) return { text, endpoint };
      const inlineError = eventStream ? extractSseError(raw) : extractJsonError(readJsonSafe(raw));
      if (!inlineError) return { text, endpoint };
      detail = inlineError;
      status = 400;
    } else {
      detail = await response.text().catch(() => "");
    }
    if (status !== 400) {
      if (STREAM_RETRY_STATUSES.has(status) && !flags.stream && wantsStreamError(detail)) {
        flags = { ...flags, stream: true };
        continue;
      }
      throw new GatewayHttpError(status, detail, endpoint);
    }
    const lower = detail.toLowerCase();
    const wantsCompletionTokens = !flags.useMaxCompletionTokens && lower.includes("max_completion_tokens");
    const dropReasoning = flags.includeReasoning
      && (lower.includes("reasoning_effort") || lower.includes("reasoning") || lower.includes("effort"));
    const dropMaxTokens = flags.includeMaxTokens && !wantsCompletionTokens && lower.includes("max_tokens");
    const nextStream = flags.stream ? !rejectsStreamError(detail) : wantsStreamError(detail);
    let nextFlags: ChatFlags = {
      includeFormat: false,
      includeTemperature: false,
      includeReasoning: dropReasoning ? false : flags.includeReasoning,
      includeMaxTokens: dropMaxTokens ? false : flags.includeMaxTokens,
      useMaxCompletionTokens: flags.useMaxCompletionTokens || wantsCompletionTokens,
      stream: nextStream,
    };
    const changed = nextFlags.includeFormat !== flags.includeFormat
      || nextFlags.includeTemperature !== flags.includeTemperature
      || nextFlags.includeReasoning !== flags.includeReasoning
      || nextFlags.includeMaxTokens !== flags.includeMaxTokens
      || nextFlags.useMaxCompletionTokens !== flags.useMaxCompletionTokens
      || nextFlags.stream !== flags.stream;
    if (!changed) {
      if (flags.includeReasoning || flags.includeMaxTokens) {
        nextFlags = { ...nextFlags, includeReasoning: false, includeMaxTokens: false };
      } else {
        throw new GatewayHttpError(400, detail, endpoint);
      }
    }
    flags = nextFlags;
  }
  throw new GatewayHttpError(400, "", endpoint);
}

async function requestViaAnthropicMessages(
  config: AiConfig,
  messages: GatewayMessage[],
  options: RequestOptions,
  signal: AbortSignal,
): Promise<{ text: string; endpoint: string }> {
  const primaryUrl = resolveEndpointUrl(config.baseUrl, "anthropic_messages");
  const fallbackUrl = resolveAnthropicFallbackUrl(config.baseUrl);
  let endpoint = primaryUrl;
  let triedFallbackUrl = false;
  let flags: AnthropicFlags = {
    includeTemperature: true,
    includeThinking: true,
    stream: config.stream,
    authMode: "x-api-key",
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const headers: Record<string, string> = flags.authMode === "bearer"
      ? { Authorization: `Bearer ${config.apiKey}`, "anthropic-version": ANTHROPIC_VERSION }
      : { "x-api-key": config.apiKey, "anthropic-version": ANTHROPIC_VERSION };
    const body = buildAnthropicPayload(config, messages, flags, options.temperature);
    const response = await postJson(endpoint, headers, body, signal);
    let status = response.status;
    let detail = "";
    if (response.ok) {
      const raw = await response.text();
      const eventStream = isEventStream(response, raw);
      const text = eventStream
        ? parseAnthropicSse(raw)
        : (extractAnthropicText(readJsonSafe(raw)) || parseAnthropicSse(raw));
      if (text.trim()) return { text, endpoint };
      const inlineError = eventStream ? extractSseError(raw) : extractJsonError(readJsonSafe(raw));
      if (!inlineError) return { text, endpoint };
      detail = inlineError;
      status = 400;
    } else {
      detail = await response.text().catch(() => "");
    }
    if (status === 404 && !triedFallbackUrl && fallbackUrl && fallbackUrl !== endpoint) {
      triedFallbackUrl = true;
      endpoint = fallbackUrl;
      continue;
    }
    if (status === 401 && flags.authMode === "x-api-key") {
      flags = { ...flags, authMode: "bearer" };
      continue;
    }
    if (status !== 400) {
      if (STREAM_RETRY_STATUSES.has(status) && !flags.stream && wantsStreamError(detail)) {
        flags = { ...flags, stream: true };
        continue;
      }
      throw new GatewayHttpError(status, detail, endpoint);
    }
    const nextStream = flags.stream ? !rejectsStreamError(detail) : wantsStreamError(detail);
    const nextFlags: AnthropicFlags = {
      ...flags,
      includeTemperature: false,
      includeThinking: false,
      stream: nextStream,
    };
    const changed = nextFlags.includeTemperature !== flags.includeTemperature
      || nextFlags.includeThinking !== flags.includeThinking
      || nextFlags.stream !== flags.stream;
    if (changed) {
      flags = nextFlags;
      continue;
    }
    throw new GatewayHttpError(400, detail, endpoint);
  }
  throw new GatewayHttpError(400, "", endpoint);
}

async function requestModelText(
  config: AiConfig,
  messages: GatewayMessage[],
  options: RequestOptions,
  signal: AbortSignal,
): Promise<{ text: string; endpoint: string }> {
  if (config.apiFormat === "responses") {
    return requestViaResponses(config, messages, options, signal);
  }
  if (config.apiFormat === "anthropic_messages") {
    return requestViaAnthropicMessages(config, messages, options, signal);
  }
  return requestViaChatCompletions(config, messages, options, signal);
}

async function requestModel(input: ProposeStepInput, config: AiConfig): Promise<AiStepResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutForConfig(config));
  try {
    const messages = buildMessages(input);
    const { text } = await requestModelText(config, messages, { temperature: 0.4, jsonMode: true }, controller.signal);
    const parsed = parseModelPayload(text);
    return presentProposal(
      {
        requestId: input.requestId,
        message: parsed.message,
        nextStep: parsed.nextStep,
        suggestedAction: parsed.suggestedAction,
        source: "model",
      },
      input,
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function createProposal(input: ProposeStepInput, config: AiConfig = loadAiConfig()): Promise<AiStepResult> {
  if (!shouldAskModel(input.intent ?? "auto")) return presentProposal(fallbackProposal(input), input);
  if (shouldUseDemoScript(input, config)) {
    const count = input.mode === "shrink" ? (shrinkCounts.get(input.taskTitle) ?? 0) : 0;
    if (input.mode === "shrink") shrinkCounts.set(input.taskTitle, count + 1);
    return presentProposal(demoProposal(input, count), input);
  }
  if (!config.apiKey) return presentProposal(fallbackProposal(input), input);
  try {
    return await requestModel(input, config);
  } catch (error) {
    console.error("[buddy] 模型请求失败:", error instanceof Error ? error.message : "未知错误");
    if (isDemoTask(input)) return presentProposal(demoProposal(input, 0), input);
    return presentProposal(fallbackProposal(input), input);
  }
}

const ROUTE_PROMPT = [
  "你是刘看山，负责判断用户这句话要调用哪一个已有功能。",
  "只返回 JSON，对象包含 tool、args、message。",
  "tool 只能是 reply、startTimer、pauseTimer、resumeTimer、endTimer、extendTimer、breakTimer、planDay、confirmPlan、parkNote、createReminder、play、stretch、look、pauseTask、continueTask、completeStep、shrinkStep、choose。",
  "startTimer 的 args.minutes 只能是 5、10 或 15。",
  "planDay 的 args.wish 是想做的事。parkNote 的 args.text 是要记下的句子。",
  "createReminder 的 args 包含 kind（return 或 departure）、purpose、eventAt。出发可带 leadMinutes。eventAt 用本地时间 HH:mm。",
  "拿不准时 tool 必须是 choose，args.options 给出最可能的 2 到 4 项，每项含 tool、args 和 label。不要猜一个会改计时、提醒或任务的工具。",
  "message 只是一句短回复。不要宣称已经保存、已经计时或已经创建提醒。",
].join("\n");

function demoRoute(input: ChatRouteInput): ChatTool | null {
  if (!isDemoTask({
    requestId: "route",
    taskTitle: input.taskTitle,
    currentStep: input.currentStep,
    userMessage: input.text,
    mode: "start",
  })) return null;
  return { tool: "reply", args: {}, message: "" };
}

export async function routeChat(input: ChatRouteInput, config: AiConfig = loadAiConfig()): Promise<ChatTool | null> {
  const text = input.text.trim();
  if (!text) return null;
  if (!config.apiKey) return demoRoute(input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutForConfig(config));
  try {
    const userContent = [
      `任务：${input.taskTitle.trim() || "还没有"}`,
      `当前步骤：${input.currentStep.trim() || "还没有"}`,
      `专注计时进行中：${input.focusRunning ? "是" : "否"}`,
      `用户说：${text}`,
    ].join("\n");
    const trimmedHistory = trimHistoryToContext(
      ROUTE_PROMPT,
      input.history ?? [],
      userContent,
      config.contextWindow,
      config.maxOutputTokens,
    );
    const messages: GatewayMessage[] = [
      { role: "system", content: ROUTE_PROMPT },
      ...trimmedHistory,
      { role: "user", content: userContent },
    ];
    const { text: content } = await requestModelText(
      config,
      messages,
      { temperature: 0.2, jsonMode: true },
      controller.signal,
    );
    return readChatTool(content);
  } catch (error) {
    console.error("[buddy] 功能判断失败:", error instanceof Error ? error.message : "未知错误");
    return demoRoute(input);
  } finally {
    clearTimeout(timer);
  }
}

function protocolLabel(apiFormat: AiApiFormat): string {
  if (apiFormat === "responses") return "OpenAI Responses";
  if (apiFormat === "anthropic_messages") return "Anthropic Messages";
  return "OpenAI Chat Completions";
}

function sanitizeErrorText(text: string, apiKey: string): string {
  if (!apiKey) return text;
  return text.split(apiKey).join("***");
}

function formatTestHttpError(status: number): string {
  if (status === 401) return "API Key 无效或已过期（401）。";
  if (status === 403) return "无权访问该模型或接口（403）。";
  if (status === 404) return "接口地址不存在（404），请检查 Base URL 和接口协议。";
  if (status === 429) return "请求过于频繁或额度不足（429）。";
  if (status === 400) return "请求参数不被当前接口接受（400），请检查模型名称、思考档位或接口协议。";
  return `接口返回错误状态 ${status}。`;
}

/**
 * Tests connectivity against the configured AI endpoint using the selected protocol.
 */
export async function testAiConnection(config: AiConfig): Promise<TestAiConfigResult> {
  const endpoint = resolveEndpointUrl(config.baseUrl, config.apiFormat);
  if (!config.baseUrl.trim() || !isHttpUrl(config.baseUrl)) {
    return { ok: false, endpoint, message: "Base URL 格式无效，请填写 http:// 或 https:// 地址。" };
  }
  if (!config.apiKey.trim()) {
    return { ok: false, endpoint, message: "请先填写 API Key。" };
  }
  if (!config.model.trim()) {
    return { ok: false, endpoint, message: "请先填写模型名称。" };
  }

  const timeoutMs = timeoutForConfig(config);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const result = await requestModelText(
      config,
      [
        { role: "system", content: '你是连接测试助手。只返回 JSON：{"ok":true}' },
        { role: "user", content: '请返回 JSON：{"ok":true}' },
      ],
      { temperature: 0, jsonMode: true },
      controller.signal,
    );
    const latencyMs = Date.now() - startedAt;
    if (!result.text.trim()) {
      return {
        ok: false,
        endpoint: result.endpoint,
        latencyMs,
        message: "接口已连通，但未返回有效文本内容，请检查 Base URL 和接口协议。",
      };
    }
    return {
      ok: true,
      endpoint: result.endpoint,
      latencyMs,
      message: `连接成功（${protocolLabel(config.apiFormat)}，${latencyMs}ms）`,
    };
  } catch (error) {
    if (error instanceof GatewayHttpError) {
      return {
        ok: false,
        endpoint: error.endpoint,
        message: formatTestHttpError(error.status),
      };
    }
    if (error instanceof Error && error.name === "AbortError") {
      return {
        ok: false,
        endpoint,
        message: `连接超时（${Math.round(timeoutMs / 1000)} 秒），请检查网络或 Base URL。`,
      };
    }
    const detail = error instanceof Error ? sanitizeErrorText(error.message, config.apiKey) : "未知错误";
    return {
      ok: false,
      endpoint,
      message: `无法连接到接口：${detail}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export { fallbackProposal };
