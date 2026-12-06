import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import {
  anthropicThinkingBudget,
  buildResponsesPayload,
  createProposal,
  routeChat,
  testAiConnection,
  trimHistoryToContext,
} from "./ai-gateway";
import type { AiConfig } from "./ai-config";
import { demoProposal, fallbackProposal, shouldUseDemoScript } from "./ai-proposals";
import { parseModelPayload, resolveEndpointUrl } from "../../shared/validators";
import type { ProposeStepInput } from "../../shared/types";

function makeConfig(overrides: Partial<AiConfig> & Pick<AiConfig, "baseUrl" | "apiKey" | "model" | "apiFormat">): AiConfig {
  return {
    stream: true,
    supportsThinking: false,
    reasoningEffort: "none",
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    demoMode: false,
    ...overrides,
  };
}

const startInput: ProposeStepInput = {
  requestId: "1",
  taskTitle: "课堂汇报 PPT",
  userMessage: "我要做课堂汇报 PPT，但一直没开始。",
  mode: "start",
};

test("没有密钥时，课堂汇报走第 7 节演示", () => {
  assert.equal(shouldUseDemoScript(startInput, { apiKey: "", demoMode: false }), true);
  assert.equal(shouldUseDemoScript(startInput, { apiKey: "secret", demoMode: false }), false);
  assert.equal(
    shouldUseDemoScript({ ...startInput, taskTitle: "背单词", userMessage: "背单词" }, { apiKey: "", demoMode: true }),
    true,
  );
});

test("演示回放覆盖开始、再小一点和完成后的下一步", () => {
  const first = demoProposal(startInput);
  assert.equal(first.message, "先写一句：这次你最想让同学记住什么？");
  assert.equal(first.nextStep, first.message);

  const smaller = demoProposal({ ...startInput, mode: "shrink", currentStep: first.nextStep, userMessage: "再小一点" });
  assert.equal(smaller.message, "那先告诉我汇报主题，我们一起起个头。");
  assert.equal(smaller.nextStep, "写下汇报主题和一个核心观点。");

  const again = demoProposal(
    { ...startInput, mode: "shrink", currentStep: smaller.nextStep, userMessage: "再小一点" },
    1,
  );
  assert.equal(again.source, "fallback");
  assert.match(again.nextStep, /只做这一句|只用一句话/);

  const next = demoProposal({
    ...startInput,
    mode: "start",
    currentStep: smaller.nextStep,
    userMessage: `我完成了：${smaller.nextStep}`,
  });
  assert.equal(next.nextStep, "列出三个小标题。");
  assert.match(next.message, /你完成了/);
});

test("拒绝、受挫和换方法不走课堂汇报演示", () => {
  assert.equal(shouldUseDemoScript({ ...startInput, intent: "support" }, { apiKey: "", demoMode: true }), false);
  assert.equal(shouldUseDemoScript({ ...startInput, intent: "refuse" }, { apiKey: "", demoMode: false }), false);
  assert.equal(shouldUseDemoScript({ ...startInput, intent: "explain" }, { apiKey: "", demoMode: false }), false);
  assert.equal(
    shouldUseDemoScript({ ...startInput, mode: "shrink", intent: "shrink", userMessage: "再小一点" }, { apiKey: "", demoMode: false }),
    true,
  );
});

test("缺知识的本地建议不会伪装成再缩小", () => {
  const result = fallbackProposal({ ...startInput, taskTitle: "读书", userMessage: "我不会这个概念", intent: "explain" });
  assert.equal(result.source, "fallback");
  assert.match(result.nextStep, /还不懂/);
  assert.doesNotMatch(result.message, /范围再收一点/);
});

test("卡住时的兜底会用上用户刚说的困难", () => {
  const result = fallbackProposal({
    requestId: "2",
    taskTitle: "读书笔记",
    currentStep: "写出三个标题",
    userMessage: "不知道标题怎么起",
    mode: "unstick",
  });
  assert.match(result.nextStep, /不知道标题怎么起/);
  assert.equal(result.source, "fallback");
});

