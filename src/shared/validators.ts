import { z } from "zod";
import { normalize } from "./task";
import {
  HELP_INTENTS,
  createDefaultPetSettings,
  type AiApiFormat,
  type AiReasoningEffort,
  type AppState,
  type PetSettings,
} from "./types";

const taskSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  status: z.enum(["active", "paused", "completed"]),
  currentStep: z.string(),
  stepId: z.string().min(1).optional(),
  completedSteps: z.array(z.string()),
  lastUserNote: z.string().optional(),
  bookmark: z.object({
    done: z.string(),
    difficulty: z.string().optional(),
    nextAction: z.string(),
  }).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const parkedNoteSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  createdAt: z.string(),
});

export const appStateSchema = z.object({
  schemaVersion: z.literal(1),
  activeTaskId: z.string().nullable(),
  tasks: z.array(taskSchema),
  notes: z.array(parkedNoteSchema).optional(),
  buddyState: z.enum(["idle", "working", "paused", "completed"]),
  updatedAt: z.string(),
});

export const proposeStepSchema = z.object({
  requestId: z.string().min(1),
  taskTitle: z.string(),
  currentStep: z.string().optional(),
  userMessage: z.string(),
  mode: z.enum(["start", "shrink", "unstick"]),
  intent: z.enum(HELP_INTENTS).optional(),
});

export const modelResultSchema = z.object({
  message: z.string().min(1),
  nextStep: z.string().min(1),
  suggestedAction: z.enum(["start", "continue", "pause"]),
});

export function readAppState(text: string): AppState | null {
  try {
    const parsed = appStateSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return null;
    return normalize(parsed.data);
  } catch {
    return null;
  }
}

const petSettingsSchema = z.object({
  reduceMotion: z.boolean(),
  doNotDisturb: z.boolean(),
  hidden: z.boolean(),
  companion: z.enum(["quiet", "arranged"]).optional(),
});

export function readPetSettings(value: unknown): PetSettings | null {
  const parsed = petSettingsSchema.safeParse(value);
  if (!parsed.success) return null;
  return { ...createDefaultPetSettings(), ...parsed.data, companion: parsed.data.companion ?? "arranged" };
}

export const reminderDraftSchema = z.object({
  kind: z.enum(["return", "departure"]),
  purpose: z.string().trim().min(1).max(80),
  eventAt: z.string().min(1),
  leadMinutes: z.number().int().min(0).max(180).optional(),
});

export const reminderActivitySchema = z.object({
  composing: z.boolean(),
  still: z.boolean(),
});

export function parseModelPayload(text: string): z.infer<typeof modelResultSchema> {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("模型没有返回 JSON");
  return modelResultSchema.parse(JSON.parse(match[0]));
}

export const AI_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_STREAM = true;
export const DEFAULT_REASONING_EFFORT: AiReasoningEffort = "none";
export const DEFAULT_ENABLED_REASONING_EFFORTS: AiReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
export const MAX_AI_PROFILES = 12;

export const aiApiFormatSchema = z.enum(["responses", "chat_completions", "anthropic_messages"]);
export const aiReasoningEffortSchema = z.preprocess(
  (value) => (typeof value === "string" && value.trim().toLowerCase() === "off" ? "none" : value),
  z.enum(AI_REASONING_EFFORTS),
);

export function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const baseUrlField = z
  .string()
  .trim()
  .min(1, "请填写 Base URL")
  .max(500, "Base URL 太长了")
  .refine(isHttpUrl, "请填写有效的 http:// 或 https:// 地址");

const modelField = z.string().trim().min(1, "请填写模型名称").max(120, "模型名称太长了");

export const testAiConfigSchema = z.object({
  profileId: z.string().trim().min(1).max(64).optional(),
  baseUrl: baseUrlField,
  apiKey: z.string().max(500, "API Key 太长了").optional(),
  clearApiKey: z.boolean().optional(),
  model: modelField,
  apiFormat: aiApiFormatSchema,
  stream: z.boolean().optional(),
  supportsThinking: z.boolean().optional(),
  reasoningEffort: aiReasoningEffortSchema.optional(),
  contextWindow: z.coerce
    .number()
    .int("上下文长度必须是整数")
    .min(4096, "上下文长度至少为 4096")
    .max(2_000_000, "上下文长度不能超过 2000000")
    .optional(),
  maxOutputTokens: z.coerce
    .number()
    .int("最大输出 Token 必须是整数")
    .min(256, "最大输出 Token 至少为 256")
    .max(200_000, "最大输出 Token 不能超过 200000")
    .optional(),
});

export const saveAiConfigSchema = testAiConfigSchema.extend({
  profileName: z.string().trim().max(40, "配置名称太长了").optional(),
  reasoningEfforts: z
    .array(aiReasoningEffortSchema)
    .min(1, "至少勾选一个思考档位")
    .max(AI_REASONING_EFFORTS.length)
    .optional(),
  demoMode: z.boolean().optional(),
});

function stripKnownApiSuffix(clean: string): string {
  return clean
    .replace(/\/anthropic\/v1\/messages$/i, "")
    .replace(/\/v1\/messages$/i, "")
    .replace(/\/messages$/i, "")
    .replace(/\/chat\/completions$/i, "")
    .replace(/\/responses$/i, "");
}

function urlHost(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Resolves the concrete API request URL from a base URL and protocol choice.
 */
export function resolveEndpointUrl(baseUrl: string, apiFormat: AiApiFormat): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return "";
  if (apiFormat === "responses") {
    if (/\/responses$/i.test(clean)) return clean;
    return `${stripKnownApiSuffix(clean)}/responses`;
  }
  if (apiFormat === "chat_completions") {
    if (/\/chat\/completions$/i.test(clean)) return clean;
    return `${stripKnownApiSuffix(clean)}/chat/completions`;
  }
  if (/\/messages$/i.test(clean)) return clean;
  const base = stripKnownApiSuffix(clean);
  if (/\/anthropic\/v1$/i.test(base)) return `${base}/messages`;
  if (/\/anthropic$/i.test(base)) return `${base}/v1/messages`;
  if (urlHost(base) === "api.anthropic.com") {
    return /\/v1$/i.test(base) ? `${base}/messages` : `${base}/v1/messages`;
  }
  return `${base}/anthropic/v1/messages`;
}

/**
 * Provides a secondary `/v1/messages` or `/messages` endpoint when a relay serves Anthropic outside `/anthropic/v1/messages`.
 */
export function resolveAnthropicFallbackUrl(baseUrl: string): string | null {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean || /\/messages$/i.test(clean)) return null;
  const base = stripKnownApiSuffix(clean);
  if (/\/anthropic(\/v1)?$/i.test(base)) return null;
  if (urlHost(base) === "api.anthropic.com") return null;
  return /\/v1$/i.test(base) ? `${base}/messages` : `${base}/v1/messages`;
}
