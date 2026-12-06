import { useEffect, useState } from "react";
import type {
  AiApiFormat,
  AiConfigSummary,
  AiProfileSummary,
  AiReasoningEffort,
  SaveAiConfigInput,
  TestAiConfigInput,
  TestAiConfigResult,
} from "../../shared/types";
import {
  AI_REASONING_EFFORTS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_ENABLED_REASONING_EFFORTS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_STREAM,
  resolveEndpointUrl,
} from "../../shared/validators";

const PROTOCOLS: Array<{ value: AiApiFormat; label: string; path: string }> = [
  { value: "responses", label: "OpenAI Responses", path: "/responses" },
  { value: "chat_completions", label: "OpenAI Chat Completions", path: "/chat/completions" },
  { value: "anthropic_messages", label: "Anthropic Messages", path: "/anthropic/v1/messages" },
];

function cleanIpcError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "").trim() || fallback;
}

export function AiConfigPanel({
  summary,
  onSave,
  onTest,
  onSwitchProfile,
  onDeleteProfile,
  onBack,
}: {
  summary: AiConfigSummary | null;
  onSave: (input: SaveAiConfigInput) => Promise<AiConfigSummary>;
  onTest: (input: TestAiConfigInput) => Promise<TestAiConfigResult>;
  onSwitchProfile: (profileId: string) => Promise<AiConfigSummary>;
  onDeleteProfile: (profileId: string) => Promise<AiConfigSummary>;
  onBack: () => void;
}) {
  const [editingId, setEditingId] = useState(summary?.activeProfileId ?? "default");
  const [profileName, setProfileName] = useState(summary?.activeProfileName ?? "默认配置");
  const [baseUrl, setBaseUrl] = useState(summary?.baseUrl ?? "https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [model, setModel] = useState(summary?.model ?? "gpt-4o-mini");
  const [apiFormat, setApiFormat] = useState<AiApiFormat>(summary?.apiFormat ?? "responses");
  const [stream, setStream] = useState(summary?.stream ?? DEFAULT_STREAM);
  const [supportsThinking, setSupportsThinking] = useState(summary?.supportsThinking ?? false);
  const [reasoningEffort, setReasoningEffort] = useState<AiReasoningEffort>(summary?.reasoningEffort ?? "none");
  const [reasoningEfforts, setReasoningEfforts] = useState<AiReasoningEffort[]>(
    summary?.reasoningEfforts ?? [...DEFAULT_ENABLED_REASONING_EFFORTS],
  );
  const [contextWindow, setContextWindow] = useState(String(summary?.contextWindow ?? DEFAULT_CONTEXT_WINDOW));
  const [maxOutputTokens, setMaxOutputTokens] = useState(String(summary?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS));
  const [hydrated, setHydrated] = useState(Boolean(summary));
  const [busy, setBusy] = useState<"test" | "save" | "switch" | "delete" | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; tone: "info" | "saved" | "warn" } | null>(null);

  const applyProfile = (profile: AiProfileSummary) => {
    setEditingId(profile.id);
    setProfileName(profile.name);
    setBaseUrl(profile.baseUrl);
    setModel(profile.model);
    setApiFormat(profile.apiFormat);
    setStream(profile.stream);
    setSupportsThinking(profile.supportsThinking);
    setReasoningEffort(profile.reasoningEffort);
    setReasoningEfforts(profile.reasoningEfforts);
    setContextWindow(String(profile.contextWindow));
    setMaxOutputTokens(String(profile.maxOutputTokens));
    setApiKey("");
    setClearApiKey(false);
  };

  useEffect(() => {
    if (!summary || hydrated) return;
    const active = summary.profiles.find((item) => item.id === summary.activeProfileId) ?? summary.profiles[0];
    if (active) {
      applyProfile(active);
    } else {
      setEditingId(summary.activeProfileId);
      setProfileName(summary.activeProfileName);
      setBaseUrl(summary.baseUrl);
      setModel(summary.model);
      setApiFormat(summary.apiFormat);
      setStream(summary.stream);
      setSupportsThinking(summary.supportsThinking);
      setReasoningEffort(summary.reasoningEffort);
      setReasoningEfforts(summary.reasoningEfforts);
      setContextWindow(String(summary.contextWindow));
      setMaxOutputTokens(String(summary.maxOutputTokens));
    }
    setHydrated(true);
  }, [summary, hydrated]);

  const activeEditingProfile = editingId === "__new__"
    ? null
    : summary?.profiles.find((item) => item.id === editingId) ?? null;

  const previewUrl = resolveEndpointUrl(baseUrl, apiFormat);
  const hasEnvOverride = Boolean(
    summary?.envOverrides.baseUrl
    || summary?.envOverrides.apiKey
    || summary?.envOverrides.model
    || summary?.envOverrides.apiFormat
    || summary?.envOverrides.stream
    || summary?.envOverrides.reasoningEffort
    || summary?.envOverrides.contextWindow
    || summary?.envOverrides.maxOutputTokens
    || summary?.envOverrides.demoMode,
  );

  const effectiveHasKey = activeEditingProfile
    ? activeEditingProfile.hasApiKey
    : (editingId === "__new__" ? false : Boolean(summary?.hasApiKey));
  const effectiveMaskedKey = activeEditingProfile
    ? activeEditingProfile.apiKeyMasked
    : (summary?.apiKeyMasked ?? "");

  const keyPlaceholder = clearApiKey
    ? "已标记清除，保存后生效"
    : effectiveHasKey
      ? `已保存：${effectiveMaskedKey}（留空保持不变）`
      : "填写 API Key";

  const startNewProfile = () => {
    setEditingId("__new__");
    setProfileName("");
    setBaseUrl("https://api.openai.com/v1");
    setModel("gpt-4o-mini");
    setApiFormat("responses");
    setStream(DEFAULT_STREAM);
    setSupportsThinking(false);
    setReasoningEffort("none");
    setReasoningEfforts([...DEFAULT_ENABLED_REASONING_EFFORTS]);
    setContextWindow(String(DEFAULT_CONTEXT_WINDOW));
    setMaxOutputTokens(String(DEFAULT_MAX_OUTPUT_TOKENS));
    setApiKey("");
    setClearApiKey(false);
    setFeedback({ text: "填写新配置参数后，可先测试连接再保存。", tone: "info" });
  };

  const toggleEffortOption = (tier: AiReasoningEffort) => {
    const exists = reasoningEfforts.includes(tier);
    if (exists) {
      if (reasoningEfforts.length <= 1) return;
      const next = reasoningEfforts.filter((item) => item !== tier);
      setReasoningEfforts(next);
      if (reasoningEffort === tier) setReasoningEffort(next[0]);
    } else {
      const nextSet = new Set([...reasoningEfforts, tier]);
      setReasoningEfforts(AI_REASONING_EFFORTS.filter((item) => nextSet.has(item)));
    }
    setFeedback(null);
  };

  const handleSelectProfile = async (profile: AiProfileSummary) => {
    if (busy !== null) return;
    if (editingId === profile.id && summary?.activeProfileId === profile.id) return;
    setBusy("switch");
    setFeedback({ text: `正在切换到「${profile.name}」…`, tone: "info" });
    try {
      const next = await onSwitchProfile(profile.id);
      const active = next.profiles.find((item) => item.id === next.activeProfileId) ?? profile;
      applyProfile(active);
      setFeedback({ text: `已切换到「${active.name}」。`, tone: "saved" });
    } catch (error) {
      setFeedback({ text: cleanIpcError(error, "切换配置失败。"), tone: "warn" });
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async () => {
    if (busy !== null || editingId === "__new__") return;
    setBusy("delete");
    setFeedback({ text: "正在删除配置…", tone: "info" });
    try {
      const next = await onDeleteProfile(editingId);
      const active = next.profiles.find((item) => item.id === next.activeProfileId) ?? next.profiles[0];
      if (active) applyProfile(active);
      setFeedback({ text: "配置已删除。", tone: "saved" });
    } catch (error) {
      setFeedback({ text: cleanIpcError(error, "删除配置失败。"), tone: "warn" });
    } finally {
      setBusy(null);
    }
  };

  const handleTest = async () => {
    setBusy("test");
    setFeedback({ text: "正在测试连接…", tone: "info" });
    try {
      const result = await onTest({
        profileId: editingId,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        clearApiKey,
        model: model.trim(),
        apiFormat,
        stream,
        supportsThinking,
        reasoningEffort: supportsThinking ? reasoningEffort : "none",
        contextWindow: Number(contextWindow),
        maxOutputTokens: Number(maxOutputTokens),
      });
      setFeedback({
        text: result.message,
        tone: result.ok ? "saved" : "warn",
      });
    } catch (error) {
      setFeedback({ text: cleanIpcError(error, "测试连接失败，请再试一次。"), tone: "warn" });
    } finally {
      setBusy(null);
    }
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy("save");
    setFeedback({ text: "正在保存设置…", tone: "info" });
    try {
      const next = await onSave({
        profileId: editingId,
        profileName: profileName.trim() || undefined,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        clearApiKey,
        model: model.trim(),
        apiFormat,
        stream,
        supportsThinking,
        reasoningEffort: supportsThinking ? reasoningEffort : "none",
        reasoningEfforts,
        contextWindow: Number(contextWindow),
        maxOutputTokens: Number(maxOutputTokens),
      });
      const active = next.profiles.find((item) => item.id === next.activeProfileId) ?? next.profiles[0];
      if (active) applyProfile(active);
      setFeedback({ text: "模型设置已保存并启用。", tone: "saved" });
    } catch (error) {
      setFeedback({ text: cleanIpcError(error, "配置没能保存，请检查输入。"), tone: "warn" });
    } finally {
      setBusy(null);
    }
  };

  const canDelete = editingId !== "__new__" && (summary?.profiles.length ?? 0) > 1;
  const activeEffortValue = reasoningEfforts.includes(reasoningEffort) ? reasoningEffort : reasoningEfforts[0];

  return (
    <section className="panel ai-config-panel" aria-label="模型设置">
      <div className="panel-bar">
        <div>
          <p className="eyebrow">CC Switch · 模型预设</p>
          <h1>模型设置</h1>
        </div>
        <button type="button" className="text-button" onClick={onBack} disabled={busy !== null}>
          返回聊天
        </button>
      </div>

      <div className="ai-profile-bar" role="tablist" aria-label="已保存配置">
        {(summary?.profiles ?? []).map((item) => {
          const active = editingId === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`ai-profile-chip${active ? " active" : ""}`}
              disabled={busy !== null}
              onClick={() => void handleSelectProfile(item)}
            >
              {item.name}
            </button>
          );
        })}
        <button
          type="button"
          className={`ai-profile-chip ai-profile-add${editingId === "__new__" ? " active" : ""}`}
          disabled={busy !== null}
          onClick={startNewProfile}
        >
          + 新建
        </button>
        {canDelete && (
          <button
            type="button"
            className="text-button ai-profile-del"
            disabled={busy !== null}
            onClick={() => void handleDelete()}
          >
            删除
          </button>
        )}
      </div>

      <form onSubmit={(event) => void handleSave(event)}>
        <div className="ai-grid-2">
          <label className="ai-field-group">
            <span className="ai-label">配置名称</span>
            <input
              className="field ai-input"
              type="text"
              value={profileName}
              placeholder="例如 GPT 主力"
              disabled={busy !== null}
              onChange={(event) => {
                setProfileName(event.target.value);
                setFeedback(null);
              }}
            />
          </label>
          <label className="ai-field-group">
            <span className="ai-label">模型名称</span>
            <input
              className="field ai-input"
              type="text"
              value={model}
              placeholder={apiFormat === "anthropic_messages" ? "claude-3-7-sonnet" : "gpt-4o-mini"}
              disabled={busy !== null}
              onChange={(event) => {
                setModel(event.target.value);
                setFeedback(null);
              }}
            />
          </label>
        </div>

        <div className="ai-field-group">
          <span className="ai-label">接口协议</span>
          <div className="ai-protocol-list" role="radiogroup" aria-label="接口协议">
            {PROTOCOLS.map((item) => {
              const active = apiFormat === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`ai-protocol-item${active ? " active" : ""}`}
                  disabled={busy !== null}
                  onClick={() => {
                    setApiFormat(item.value);
                    setFeedback(null);
                  }}
                >
                  <span className="ai-protocol-name">{item.label}</span>
                  <code className="ai-protocol-path">{item.path}</code>
                </button>
              );
            })}
          </div>
        </div>

        <label className="ai-field-group">
          <span className="ai-label">Base URL</span>
          <input
            className="field ai-input"
            type="url"
            value={baseUrl}
            placeholder="https://api.openai.com/v1"
            disabled={busy !== null}
            onChange={(event) => {
              setBaseUrl(event.target.value);
              setFeedback(null);
            }}
          />
          {previewUrl && <span className="ai-endpoint">实际请求：{previewUrl}</span>}
        </label>

        <div className="ai-field-group">
          <div className="ai-label-row">
            <label className="ai-label" htmlFor="ai-key-input">API Key</label>
            {effectiveHasKey && (
              <button
                type="button"
                className="text-button ai-inline-btn"
                disabled={busy !== null}
                onClick={() => {
                  setClearApiKey((prev) => !prev);
                  if (!clearApiKey) setApiKey("");
                  setFeedback(null);
                }}
              >
                {clearApiKey ? "取消清除" : "清除密钥"}
              </button>
            )}
          </div>
          <div className="ai-key-row">
            <input
              id="ai-key-input"
              className="field ai-input"
              type={showKey ? "text" : "password"}
              value={apiKey}
              placeholder={keyPlaceholder}
              disabled={busy !== null}
              autoComplete="off"
              onChange={(event) => {
                setApiKey(event.target.value);
                if (clearApiKey && event.target.value) setClearApiKey(false);
                setFeedback(null);
              }}
            />
            <button
              type="button"
              className="timer-button ai-toggle-btn"
              disabled={busy !== null}
              onClick={() => setShowKey((prev) => !prev)}
            >
              {showKey ? "隐藏" : "显示"}
            </button>
          </div>
        </div>

        <div className="ai-section-box">
          <div className="ai-grid-2">
            <label className="ai-field-group">
              <span className="ai-label">上下文长度</span>
              <input
                className="field ai-input"
                type="number"
                min={4096}
                max={2000000}
                step={1024}
                value={contextWindow}
                disabled={busy !== null}
                onChange={(event) => {
                  setContextWindow(event.target.value);
                  setFeedback(null);
                }}
              />
            </label>
            <label className="ai-field-group">
              <span className="ai-label">最大输出 Token 数</span>
              <input
                className="field ai-input"
                type="number"
                min={256}
                max={200000}
                step={256}
                value={maxOutputTokens}
                disabled={busy !== null}
                onChange={(event) => {
                  setMaxOutputTokens(event.target.value);
                  setFeedback(null);
                }}
              />
            </label>
          </div>
          <p className="ai-warn-note">
            中转站窗口可能小于官方值；窗口写大了不会提前裁剪历史，超出上游窗口会报错，请按实际支持值填写。
          </p>

          <div className="ai-switch-row">
            <span className="ai-label">流式请求（Stream）</span>
            <button
              type="button"
              role="switch"
              aria-checked={stream}
              className={`ai-switch${stream ? " on" : ""}`}
              disabled={busy !== null}
              onClick={() => {
                setStream((prev) => !prev);
                setFeedback(null);
              }}
            >
              <span className="ai-switch-thumb" />
            </button>
          </div>

          <div className="ai-switch-row">
            <span className="ai-label">支持扩展思考</span>
            <button
              type="button"
              role="switch"
              aria-checked={supportsThinking}
              className={`ai-switch${supportsThinking ? " on" : ""}`}
              disabled={busy !== null}
              onClick={() => {
                const next = !supportsThinking;
                setSupportsThinking(next);
                if (next && reasoningEffort === "none") {
                  if (reasoningEfforts.includes("medium")) setReasoningEffort("medium");
                  else setReasoningEffort(reasoningEfforts[0] ?? "none");
                }
                setFeedback(null);
              }}
            >
              <span className="ai-switch-thumb" />
            </button>
          </div>

          {supportsThinking && (
            <div className="ai-field-group">
              <span className="ai-label">思考档位（勾选可用档位）</span>
              <div className="ai-effort-menu" role="group" aria-label="思考档位">
                {AI_REASONING_EFFORTS.map((tier) => {
                  const checked = reasoningEfforts.includes(tier);
                  const isActive = activeEffortValue === tier;
                  return (
                    <button
                      key={tier}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      className={`ai-effort-option${isActive ? " is-active" : ""}`}
                      disabled={busy !== null}
                      onClick={() => toggleEffortOption(tier)}
                    >
                      <span className="ai-effort-check" aria-hidden="true">{checked ? "✓" : ""}</span>
                      <span className="ai-effort-name">{tier}</span>
                      {isActive && <span className="ai-effort-current-tag">当前</span>}
                    </button>
                  );
                })}
              </div>
              <label className="ai-effort-active-row">
                <span className="ai-label">当前档位</span>
                <select
                  className="ai-effort-select"
                  value={activeEffortValue}
                  disabled={busy !== null}
                  onChange={(event) => {
                    setReasoningEffort(event.target.value as AiReasoningEffort);
                    setFeedback(null);
                  }}
                >
                  {reasoningEfforts.map((tier) => (
                    <option key={tier} value={tier}>{tier}</option>
                  ))}
                </select>
              </label>
              <p className="ai-hint">
                Responses: reasoning.effort · Chat: reasoning_effort · Anthropic: thinking.budget_tokens
              </p>
            </div>
          )}
        </div>

        <p className="ai-hint">密钥仅保存在本机用户目录，不会提交到仓库。</p>
        {hasEnvOverride && (
          <p className="status status-warn">检测到环境变量正在覆盖部分配置，优先级高于本地文件。</p>
        )}
        {feedback && <p className={`status status-${feedback.tone}`}>{feedback.text}</p>}

        <div className="ai-actions">
          <button
            type="button"
            className="timer-button ai-test-btn"
            disabled={busy !== null}
            onClick={() => void handleTest()}
          >
            {busy === "test" ? "测试中…" : "测试连接"}
          </button>
          <button type="submit" className="primary ai-save-btn" disabled={busy !== null}>
            {busy === "save" ? "保存中…" : "保存并启用"}
          </button>
        </div>
      </form>
    </section>
  );
}