test("能从包裹着说明的文本里取出模型 JSON", () => {
  const parsed = parseModelPayload('好的\n{"message":"先写标题","nextStep":"写下三个小标题","suggestedAction":"continue"}');
  assert.equal(parsed.nextStep, "写下三个小标题");
});

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function withMockServer(
  handler: (req: CapturedRequest, res: http.ServerResponse, count: number) => void,
  run: (baseUrl: string, requests: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const captured: CapturedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
      };
      requests.push(captured);
      handler(captured, res, requests.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server listen failed");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  try {
    await run(baseUrl, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("resolveEndpointUrl 按三种协议正确拼接并在切换时去除旧后缀", () => {
  assert.equal(resolveEndpointUrl("https://api.openai.com/v1/", "responses"), "https://api.openai.com/v1/responses");
  assert.equal(resolveEndpointUrl("https://api.openai.com/v1/chat/completions", "responses"), "https://api.openai.com/v1/responses");
  assert.equal(resolveEndpointUrl("https://api.deepseek.com", "chat_completions"), "https://api.deepseek.com/chat/completions");
  assert.equal(resolveEndpointUrl("https://relay.example.com/v1/responses", "chat_completions"), "https://relay.example.com/v1/chat/completions");
  assert.equal(resolveEndpointUrl("https://relay.example.com", "anthropic_messages"), "https://relay.example.com/anthropic/v1/messages");
  assert.equal(resolveEndpointUrl("https://relay.example.com/anthropic", "anthropic_messages"), "https://relay.example.com/anthropic/v1/messages");
  assert.equal(resolveEndpointUrl("https://api.anthropic.com", "anthropic_messages"), "https://api.anthropic.com/v1/messages");
  assert.equal(resolveEndpointUrl("https://relay.example.com/anthropic/v1/messages", "responses"), "https://relay.example.com/responses");
});

test("OpenAI Responses 协议正常拆解任务并从 reasoning+message 中取文本", async () => {
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        output: [
          { type: "reasoning", summary: [] },
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  message: "先翻到目录页。",
                  nextStep: "打开书看一眼今天要学的章节标题。",
                  suggestedAction: "start",
                }),
              },
            ],
          },
        ],
      }));
    },
    async (baseUrl, requests) => {
      const config = makeConfig({ baseUrl, apiKey: "sk-resp-test", model: "gpt-4.1-mini", apiFormat: "responses" });
      const result = await createProposal(
        { requestId: "r1", taskTitle: "复习线代", userMessage: "复习线代", mode: "start" },
        config,
      );
      assert.equal(result.source, "model");
      assert.equal(result.nextStep, "打开书看一眼今天要学的章节标题。");
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "/v1/responses");
      assert.equal(requests[0].headers.authorization, "Bearer sk-resp-test");
      assert.equal(typeof requests[0].body.instructions, "string");
      const input = requests[0].body.input as Array<{ role: string; content: Array<{ type: string; text: string }> }>;
      assert.equal(input[0].role, "user");
      assert.equal(input[0].content[0].type, "input_text");
      const textCfg = requests[0].body.text as { format?: { type?: string } };
      assert.equal(textCfg.format?.type, "json_object");
    },
  );
});

