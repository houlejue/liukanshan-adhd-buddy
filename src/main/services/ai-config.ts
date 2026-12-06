import { app } from "electron";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  AiApiFormat,
  AiConfigSummary,
  AiProfileSummary,
  AiReasoningEffort,
  SaveAiConfigInput,
  TestAiConfigInput,
} from "../../shared/types";
import {
  AI_REASONING_EFFORTS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_ENABLED_REASONING_EFFORTS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_STREAM,
  MAX_AI_PROFILES,
  aiApiFormatSchema,
  aiReasoningEffortSchema,
  saveAiConfigSchema,
} from "../../shared/validators";

const profileRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  model: z.string().optional(),
  apiFormat: aiApiFormatSchema.optional(),
  stream: z.boolean().optional(),
  supportsThinking: z.boolean().optional(),
  reasoningEffort: aiReasoningEffortSchema.optional(),
  reasoningEfforts: z.array(aiReasoningEffortSchema).optional(),
  contextWindow: z.number().int().optional(),
  maxOutputTokens: z.number().int().optional(),
});

const configFileSchema = z.object({
  activeProfileId: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  model: z.string().optional(),
  apiFormat: aiApiFormatSchema.optional(),
  stream: z.boolean().optional(),
  supportsThinking: z.boolean().optional(),
  reasoningEffort: aiReasoningEffortSchema.optional(),
  reasoningEfforts: z.array(aiReasoningEffortSchema).optional(),
  contextWindow: z.number().int().optional(),
  maxOutputTokens: z.number().int().optional(),
  demoMode: z.boolean().optional(),
  profiles: z.array(profileRecordSchema).optional(),
});

type RawProfileRecord = z.infer<typeof profileRecordSchema>;
type ConfigFile = z.infer<typeof configFileSchema>;

export interface AiProfileRecord {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiFormat: AiApiFormat;
  stream: boolean;
  supportsThinking: boolean;
  reasoningEffort: AiReasoningEffort;
  reasoningEfforts: AiReasoningEffort[];
  contextWindow: number;
  maxOutputTokens: number;
}

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  apiFormat: AiApiFormat;
  stream: boolean;
  supportsThinking: boolean;
  reasoningEffort: AiReasoningEffort;
  contextWindow: number;
  maxOutputTokens: number;
  demoMode: boolean;
}

export interface AiConfigOptions {
  projectPath?: string | null;
  packagedPath?: string | null;
  userPath?: string | null;
  env?: NodeJS.ProcessEnv;
}

let writeQueue: Promise<unknown> = Promise.resolve();

function enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(work, work);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function hasElectronApp(): boolean {
  return Boolean(app && typeof app.getPath === "function");
}

export function userConfigPath(): string {
  if (!hasElectronApp()) return "";
  return path.join(app.getPath("userData"), "config.json");
}

function packagedConfigPath(): string | null {
  if (!hasElectronApp() || !app.isPackaged) return null;
  return path.join(path.dirname(process.execPath), "config.json");
}

function projectConfigPath(): string | null {
  if (!hasElectronApp() || app.isPackaged) return null;
  return path.join(app.getAppPath(), "config.json");
}

function resolvePaths(options?: AiConfigOptions) {
  return {
    projectPath: options?.projectPath !== undefined ? options.projectPath : projectConfigPath(),
    packagedPath: options?.packagedPath !== undefined ? options.packagedPath : packagedConfigPath(),
    userPath: options?.userPath !== undefined ? options.userPath : userConfigPath(),
  };
}

