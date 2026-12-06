import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  deleteAiProfile,
  getAiConfigSummary,
  loadAiConfig,
  maskApiKey,
  parseApiFormat,
  parseReasoningEffort,
  resolveTestAiConfig,
  saveAiConfig,
  switchAiProfile,
} from "./ai-config";

function tempConfigPath(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "liukanshan-ai-config-"));
  return { dir, file: path.join(dir, "config.json") };
}

test("maskApiKey 隐藏中间密钥字符且不泄露短密钥", () => {
  assert.equal(maskApiKey(""), "");
  assert.equal(maskApiKey("12345678"), "••••");
  assert.equal(maskApiKey("sk-abcdefgh1234"), "sk-a••••1234");
});

test("parseApiFormat 兼容常见接口协议别名", () => {
  assert.equal(parseApiFormat("responses"), "responses");
  assert.equal(parseApiFormat("RESPONSE"), "responses");
  assert.equal(parseApiFormat("chat_completions"), "chat_completions");
  assert.equal(parseApiFormat("chat"), "chat_completions");
  assert.equal(parseApiFormat("anthropic_messages"), "anthropic_messages");
  assert.equal(parseApiFormat("anthropic"), "anthropic_messages");
  assert.equal(parseApiFormat("unknown"), undefined);
});