test("OpenAI Responses 协议遇到 400 参数兼容问题和 store/stream 要求时会自动回退并解析 SSE", async () => {
  await withMockServer(
    (req, res, count) => {
      if (count === 1) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "store must be set to false and stream must be set to true" } }));
        return;
      }
      assert.equal(req.body.store, false);
      assert.equal(req.body.stream, true);
      assert.equal("temperature" in req.body, false);
      assert.equal("text" in req.body, false);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const payload = JSON.stringify({
        message: "先写一个词。",
        nextStep: "在白纸上写下今天任务的关键词。",
        suggestedAction: "start",
      });
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: payload.slice(0, 12) })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: payload.slice(12) })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { output_text: payload } })}\n\n`);
      res.end("data: [DONE]\n\n");
    },
    async (baseUrl, requests) => {
      const config = makeConfig({ baseUrl, apiKey: "sk-resp-sse", model: "codex-mini", apiFormat: "responses", stream: false });
      const result = await createProposal(
        { requestId: "r2", taskTitle: "写提纲", userMessage: "写提纲", mode: "start" },
        config,
      );
      assert.equal(requests.length, 2);
      assert.equal(result.source, "model");
      assert.equal(result.nextStep, "在白纸上写下今天任务的关键词。");
    },
  );
});

test("OpenAI Responses 协议支持自然语言意图路由 routeChat", async () => {
  await withMockServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        output_text: JSON.stringify({
          tool: "startTimer",
          args: { minutes: 5 },
          message: "好，我们先做 5 分钟。",
        }),
      }));
    },
    async (baseUrl) => {
      const config = makeConfig({ baseUrl, apiKey: "sk-route", model: "gpt-4.1-mini", apiFormat: "responses" });
      const routed = await routeChat({ text: "先做 5 分钟", taskTitle: "背单词", currentStep: "看前五个词", focusRunning: false }, config);
      assert.ok(routed);
      assert.equal(routed.tool, "startTimer");
      assert.equal(routed.args.minutes, 5);
    },
  );
});

test("OpenAI Chat Completions 协议保留 /chat/completions 与 400 回退", async () => {
  await withMockServer(
    (req, res, count) => {
      if (count === 1) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "response_format unsupported" }));
        return;
      }
      assert.equal("response_format" in req.body, false);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              message: "先打开文档。",
              nextStep: "新建空白文档并写上标题。",
              suggestedAction: "start",
            }),
          },
        }],
      }));
    },
    async (baseUrl, requests) => {
      const config = makeConfig({ baseUrl, apiKey: "sk-chat", model: "gpt-4o-mini", apiFormat: "chat_completions" });
      const result = await createProposal(
        { requestId: "r3", taskTitle: "写周报", userMessage: "写周报", mode: "start" },
        config,
      );
      assert.equal(requests.length, 2);
      assert.equal(requests[0].url, "/v1/chat/completions");
      assert.equal(result.source, "model");
      assert.equal(result.nextStep, "新建空白文档并写上标题。");
    },
  );
});

test("Anthropic Messages 协议支持 /anthropic/v1/messages、thinking 块过滤与鉴权/路径回退", async () => {
  await withMockServer(
    (req, res, count) => {
      if (count === 1) {
        assert.equal(req.url, "/anthropic/v1/messages");
        assert.equal(req.headers["x-api-key"], "sk-ant");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (count === 2) {
        assert.equal(req.url, "/v1/messages");
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "use bearer" }));
        return;
      }
      assert.equal(req.url, "/v1/messages");
      assert.equal(req.headers.authorization, "Bearer sk-ant");
      assert.equal(req.body.max_tokens, 4096);
      assert.equal(typeof req.body.system, "string");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        content: [
          { type: "thinking", thinking: "internal reasoning" },
          {
            type: "text",
            text: JSON.stringify({
              message: "先列个小标题。",
              nextStep: "写下这一章最关键的一句话。",
              suggestedAction: "start",
            }),
          },
        ],
      }));
    },
    async (baseUrl, requests) => {
      const rootUrl = baseUrl.replace(/\/v1$/, "");
      const config = makeConfig({ baseUrl: rootUrl, apiKey: "sk-ant", model: "claude-3-7-sonnet", apiFormat: "anthropic_messages" });
      const result = await createProposal(
        { requestId: "r4", taskTitle: "读论文", userMessage: "读论文", mode: "start" },
        config,
      );
      assert.equal(requests.length, 3);
      assert.equal(result.source, "model");
      assert.equal(result.nextStep, "写下这一章最关键的一句话。");
    },
  );
});

test("Anthropic Messages 协议支持 SSE 流式文本与 routeChat", async () => {
  await withMockServer(
    (req, res) => {
      assert.equal(req.url, "/anthropic/v1/messages");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const payload = JSON.stringify({
        tool: "parkNote",
        args: { text: "记得交作业" },
        message: "先记在旁边。",
      });
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: payload } })}\n\n`);
      res.end("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
    },
    async (baseUrl) => {
      const rootUrl = baseUrl.replace(/\/v1$/, "");
      const config = makeConfig({ baseUrl: rootUrl, apiKey: "sk-ant-sse", model: "claude-3-7-sonnet", apiFormat: "anthropic_messages" });
      const routed = await routeChat({ text: "先记下：记得交作业", taskTitle: "", currentStep: "", focusRunning: false }, config);
      assert.ok(routed);
      assert.equal(routed.tool, "parkNote");
      assert.equal(routed.args.text, "记得交作业");
    },
  );
});