function readConfigFile(file: string | null): ConfigFile {
  if (!file) return {};
  try {
    const parsed = configFileSchema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function layer(file: ConfigFile): ConfigFile {
  const next: ConfigFile = {};
  if (file.activeProfileId?.trim()) next.activeProfileId = file.activeProfileId.trim();
  if (file.baseUrl?.trim()) next.baseUrl = file.baseUrl.trim();
  if (file.apiKey !== undefined) next.apiKey = file.apiKey.trim();
  if (file.model?.trim()) next.model = file.model.trim();
  if (file.apiFormat) next.apiFormat = file.apiFormat;
  if (typeof file.stream === "boolean") next.stream = file.stream;
  if (typeof file.supportsThinking === "boolean") next.supportsThinking = file.supportsThinking;
  if (file.reasoningEffort) next.reasoningEffort = file.reasoningEffort;
  if (file.reasoningEfforts?.length) next.reasoningEfforts = file.reasoningEfforts;
  if (typeof file.contextWindow === "number") next.contextWindow = file.contextWindow;
  if (typeof file.maxOutputTokens === "number") next.maxOutputTokens = file.maxOutputTokens;
  if (typeof file.demoMode === "boolean") next.demoMode = file.demoMode;
  if (file.profiles?.length) next.profiles = file.profiles;
  return next;
}

function firstText(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (value?.trim()) return value.trim();
  }
  return "";
}

/**
 * Parses an API protocol identifier from environment variables or config strings.
 */
export function parseApiFormat(value?: string): AiApiFormat | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "responses" || normalized === "response") return "responses";
  if (normalized === "chat_completions" || normalized === "chat-completions" || normalized === "chat") {
    return "chat_completions";
  }
  if (
    normalized === "anthropic_messages"
    || normalized === "anthropic-messages"
    || normalized === "anthropic"
    || normalized === "messages"
  ) {
    return "anthropic_messages";
  }
  return undefined;
}

/**
 * Parses a thinking effort tier from environment variables or strings.
 */
export function parseReasoningEffort(value?: string): AiReasoningEffort | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "off" || normalized === "none") return "none";
  if (
    normalized === "minimal"
    || normalized === "low"
    || normalized === "medium"
    || normalized === "high"
    || normalized === "xhigh"
    || normalized === "max"
    || normalized === "ultra"
  ) {
    return normalized;
  }
  return undefined;
}

/**
 * Parses a bounded positive integer from an environment variable string.
 */
export function parsePositiveInt(value: string | undefined, min: number, max: number): number | undefined {
  if (!value?.trim() || !/^\d+$/.test(value.trim())) return undefined;
  const num = Number(value.trim());
  if (!Number.isSafeInteger(num) || num < min || num > max) return undefined;
  return num;
}

/**
 * Parses a boolean environment variable (`1`/`true` vs `0`/`false`).
 */
export function parseBooleanEnv(value?: string): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  return undefined;
}

/**
 * Masks an API key for display in the renderer without exposing secrets.
 */
export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function urlHostname(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function defaultApiFormat(baseUrl: string, hasStoredKey: boolean): AiApiFormat {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  const host = urlHostname(clean);
  if (
    /\/messages$/i.test(clean)
    || /\/anthropic(\/v1)?$/i.test(clean)
    || host === "api.anthropic.com"
  ) {
    return "anthropic_messages";
  }
  if (/\/chat\/completions$/i.test(clean) || host === "api.deepseek.com") {
    return "chat_completions";
  }
  return hasStoredKey ? "chat_completions" : "responses";
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) return fallback;
  return rounded;
}

function normalizeReasoningEfforts(
  raw: AiReasoningEffort[] | undefined,
  activeEffort: AiReasoningEffort,
): AiReasoningEffort[] {
  const picked = new Set<AiReasoningEffort>(raw?.length ? raw : DEFAULT_ENABLED_REASONING_EFFORTS);
  if (activeEffort !== "none") picked.add(activeEffort);
  return AI_REASONING_EFFORTS.filter((tier) => picked.has(tier));
}

function normalizeProfile(raw: RawProfileRecord, fallbackName: string): AiProfileRecord {
  const baseUrl = firstText(raw.baseUrl, "https://api.openai.com/v1");
  const apiKey = raw.apiKey?.trim() ?? "";
  const model = firstText(raw.model, "gpt-4o-mini");
  const apiFormat = raw.apiFormat ?? defaultApiFormat(baseUrl, Boolean(apiKey));
  const reasoningEffort = raw.reasoningEffort ?? DEFAULT_REASONING_EFFORT;
  const reasoningEfforts = normalizeReasoningEfforts(raw.reasoningEfforts, reasoningEffort);
  const supportsThinking = typeof raw.supportsThinking === "boolean"
    ? raw.supportsThinking
    : reasoningEffort !== "none";
  return {
    id: raw.id,
    name: raw.name?.trim() || fallbackName,
    baseUrl,
    apiKey,
    model,
    apiFormat,
    stream: typeof raw.stream === "boolean" ? raw.stream : DEFAULT_STREAM,
    supportsThinking,
    reasoningEffort,
    reasoningEfforts,
    contextWindow: clampInt(raw.contextWindow, 4096, 2_000_000, DEFAULT_CONTEXT_WINDOW),
    maxOutputTokens: clampInt(raw.maxOutputTokens, 256, 200_000, DEFAULT_MAX_OUTPUT_TOKENS),
  };
}