test("saveAiConfig 支持保存三种协议、留空保留密钥与显式清除密钥", async () => {
  const { dir, file } = tempConfigPath();
  const options = { projectPath: null, packagedPath: null, userPath: file, env: {} };
  try {
    const first = await saveAiConfig(
      {
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-secret-key-9999",
        model: "gpt-4.1-mini",
        apiFormat: "responses",
      },
      options,
    );
    assert.equal(first.hasApiKey, true);
    assert.equal(first.apiKeyMasked, "sk-s••••9999");
    assert.equal(first.apiFormat, "responses");

    const preserved = await saveAiConfig(
      {
        baseUrl: "https://relay.example.com",
        model: "claude-3-7-sonnet",
        apiFormat: "anthropic_messages",
      },
      options,
    );
    assert.equal(preserved.hasApiKey, true);
    assert.equal(preserved.apiFormat, "anthropic_messages");
    assert.equal(loadAiConfig(options).apiKey, "sk-secret-key-9999");

    const cleared = await saveAiConfig(
      {
        baseUrl: "https://relay.example.com/v1",
        clearApiKey: true,
        model: "gpt-4o-mini",
        apiFormat: "chat_completions",
      },
      options,
    );
    assert.equal(cleared.hasApiKey, false);
    assert.equal(cleared.apiKeyMasked, "");
    assert.equal(loadAiConfig(options).apiKey, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("默认 apiFormat 与 AI_API_FORMAT 环境变量覆盖规则", () => {
  const { dir, file } = tempConfigPath();
  try {
    assert.equal(loadAiConfig({ projectPath: null, packagedPath: null, userPath: file, env: {} }).apiFormat, "responses");

    fs.writeFileSync(file, JSON.stringify({
      baseUrl: "https://api.deepseek.com",
      apiKey: "sk-ds",
      model: "deepseek-chat",
    }), "utf8");
    assert.equal(loadAiConfig({ projectPath: null, packagedPath: null, userPath: file, env: {} }).apiFormat, "chat_completions");

    fs.writeFileSync(file, JSON.stringify({
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant",
      model: "claude-3-7-sonnet",
    }), "utf8");
    assert.equal(loadAiConfig({ projectPath: null, packagedPath: null, userPath: file, env: {} }).apiFormat, "anthropic_messages");

    const env = {
      AI_BASE_URL: "https://proxy.example.com/v1",
      AI_API_KEY: "sk-env-123456",
      AI_MODEL: "gpt-4.1",
      AI_API_FORMAT: "responses",
      DEMO_MODE: "0",
    };
    const summary = getAiConfigSummary({ projectPath: null, packagedPath: null, userPath: file, env });
    assert.equal(summary.apiFormat, "responses");
    assert.equal(summary.envOverrides.apiFormat, true);
    assert.equal(summary.envOverrides.apiKey, true);

    const testDraft = resolveTestAiConfig(
      { baseUrl: "https://custom.example.com", model: "claude-3-7-sonnet", apiFormat: "anthropic_messages" },
      { projectPath: null, packagedPath: null, userPath: file, env },
    );
    assert.equal(testDraft.apiKey, "sk-env-123456");
    assert.equal(testDraft.apiFormat, "anthropic_messages");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("支持多配置预设切换、删除、独立密钥隔离与思考/上下文参数环境变量覆盖", async () => {
  const { dir, file } = tempConfigPath();
  const options = { projectPath: null, packagedPath: null, userPath: file, env: {} };
  try {
    assert.equal(parseReasoningEffort("XHIGH"), "xhigh");
    assert.equal(parseReasoningEffort("MAX"), "max");
    assert.equal(parseReasoningEffort("ultra"), "ultra");
    assert.equal(parseReasoningEffort("none"), "none");
    assert.equal(parseReasoningEffort("off"), "none");

    const s1 = await saveAiConfig(
      {
        profileId: "default",
        profileName: "GPT 主力",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-gpt-11112222",
        model: "gpt-5",
        apiFormat: "responses",
        supportsThinking: true,
        reasoningEffort: "high",
        contextWindow: 272000,
        maxOutputTokens: 32000,
      },
      options,
    );
    assert.equal(s1.profiles.length, 1);
    assert.equal(s1.activeProfileName, "GPT 主力");
    assert.equal(s1.stream, true);
    assert.equal(s1.reasoningEffort, "high");
    assert.deepEqual(s1.reasoningEfforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(s1.contextWindow, 272000);
    assert.equal(s1.maxOutputTokens, 32000);

    const s1CustomEfforts = await saveAiConfig(
      {
        profileId: "default",
        profileName: "GPT 主力",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-5",
        apiFormat: "responses",
        supportsThinking: true,
        reasoningEffort: "ultra",
        reasoningEfforts: ["low", "medium", "ultra"],
      },
      options,
    );
    assert.deepEqual(s1CustomEfforts.reasoningEfforts, ["low", "medium", "ultra"]);
    assert.equal(s1CustomEfforts.reasoningEffort, "ultra");

    fs.writeFileSync(
      file,
      JSON.stringify({
        baseUrl: "https://legacy.example.com/v1",
        apiKey: "sk-legacy-123456",
        model: "gpt-5",
        reasoningEffort: "off",
      }),
      "utf8",
    );
    const legacy = loadAiConfig(options);
    assert.equal(legacy.reasoningEffort, "none");
    assert.equal(legacy.supportsThinking, false);

    await saveAiConfig(
      {
        profileId: "default",
        profileName: "GPT 主力",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-gpt-11112222",
        model: "gpt-5",
        apiFormat: "responses",
        supportsThinking: true,
        reasoningEffort: "high",
        contextWindow: 272000,
        maxOutputTokens: 32000,
      },
      options,
    );

    const s2 = await saveAiConfig(
      {
        profileId: "__new__",
        profileName: "Claude 备用",
        baseUrl: "https://relay.example.com",
        apiKey: "sk-claude-33334444",
        model: "claude-3-7-sonnet",
        apiFormat: "anthropic_messages",
        supportsThinking: true,
        reasoningEffort: "medium",
        contextWindow: 200000,
        maxOutputTokens: 16384,
      },
      options,
    );
    assert.equal(s2.profiles.length, 2);
    assert.equal(s2.activeProfileName, "Claude 备用");
    assert.equal(loadAiConfig(options).apiKey, "sk-claude-33334444");

    const draftNew = resolveTestAiConfig(
      {
        profileId: "__new__",
        baseUrl: "https://other.example.com/v1",
        model: "gpt-4o-mini",
        apiFormat: "responses",
      },
      options,
    );
    assert.equal(draftNew.apiKey, "");

    const switched = await switchAiProfile("default", options);
    assert.equal(switched.activeProfileId, "default");
    assert.equal(switched.apiKeyMasked, "sk-g••••2222");
    assert.equal(loadAiConfig(options).apiKey, "sk-gpt-11112222");

    const env = {
      AI_STREAM: "0",
      AI_REASONING_EFFORT: "xhigh",
      AI_CONTEXT_WINDOW: "512000",
      AI_MAX_OUTPUT_TOKENS: "64000",
    };
    const envSummary = getAiConfigSummary({ ...options, env });
    assert.equal(envSummary.stream, false);
    assert.equal(envSummary.reasoningEffort, "xhigh");
    assert.equal(envSummary.supportsThinking, true);
    assert.equal(envSummary.contextWindow, 512000);
    assert.equal(envSummary.maxOutputTokens, 64000);
    assert.equal(envSummary.envOverrides.stream, true);
    assert.equal(envSummary.envOverrides.reasoningEffort, true);
    assert.equal(envSummary.envOverrides.contextWindow, true);
    assert.equal(envSummary.envOverrides.maxOutputTokens, true);

    const savedNoStream = await saveAiConfig(
      {
        profileId: "default",
        profileName: "GPT 主力",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-5",
        apiFormat: "responses",
        stream: false,
      },
      options,
    );
    assert.equal(savedNoStream.stream, false);
    assert.equal(loadAiConfig({ ...options, env: { AI_STREAM: "1" } }).stream, true);

    const secondId = s2.profiles[1].id;
    const afterDelete = await deleteAiProfile(secondId, options);
    assert.equal(afterDelete.profiles.length, 1);
    await assert.rejects(() => deleteAiProfile("default", options), /至少保留一套/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