test("testAiConnection 对三种协议与 401/404 错误返回清晰中文状态", async () => {
  await withMockServer(
    (req, res) => {
      if (req.url === "/v1/responses" && req.headers.authorization === "Bearer bad-key") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/v1/responses") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ output_text: "{\"ok\":true}" }));
        return;
      }
      if (req.url === "/anthropic/v1/messages") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ content: [{ type: "text", text: "{\"ok\":true}" }] }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end("{}");
    },
    async (baseUrl) => {
      const okResp = await testAiConnection(makeConfig({
        baseUrl,
        apiKey: "good-key",
        model: "gpt-4.1-mini",
        apiFormat: "responses",
      }));
      assert.equal(okResp.ok, true);
      assert.equal(okResp.endpoint, `${baseUrl}/responses`);

      const badAuth = await testAiConnection(makeConfig({
        baseUrl,
        apiKey: "bad-key",
        model: "gpt-4.1-mini",
        apiFormat: "responses",
      }));
      assert.equal(badAuth.ok, false);
      assert.match(badAuth.message, /401/);

      const notFound = await testAiConnection(makeConfig({
        baseUrl,
        apiKey: "good-key",
        model: "gpt-4o-mini",
        apiFormat: "chat_completions",
      }));
      assert.equal(notFound.ok, false);
      assert.match(notFound.message, /404/);

      const rootUrl = baseUrl.replace(/\/v1$/, "");
      const okAnt = await testAiConnection(makeConfig({
        baseUrl: rootUrl,
        apiKey: "good-key",
        model: "claude-3-7-sonnet",
        apiFormat: "anthropic_messages",
      }));
      assert.equal(okAnt.ok, true);
      assert.equal(okAnt.endpoint, `${rootUrl}/anthropic/v1/messages`);
    },
  );
});

test("OpenAI Responses 开启思考强度时发送 reasoning.effort 与 max_output_tokens 并省略 temperature，且支持 400 回退", async () => {
  await withMockServer(
    (req, res, count) => {
      if (count === 1) {
        assert.deepEqual(req.body.reasoning, { effort: "ultra" });
        assert.equal(req.body.max_output_tokens, 8192);
        assert.equal("temperature" in req.body, false);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "reasoning is not supported on this model" }));
        return;
      }
      assert.equal("reasoning" in req.body, false);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        output_text: JSON.stringify({
          message: "先画个草图。",
          nextStep: "写出第一段开头的三个词。",
          suggestedAction: "start",
        }),
      }));
    },
    async (baseUrl, requests) => {
      const config = makeConfig({
        baseUrl,
        apiKey: "sk-resp-think",
        model: "gpt-5",
        apiFormat: "responses",
        supportsThinking: true,
        reasoningEffort: "ultra",
        maxOutputTokens: 8192,
      });
      const result = await createProposal(
        { requestId: "t1", taskTitle: "写设计", userMessage: "写设计", mode: "start" },
        config,
      );
      assert.equal(requests.length, 2);
      assert.equal(result.source, "model");
      assert.equal(result.nextStep, "写出第一段开头的三个词。");
    },
  );
});

test("OpenAI Chat Completions 开启思考强度时发送 reasoning_effort，并在 400 时切换 max_completion_tokens", async () => {
  await withMockServer(
    (req, res, count) => {
      if (count === 1) {
        assert.equal(req.body.reasoning_effort, "medium");
        assert.equal(req.body.max_tokens, 6000);
        assert.equal("temperature" in req.body, false);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unsupported parameter: max_tokens. Use max_completion_tokens instead." }));
        return;
      }
      assert.equal(req.body.max_completion_tokens, 6000);
      assert.equal("max_tokens" in req.body, false);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              message: "打开题库。",
              nextStep: "先做第一道选择题。",
              suggestedAction: "start",
            }),
          },
        }],
      }));
    },
    async (baseUrl, requests) => {
      const config = makeConfig({
        baseUrl,
        apiKey: "sk-chat-think",
        model: "o3-mini",
        apiFormat: "chat_completions",
        supportsThinking: true,
        reasoningEffort: "medium",
        maxOutputTokens: 6000,
      });
      const result = await createProposal(
        { requestId: "t2", taskTitle: "刷题", userMessage: "刷题", mode: "start" },
        config,
      );
      assert.equal(requests.length, 2);
      assert.equal(result.source, "model");
      assert.equal(result.nextStep, "先做第一道选择题。");
    },
  );
});