function loadMergedFiles(options?: AiConfigOptions): ConfigFile {
  const { projectPath, packagedPath, userPath } = resolvePaths(options);
  return {
    ...layer(readConfigFile(projectPath)),
    ...layer(readConfigFile(packagedPath)),
    ...layer(readConfigFile(userPath)),
  };
}

function resolveStore(options?: AiConfigOptions): {
  profiles: AiProfileRecord[];
  active: AiProfileRecord;
  demoMode: boolean;
} {
  const merged = loadMergedFiles(options);
  const profiles = merged.profiles?.length
    ? merged.profiles.map((item, idx) => normalizeProfile(item, item.model?.trim() || `配置 ${idx + 1}`))
    : [
        normalizeProfile(
          {
            id: "default",
            name: merged.model?.trim() || "默认配置",
            baseUrl: merged.baseUrl,
            apiKey: merged.apiKey,
            model: merged.model,
            apiFormat: merged.apiFormat,
            stream: merged.stream,
            supportsThinking: merged.supportsThinking,
            reasoningEffort: merged.reasoningEffort,
            reasoningEfforts: merged.reasoningEfforts,
            contextWindow: merged.contextWindow,
            maxOutputTokens: merged.maxOutputTokens,
          },
          "默认配置",
        ),
      ];
  const active = profiles.find((item) => item.id === merged.activeProfileId) ?? profiles[0];
  return {
    profiles,
    active,
    demoMode: merged.demoMode === true,
  };
}

function toProfileSummary(profile: AiProfileRecord): AiProfileSummary {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    apiFormat: profile.apiFormat,
    stream: profile.stream,
    supportsThinking: profile.supportsThinking,
    reasoningEffort: profile.reasoningEffort,
    reasoningEfforts: profile.reasoningEfforts,
    contextWindow: profile.contextWindow,
    maxOutputTokens: profile.maxOutputTokens,
    hasApiKey: Boolean(profile.apiKey),
    apiKeyMasked: maskApiKey(profile.apiKey),
  };
}