test("Anthropic Messages 开启思考强度时发送 thinking.budget_tokens 且保证 max_tokens > budget_tokens，并支持 400 回退", async () => {
  assert.equal(anthropicThinkingBudget("none", 8192), null);
  assert.deepEqual(anthropicThinkingBudget("medium", 8192), { budgetTokens: 4096, maxTokens: 8192 });
  assert.deepEqual(anthropicThinkingBudget("high", 2048), { budgetTokens: 1024, maxTokens: 2048 });
  assert.deepEqual(anthropicThinkingBudget("max", 64000), { budgetTokens: 24576, maxTokens: 64000 });
  assert.deepEqual(anthropicThinkingBudget("ultra", 64000), { budgetTokens: 32768, maxTokens: 64000 });

  await withMockServer(
    (req, res, count) => {
      if (count === 1) {
        assert.deepEqual(req.body.thinking, { type: "enabled", budget_tokens: 4096 });
        assert.equal(req.body.max_tokens, 8192);
        assert.equal("temperature" in req.body, false);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "thinking unsupported" }));
        return;
      }
      assert.equal("thinking" in req.body, false);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        content: [{
          type: "text",
          text: JSON.stringify({
            message: "先列要点。",
            nextStep: "写下今天实验的第一个步骤。",
            suggestedAction: "start",
          }),
        }],
      }));
    },
    async (baseUrl, requests) => {
      const rootUrl = baseUrl.replace(/\/v1$/, "");
      const config = makeConfig({
        baseUrl: rootUrl,
        apiKey: "sk-ant-think",
        model: "claude-3-7-sonnet",
        apiFormat: "anthropic_messages",
        supportsThinking: true,
        reasoningEffort: "medium",
        maxOutputTokens: 8192,
      });
      const result = await createProposal(
        { requestId: "t3", taskTitle: "写实验", userMessage: "写实验", mode: "start" },
        config,
      );
      assert.equal(requests.length, 2);
      assert.equal(result.source, "model");
      assert.equal(result.nextStep, "写下今天实验的第一个步骤。");
    },
  );
});

test("trimHistoryToContext 与 routeChat 按 contextWindow 裁剪较旧历史并保留近期对话", async () => {
  const trimmed = trimHistoryToContext(
    "system prompt",
    [
      { role: "user", content: "old-message ".repeat(1000) },
      { role: "assistant", content: "recent-reply" },
      { role: "user", content: "latest-question" },
    ],
    "current prompt",
    4096,
    3900,
  );
  assert.equal(trimmed.length, 2);
  assert.equal(trimmed[0].content, "recent-reply");
  assert.equal(trimmed[1].content, "latest-question");

  await withMockServer(
    (req, res) => {
      const input = req.body.input as Array<{ role: string; content: Array<{ text: string }> }>;
      assert.equal(input.length, 2);
      assert.equal(input[0].content[0].text, "刚才我想写汇报");
      assert.match(input[1].content[0].text, /用户说：先做 5 分钟/);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        output_text: JSON.stringify({
          tool: "startTimer",
          args: { minutes: 5 },
          message: "好的，开始 5 分钟。",
        }),
      }));
    },
    async (baseUrl) => {
      const config = makeConfig({
        baseUrl,
        apiKey: "sk-history",
        model: "gpt-4.1-mini",
        apiFormat: "responses",
        contextWindow: 4096,
        maxOutputTokens: 1024,
      });
      const routed = await routeChat({
        text: "先做 5 分钟",
        taskTitle: "写汇报",
        currentStep: "列三个小标题",
        focusRunning: false,
        history: [
          { role: "user", content: "太长被裁掉的旧消息 ".repeat(3000) },
          { role: "user", content: "刚才我想写汇报" },
        ],
      }, config);
      assert.ok(routed);
      assert.equal(routed.tool, "startTimer");
    },
  );
});

test("Chat Completions 默认 stream:true 发送流式请求并解析 SSE", async () => {
  await withMockServer(
    (req, res) => {
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.body.stream, true);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const json = JSON.stringify({
        message: "先建个文件夹。",
        nextStep: "在桌面新建一个「复习」文件夹。",
        suggestedAction: "start",
      });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: json.slice(0, 15) } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: json.slice(15) } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const config = makeConfig({ baseUrl, apiKey: "sk-chat-sse", model: "gpt-4o-mini", apiFormat: "chat_completions" });
      assert.equal(config.stream, true);
      const result = await createProposal(
        { requestId: "s1", taskTitle: "整理资料", userMessage: "整理资料", mode: "start" },
        config,
      );
      assert.equal(result.source, "model");
      assert.equal(result.nextStep, "在桌面新建一个「复习」文件夹。");
    },
  );
});

test("关闭 stream 后遇到 403/400 中文非流错误时三种协议均自动改用 stream:true 重试成功", async () => {
  for (const apiFormat of ["responses", "chat_completions", "anthropic_messages"] as const) {
    await withMockServer(
      (req, res, count) => {
        if (count === 1) {
          assert.equal("stream" in req.body, false);
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "不支持非流式请求，请开启流式" } }));
          return;
        }
        assert.equal(req.body.stream, true);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const payload = JSON.stringify({
          message: "先看第一行。",
          nextStep: "打开材料读完第一段。",
          suggestedAction: "start",
        });
        if (apiFormat === "anthropic_messages") {
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: payload } })}\n\n`);
          res.end("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
        } else if (apiFormat === "responses") {
          res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: payload })}\n\n`);
          res.end("data: [DONE]\n\n");
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\n`);
          res.end("data: [DONE]\n\n");
        }
      },
      async (baseUrl, requests) => {
        const targetBase = apiFormat === "anthropic_messages" ? baseUrl.replace(/\/v1$/, "") : baseUrl;
        const config = makeConfig({
          baseUrl: targetBase,
          apiKey: "sk-stream-retry",
          model: "test-model",
          apiFormat,
          stream: false,
        });
        const result = await createProposal(
          { requestId: `retry-${apiFormat}`, taskTitle: "读文章", userMessage: "读文章", mode: "start" },
          config,
        );
        assert.equal(requests.length, 2);
        assert.equal(result.source, "model");
        assert.equal(result.nextStep, "打开材料读完第一段。");
      },
    );
  }
});

test("buildResponsesPayload 在 json_object 模式下确保 input 含 JSON 字样，且 HTTP 200 SSE response.failed 会自动降级重连", async () => {
  const payload = buildResponsesPayload(
    { model: "gpt-5.4", supportsThinking: false, reasoningEffort: "none", maxOutputTokens: 4096 },
    [
      { role: "system", content: "只返回 JSON" },
      { role: "user", content: "用户说：先做 5 分钟" },
    ],
    {
      includeFormat: true,
      includeTemperature: true,
      includeReasoning: true,
      includeMaxTokens: true,
      storeFalse: false,
      stream: true,
    },
  );
  const items = payload.input as Array<{ content: Array<{ text: string }> }>;
  assert.match(items[0].content[0].text, /json/i);

  await withMockServer(
    (req, res, count) => {
      if (count === 1) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(`event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          response: { error: { message: "text.format json_object unsupported" } },
        })}\n\n`);
        return;
      }
      assert.equal("text" in req.body, false);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const ok = JSON.stringify({
        tool: "startTimer",
        args: { minutes: 5 },
        message: "好，先做 5 分钟。",
      });
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: ok })}\n\n`);
      res.end("data: [DONE]\n\n");
    },
    async (baseUrl, requests) => {
      const config = makeConfig({
        baseUrl,
        apiKey: "sk-inline-sse-err",
        model: "gpt-5.4",
        apiFormat: "responses",
      });
      const routed = await routeChat({ text: "先做 5 分钟", taskTitle: "写作业", currentStep: "", focusRunning: false }, config);
      assert.equal(requests.length, 2);
      assert.ok(routed);
      assert.equal(routed.tool, "startTimer");
      assert.equal(routed.args.minutes, 5);
    },
  );
});