function newProfileId(): string {
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

async function writeConfigStore(
  userPath: string,
  profiles: AiProfileRecord[],
  activeProfileId: string,
  demoMode: boolean,
): Promise<void> {
  const active = profiles.find((item) => item.id === activeProfileId) ?? profiles[0];
  const payload = {
    activeProfileId: active.id,
    baseUrl: active.baseUrl,
    apiKey: active.apiKey,
    model: active.model,
    apiFormat: active.apiFormat,
    stream: active.stream,
    supportsThinking: active.supportsThinking,
    reasoningEffort: active.reasoningEffort,
    reasoningEfforts: active.reasoningEfforts,
    contextWindow: active.contextWindow,
    maxOutputTokens: active.maxOutputTokens,
    demoMode,
    profiles,
  };
  await fsp.mkdir(path.dirname(userPath), { recursive: true });
  const tmp = `${userPath}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  try {
    await fsp.rename(tmp, userPath);
  } catch {
    await fsp.copyFile(tmp, userPath);
    await fsp.rm(tmp, { force: true });
  }
}

export function loadAiConfig(options?: AiConfigOptions): AiConfig {
  const { active, demoMode } = resolveStore(options);
  const env = options?.env ?? process.env;
  const demoFromEnv = env.DEMO_MODE;
  const baseUrl = firstText(env.AI_BASE_URL, active.baseUrl, "https://api.openai.com/v1");
  const apiKey = firstText(env.AI_API_KEY, active.apiKey);
  const model = firstText(env.AI_MODEL, active.model, "gpt-4o-mini");
  const apiFormat = parseApiFormat(env.AI_API_FORMAT)
    ?? (env.AI_BASE_URL?.trim() ? defaultApiFormat(baseUrl, Boolean(apiKey)) : active.apiFormat);
  const envStream = parseBooleanEnv(env.AI_STREAM);
  const stream = envStream ?? active.stream;
  const envEffort = parseReasoningEffort(env.AI_REASONING_EFFORT);
  const reasoningEffort = envEffort ?? active.reasoningEffort;
  const supportsThinking = envEffort && envEffort !== "none" ? true : active.supportsThinking;
  const contextWindow = parsePositiveInt(env.AI_CONTEXT_WINDOW, 4096, 2_000_000) ?? active.contextWindow;
  const maxOutputTokens = parsePositiveInt(env.AI_MAX_OUTPUT_TOKENS, 256, 200_000) ?? active.maxOutputTokens;
  return {
    baseUrl,
    apiKey,
    model,
    apiFormat,
    stream,
    supportsThinking,
    reasoningEffort,
    contextWindow,
    maxOutputTokens,
    demoMode: demoFromEnv === "1" ? true : demoFromEnv === "0" ? false : demoMode,
  };
}

/**
 * Returns a renderer-safe summary of all profiles and active AI configuration with keys masked.
 */
export function getAiConfigSummary(options?: AiConfigOptions): AiConfigSummary {
  const { profiles, active } = resolveStore(options);
  const effective = loadAiConfig(options);
  const env = options?.env ?? process.env;
  const { userPath } = resolvePaths(options);
  return {
    activeProfileId: active.id,
    activeProfileName: active.name,
    baseUrl: effective.baseUrl,
    model: effective.model,
    apiFormat: effective.apiFormat,
    stream: effective.stream,
    supportsThinking: effective.supportsThinking,
    reasoningEffort: effective.reasoningEffort,
    reasoningEfforts: normalizeReasoningEfforts(active.reasoningEfforts, effective.reasoningEffort),
    contextWindow: effective.contextWindow,
    maxOutputTokens: effective.maxOutputTokens,
    demoMode: effective.demoMode,
    hasApiKey: Boolean(effective.apiKey),
    apiKeyMasked: maskApiKey(effective.apiKey),
    configPath: userPath ?? "",
    profiles: profiles.map(toProfileSummary),
    envOverrides: {
      baseUrl: Boolean(env.AI_BASE_URL?.trim()),
      apiKey: Boolean(env.AI_API_KEY?.trim()),
      model: Boolean(env.AI_MODEL?.trim()),
      apiFormat: Boolean(parseApiFormat(env.AI_API_FORMAT)),
      stream: parseBooleanEnv(env.AI_STREAM) !== undefined,
      reasoningEffort: Boolean(parseReasoningEffort(env.AI_REASONING_EFFORT)),
      contextWindow: Boolean(parsePositiveInt(env.AI_CONTEXT_WINDOW, 4096, 2_000_000)),
      maxOutputTokens: Boolean(parsePositiveInt(env.AI_MAX_OUTPUT_TOKENS, 256, 200_000)),
      demoMode: env.DEMO_MODE === "1" || env.DEMO_MODE === "0",
    },
  };
}

/**
 * Atomically saves a profile (updating existing or creating a new one) and marks it active.
 */
export function saveAiConfig(input: SaveAiConfigInput, options?: AiConfigOptions): Promise<AiConfigSummary> {
  const parsed = saveAiConfigSchema.parse(input);
  return enqueueWrite(async () => {
    const { userPath } = resolvePaths(options);
    if (!userPath) throw new Error("未找到配置文件路径");
    const store = resolveStore(options);
    const profiles = store.profiles.map((item) => ({ ...item }));
    const demoMode = parsed.demoMode ?? store.demoMode;

    const creatingNew = parsed.profileId === "__new__";
    const targetId = creatingNew ? newProfileId() : (parsed.profileId ?? store.active.id);
    const existingIndex = creatingNew ? -1 : profiles.findIndex((item) => item.id === targetId);
    const existing = existingIndex >= 0 ? profiles[existingIndex] : undefined;

    if (!existing && profiles.length >= MAX_AI_PROFILES) {
      throw new Error(`最多保存 ${MAX_AI_PROFILES} 套模型配置`);
    }

    const nextApiKey = parsed.clearApiKey
      ? ""
      : parsed.apiKey?.trim() || (existing ? existing.apiKey : "");

    const supportsThinking = parsed.supportsThinking ?? existing?.supportsThinking ?? false;
    const rawEffort = parsed.reasoningEffort ?? existing?.reasoningEffort ?? DEFAULT_REASONING_EFFORT;
    const reasoningEfforts = parsed.reasoningEfforts
      ? normalizeReasoningEfforts(parsed.reasoningEfforts, "none")
      : normalizeReasoningEfforts(existing?.reasoningEfforts, rawEffort);
    const reasoningEffort = supportsThinking && !reasoningEfforts.includes(rawEffort)
      ? reasoningEfforts[0]
      : rawEffort;

    const nextRecord: AiProfileRecord = {
      id: targetId,
      name: parsed.profileName?.trim() || existing?.name || parsed.model,
      baseUrl: parsed.baseUrl,
      apiKey: nextApiKey,
      model: parsed.model,
      apiFormat: parsed.apiFormat,
      stream: parsed.stream ?? existing?.stream ?? DEFAULT_STREAM,
      supportsThinking,
      reasoningEffort,
      reasoningEfforts,
      contextWindow: parsed.contextWindow ?? existing?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: parsed.maxOutputTokens ?? existing?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    };

    if (existingIndex >= 0) {
      profiles[existingIndex] = nextRecord;
    } else {
      profiles.push(nextRecord);
    }

    await writeConfigStore(userPath, profiles, nextRecord.id, demoMode);
    return getAiConfigSummary(options);
  });
}

/**
 * Switches the active AI profile and mirrors it as the primary config.
 */
export function switchAiProfile(profileId: string, options?: AiConfigOptions): Promise<AiConfigSummary> {
  const id = profileId.trim();
  return enqueueWrite(async () => {
    const { userPath } = resolvePaths(options);
    if (!userPath) throw new Error("未找到配置文件路径");
    const store = resolveStore(options);
    const target = store.profiles.find((item) => item.id === id);
    if (!target) throw new Error("未找到对应的模型配置");
    await writeConfigStore(userPath, store.profiles, target.id, store.demoMode);
    return getAiConfigSummary(options);
  });
}

/**
 * Deletes a saved AI profile, keeping at least one configuration intact.
 */
export function deleteAiProfile(profileId: string, options?: AiConfigOptions): Promise<AiConfigSummary> {
  const id = profileId.trim();
  return enqueueWrite(async () => {
    const { userPath } = resolvePaths(options);
    if (!userPath) throw new Error("未找到配置文件路径");
    const store = resolveStore(options);
    if (store.profiles.length <= 1) throw new Error("至少保留一套模型配置");
    const nextProfiles = store.profiles.filter((item) => item.id !== id);
    if (nextProfiles.length === store.profiles.length) throw new Error("未找到对应的模型配置");
    const nextActiveId = store.active.id === id ? nextProfiles[0].id : store.active.id;
    await writeConfigStore(userPath, nextProfiles, nextActiveId, store.demoMode);
    return getAiConfigSummary(options);
  });
}

/**
 * Resolves the effective configuration used during a connection test before saving.
 */
export function resolveTestAiConfig(input: TestAiConfigInput, options?: AiConfigOptions): AiConfig {
  const current = loadAiConfig(options);
  const store = resolveStore(options);
  let storedKey = current.apiKey;
  if (input.profileId === "__new__") {
    storedKey = "";
  } else if (input.profileId) {
    const matched = store.profiles.find((item) => item.id === input.profileId);
    storedKey = matched ? matched.apiKey : "";
  }
  const apiKey = input.clearApiKey ? "" : (input.apiKey?.trim() || storedKey);
  return {
    baseUrl: input.baseUrl.trim(),
    apiKey,
    model: input.model.trim(),
    apiFormat: input.apiFormat,
    stream: input.stream ?? current.stream,
    supportsThinking: input.supportsThinking ?? current.supportsThinking,
    reasoningEffort: input.reasoningEffort ?? current.reasoningEffort,
    contextWindow: input.contextWindow ?? current.contextWindow,
    maxOutputTokens: input.maxOutputTokens ?? current.maxOutputTokens,
    demoMode: current.demoMode,
  };
}
