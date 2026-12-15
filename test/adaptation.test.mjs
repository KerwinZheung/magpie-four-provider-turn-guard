import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_AGENTS, DEFAULT_ORIGINS, DEFAULT_PROVIDERS, agentOf, providerEnabled, requestEnabled } from "../scope.mjs";
import { onRequest as countRequest } from "../session-turn-limit.hooks.mjs";
import { historyUsage, onRequest, onProvider, onEvent, onResponse } from "../session-turn-limit.middleware.mjs";

const marker = "__magpie_four_provider_turn_guard";
const options = { turnLimit: 100, modelItemLimit: 100, signalTokens: 1_000_000_000 };
const baseCtx = (extra = {}) => ({ protocol: "responses", path: "/v1/responses", status: 200,
  agent: "codex", model: "路由组-6astra", key: { id: "test-key" }, state: {}, options,
  provider: { id: "omniai", origin: "https://sub.omniai.cc" }, ...extra });
const codexBody = (input = [], window = "turn-0") => ({ model: "group/gpt-6-astra", prompt_cache_key: "thread-a",
  client_metadata: { thread_id: "thread-a", "x-codex-window-id": window }, input });
const history = (count, protocol = "responses") => {
  if (protocol === "responses") return Array.from({ length: count }, (_, i) => [
    { type: "message", role: "user", content: [{ type: "input_text", text: `User instruction ${i + 1}` }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: `Completed work ${i + 1}` }] },
  ]).flat();
  if (protocol === "chat") return Array.from({ length: count }, (_, i) => [
    { role: "user", content: `User instruction ${i + 1}` },
    { role: "assistant", content: `Completed work ${i + 1}` },
  ]).flat();
  return Array.from({ length: count }, (_, i) => [
    { role: "user", content: [{ type: "text", text: `User instruction ${i + 1}` }] },
    { role: "assistant", content: [{ type: "text", text: `Completed work ${i + 1}` }] },
  ]).flat();
};
const completed = () => ({ id: "resp-fixture", object: "response", status: "completed", error: null,
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
  usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } });

test("default allowlists recognize the five provider IDs and exact upstream origins", () => {
  assert.deepEqual(DEFAULT_AGENTS, ["codex", "zcode", "dsh"]);
  assert.deepEqual(DEFAULT_PROVIDERS, [
    "omniai", "magpie-plugin-omniai", "apikeycasa", "apikey", "https-apikey-casa-v1",
    "magpie-apikeycasa", "magpie-plugin-apikeycasa", "apifuli", "magpie-plugin-apifuli",
    "xingchi", "xingchiapi", "magpie-plugin-xingchi", "chatflowsai", "magpie-plugin-chatflowsai",
  ]);
  for (const id of ["omniai", "apikeycasa", "apifuli", "xingchi", "chatflowsai"]) {
    assert.equal(providerEnabled({ options: {}, provider: { id } }), true, id);
  }
  for (const origin of DEFAULT_ORIGINS) assert.equal(providerEnabled({ options: {}, provider: { id: "custom", origin } }), true, origin);
  for (const origin of ["https://ai.chatflowsai.com/v1", "https://evil.ai.chatflowsai.com", "https://ai.chatflowsai.com.attacker.example"])
    assert.equal(providerEnabled({ options: {}, provider: { id: "custom", origin } }), false, origin);
  assert.equal(providerEnabled({ options: {}, provider: { id: "magpie-plugin-chatflowsai-copy", origin: "https://evil.example" } }), false);
  assert.equal(providerEnabled({ options: {}, provider: { id: "not-apikeycasa-but-similar", origin: "https://evil.example" } }), false);
  assert.equal(providerEnabled({ options: {}, provider: { id: "anything", origin: "https://sub.omniai.cc.evil.example" } }), false);
  assert.equal(providerEnabled({ options: {}, model: "路由组-6astra" }), false,
    "route model names never substitute for the actual provider attempt");
  assert.equal(providerEnabled({ options: {}, provider: null, model: "gpt-6.1-sol" }), false);
});

test("codex, zcode, and dsh are independently selectable; other clients stay untouched", () => {
  for (const agent of ["codex", "zcode", "dsh"]) {
    assert.equal(requestEnabled({}, { agent, protocol: "responses", options: {} }), true, agent);
  }
  assert.equal(agentOf({}, { agent: "codex_cli_rs" }), "codex");
  assert.equal(agentOf({}, { agent: "magpie", caller: { agent: "DSH" } }), "dsh");
  assert.equal(agentOf({}, { agent: "CODEX-DESKTOP" }), "codex");
  assert.equal(requestEnabled({}, { agent: "unknown", protocol: "responses", options: {} }), false);
  assert.equal(requestEnabled({}, { agent: "zcode", protocol: "gemini", options: {} }), false);
  assert.equal(requestEnabled({}, { agent: "dsh", protocol: "responses", options: { agents: ["codex"] } }), false);
});

test("native hook counts Codex inference attempts per route, model, and window only", async (t) => {
  const parent = await import("node:fs/promises").then((fs) => fs.realpath(tmpdir()));
  const directory = await mkdtemp(path.join(parent, "magpie-four-provider-counter-"));
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = directory;
  t.after(async () => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
    await rm(directory, { recursive: true, force: true });
  });
  const body = codexBody();
  const ctx = { ...baseCtx({ options: { ...options, stateDirectory: path.join(directory, "state") } }), signal: new AbortController().signal };
  for (let n = 1; n <= 100; n++) assert.equal((await countRequest(body, ctx))[marker].attempts, n);
  const otherGroup = await countRequest(body, { ...ctx, model: "路由组-6.1sol" });
  const otherWindow = await countRequest(codexBody([], "turn-1"), ctx);
  assert.equal(otherGroup[marker].attempts, 1);
  assert.equal(otherWindow[marker].attempts, 1);
  const stateFiles = await readdir(path.join(directory, "state"));
  assert.equal(stateFiles.filter((name) => name.endsWith(".json")).length, 3);
  for (const name of stateFiles.filter((file) => file.endsWith(".json"))) {
    const saved = await readFile(path.join(directory, "state", name), "utf8");
    assert.equal(saved.includes("User instruction"), false, "counter state must not contain prompt text");
  }
  assert.equal(await countRequest(body, { ...ctx, agent: "zcode" }), undefined);
  assert.equal(await countRequest(body, { ...ctx, agent: "dsh" }), undefined);
});

test("Codex native signal is off at 99 and on at 100 without changing billed usage", () => {
  for (const attempts of [99, 100]) {
    const body = codexBody(history(attempts - 1));
    body[marker] = { version: 1, attempts, modelItems: attempts - 1 };
    const ctx = baseCtx();
    const cleaned = onRequest(body, ctx);
    assert.equal(Object.hasOwn(cleaned, marker), false);
    assert.equal(onProvider(cleaned, ctx), undefined, "native Codex should use its own compaction before the hard cap");
    const response = completed();
    const event = { type: "response.completed", response };
    const result = onEvent(event, ctx);
    if (attempts === 99) assert.equal(result, undefined);
    else {
      assert.equal(result.response.usage.total_tokens, 1_000_000_000);
      assert.equal(result.response.usage.input_tokens, 100);
      assert.equal(result.response.usage.output_tokens, 5);
      assert.equal(response.usage.total_tokens, 105, "upstream usage object remains unchanged");
    }
  }
});

test("non-native Responses, Chat, and Anthropic requests checkpoint at 100 and keep the newest 30 turns", () => {
  const cases = [
    { protocol: "responses", body: codexBody(history(100)), agent: "zcode" },
    { protocol: "chat", body: { model: "group/gpt-6-astra", messages: history(100, "chat") }, agent: "dsh" },
    { protocol: "anthropic", body: { model: "group/gpt-6-astra", messages: history(100, "anthropic"), system: "Keep this system instruction." }, agent: "dsh" },
  ];
  for (const row of cases) {
    const ctx = baseCtx({ protocol: row.protocol, agent: row.agent });
    onRequest(row.body, ctx);
    const transformed = onProvider(row.body, ctx);
    assert.ok(transformed, `${row.protocol} should checkpoint at exactly 100`);
    if (row.protocol === "responses") {
      assert.equal(transformed.input[0].content[0].text.startsWith("User instruction 1"), true);
      assert.match(transformed.input[1].content[0].text, /上下文锚点压缩摘要/);
      assert.match(transformed.input[1].content[0].text, /User instruction 1/);
      assert.equal(transformed.input.filter((item) => item.type === "message" && item.role === "assistant").length, 30);
    } else if (row.protocol === "chat") {
      assert.match(transformed.messages[1].content, /turn-guard-checkpoint/);
      assert.match(transformed.messages[1].content, /User instruction 1/);
      assert.equal(transformed.messages.filter((item) => item.role === "assistant").length, 30);
    } else {
      assert.equal(transformed.system, "Keep this system instruction.");
      assert.ok(transformed.messages.some((message) => message.role === "user" &&
        Array.isArray(message.content) && message.content.some((part) =>
          part.type === "text" && part.text.includes("turn-guard-checkpoint"))));
      assert.equal(transformed.messages.filter((item) => item.role === "assistant").length, 30);
    }
    assert.equal(ctx.state.fourProviderGuardCheckpoint, true);
  }
});

test("checkpoint preserves in-band system and developer instructions in Responses and Chat history", () => {
  const responseBody = codexBody(history(100));
  const responseInstruction = { type: "message", role: "developer", content: [{ type: "input_text", text: "Keep this developer rule verbatim." }] };
  responseBody.input.splice(80, 0, responseInstruction);
  const responseCtx = baseCtx({ agent: "zcode" });
  onRequest(responseBody, responseCtx);
  const responseResult = onProvider(responseBody, responseCtx);
  assert.deepEqual(responseResult.input.find((item) => item.role === "developer"), responseInstruction);

  const chatBody = { model: "group/gpt-6-astra", messages: history(100, "chat") };
  const systemInstruction = { role: "system", content: "Keep this system instruction verbatim." };
  chatBody.messages.splice(80, 0, systemInstruction);
  const chatCtx = baseCtx({ protocol: "chat", agent: "dsh" });
  onRequest(chatBody, chatCtx);
  const chatResult = onProvider(chatBody, chatCtx);
  assert.deepEqual(chatResult.messages.find((item) => item.role === "system"), systemInstruction);
});

test("Anthropic checkpoint preserves recent multimodal content blocks exactly", () => {
  const messages = history(100, "anthropic");
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "fixture-image" } };
  messages[140].content.push(image);
  const body = { model: "group/gpt-6-astra", messages, system: [{ type: "text", text: "Retain system block." }] };
  const ctx = baseCtx({ protocol: "anthropic", agent: "dsh" });
  onRequest(body, ctx);
  const result = onProvider(body, ctx);
  assert.ok(result);
  const retained = result.messages.find((message) => message.role === "user" &&
    Array.isArray(message.content) && message.content.includes(image));
  assert.ok(retained, "recent image block must survive the checkpoint transformation");
  assert.deepEqual(result.system, body.system);
});

test("Chat and Anthropic checkpoints include paired tool call results in the folded summary", () => {
  const chat = history(100, "chat");
  chat.splice(2, 0,
    { role: "assistant", content: null, tool_calls: [{ id: "chat-call", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } }] },
    { role: "tool", tool_call_id: "chat-call", name: "read_file", content: "important fixture output" });
  const chatBody = { model: "group/gpt-6-astra", messages: chat };
  const chatCtx = baseCtx({ protocol: "chat", agent: "dsh" });
  onRequest(chatBody, chatCtx);
  const chatResult = onProvider(chatBody, chatCtx);
  const chatDigest = chatResult.messages.find((message) => typeof message.content === "string" &&
    message.content.includes("turn-guard-checkpoint"));
  assert.match(chatDigest.content, /read_file/);
  assert.match(chatDigest.content, /important fixture output/);

  const anthropic = history(100, "anthropic");
  anthropic.splice(2, 0,
    { role: "assistant", content: [{ type: "tool_use", id: "anthropic-call", name: "read_file", input: { path: "a.txt" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "anthropic-call", content: "important anthropic output" }] });
  const anthropicBody = { model: "group/gpt-6-astra", messages: anthropic };
  const anthropicCtx = baseCtx({ protocol: "anthropic", agent: "dsh" });
  onRequest(anthropicBody, anthropicCtx);
  const anthropicResult = onProvider(anthropicBody, anthropicCtx);
  const anthropicDigest = anthropicResult.messages.find((message) => message.role === "user" &&
    Array.isArray(message.content) && message.content.some((part) =>
      part.type === "text" && part.text.includes("turn-guard-checkpoint")));
  assert.match(anthropicDigest.content.map((part) => part.text || "").join(" "), /read_file/);
  assert.match(anthropicDigest.content.map((part) => part.text || "").join(" "), /important anthropic output/);
});

test("opaque Responses references are left untouched instead of folding incomplete history", () => {
  const base = history(100);
  for (const extra of [
    { previous_response_id: "opaque-response" },
    { conversation: "opaque-conversation" },
    { input: base.concat({ type: "item_reference", id: "opaque-item" }) },
    { input: base.concat({ type: "compaction", encrypted_content: "opaque-history" }) },
  ]) {
    const body = { ...codexBody(base), ...extra };
    const ctx = baseCtx({ agent: "zcode" });
    onRequest(body, ctx);
    assert.equal(onProvider(body, ctx), undefined);
  }
});

test("Anthropic delayed folded tool results are summarized without orphan blocks", () => {
  const messages = history(100, "anthropic");
  messages[1].content.push({ type: "tool_use", id: "late-tool", name: "read_file", input: { path: "a.txt" } });
  messages[142].content.push(
    { type: "text", text: "Keep this user correction." },
    { type: "tool_result", tool_use_id: "late-tool", content: "late tool result" });
  const body = { model: "group/gpt-6-astra", messages };
  const ctx = baseCtx({ protocol: "anthropic", agent: "dsh" });
  onRequest(body, ctx);
  const result = onProvider(body, ctx);
  const digest = result.messages.find((message) => message.role === "user" &&
    Array.isArray(message.content) && message.content.some((part) =>
      part.type === "text" && part.text.includes("turn-guard-checkpoint")));
  const digestText = digest.content.map((part) => part.text || "").join(" ");
  assert.match(digestText, /read_file/);
  assert.match(digestText, /late tool result/);
  const allText = result.messages.flatMap((message) => Array.isArray(message.content)
    ? message.content.map((part) => part.text || "") : [String(message.content || "")]).join(" ");
  assert.match(allText, /Keep this user correction/);
  assert.equal(result.messages.some((message) => message.content?.some?.((part) =>
    part.type === "tool_result" && part.tool_use_id === "late-tool")), false);
});

test("repeated checkpoints consolidate the prior summary instead of accumulating markers", () => {
  const firstBody = { model: "group/gpt-6-astra", messages: history(100, "chat") };
  const firstCtx = baseCtx({ protocol: "chat", agent: "dsh" });
  onRequest(firstBody, firstCtx);
  const first = onProvider(firstBody, firstCtx);
  const nextBody = { ...first, messages: first.messages.concat(history(70, "chat")) };
  const nextCtx = baseCtx({ protocol: "chat", agent: "dsh" });
  onRequest(nextBody, nextCtx);
  const next = onProvider(nextBody, nextCtx);
  assert.ok(next);
  assert.equal(next.messages.filter((message) => typeof message.content === "string" &&
    message.content.includes("<turn-guard-checkpoint")).length, 1);
  assert.equal(next.messages.filter((message) => message.role === "assistant").length, 30);
  assert.match(next.messages.find((message) => typeof message.content === "string" &&
    message.content.includes("<turn-guard-checkpoint")).content, /User instruction 1/);
});

test("Responses digest keeps a folded tool call paired with its output summary", () => {
  const input = history(100);
  input.splice(2, 0,
    { type: "function_call", call_id: "call-folded", name: "exec_command", arguments: JSON.stringify({ cmd: "pwd" }) },
    { type: "function_call_output", call_id: "call-folded", output: "Process exited with code 0\nOutput:\n/workspace" });
  const body = codexBody(input);
  const ctx = baseCtx({ agent: "zcode" });
  onRequest(body, ctx);
  const result = onProvider(body, ctx);
  assert.ok(result);
  const digest = result.input.find((item) => item.role === "user" &&
    Array.isArray(item.content) && item.content.some((part) => part.text?.includes("上下文锚点压缩摘要")));
  assert.match(digest.content[0].text, /exec: pwd/);
  assert.match(digest.content[0].text, /workspace/);
});

test("99-turn non-native history and unrelated providers remain unchanged", () => {
  const body = { model: "group/gpt-6-astra", messages: history(99, "chat") };
  const ctx = baseCtx({ protocol: "chat", agent: "zcode" });
  onRequest(body, ctx);
  assert.equal(onProvider(body, ctx), undefined);
  const outside = baseCtx({ protocol: "chat", agent: "zcode", provider: { id: "other", origin: "https://other.example" } });
  onRequest({ model: "x", messages: history(120, "chat") }, outside);
  assert.equal(onProvider({ model: "x", messages: history(120, "chat") }, outside), undefined);
});

test("three-client and three-protocol checkpoint matrix respects every provider and the 99/100/101 boundary", () => {
  for (const agent of ["codex", "zcode", "dsh"]) {
    for (const protocol of ["responses", "chat", "anthropic"]) {
      for (const id of ["omniai", "apikeycasa", "apifuli", "xingchi", "chatflowsai"]) {
        for (const turns of [99, 100, 101]) {
          const body = protocol === "responses" ? codexBody(history(turns))
            : { model: "group/gpt-6-astra", messages: history(turns, protocol) };
          const snapshot = structuredClone(body);
          const ctx = baseCtx({ agent, protocol, provider: { id },
            options: { ...options, nativeCompaction: false, logCompactions: false } });
          onRequest(body, ctx);
          const result = onProvider(body, ctx);
          const label = `${agent}/${protocol}/${id}/${turns}`;
          if (turns < 100) assert.equal(result, undefined, label);
          else {
            assert.ok(result, label);
            const items = protocol === "responses" ? result.input : result.messages;
            assert.equal(items.filter((item) => item.role === "assistant").length, turns - 70, label);
          }
          assert.deepEqual(body, snapshot, `${label}: source history must be immutable`);
        }
      }
    }
  }
});

test("fallback re-evaluates scope and never reuses another provider's folded body", () => {
  const body = { model: "group/gpt-6-astra", messages: history(100, "chat") };
  const snapshot = structuredClone(body);
  const ctx = baseCtx({ protocol: "chat", agent: "zcode",
    options: { ...options, logCompactions: false } });
  onRequest(body, ctx);
  const first = onProvider(body, ctx);
  assert.ok(first);
  assert.equal(ctx.state.fourProviderGuardCheckpoint, true);
  ctx.provider = { id: "unrelated" };
  assert.equal(onProvider(body, ctx), undefined);
  assert.equal(ctx.state.fourProviderGuardCheckpoint, false);
  ctx.provider = { id: "apifuli" };
  const last = onProvider(body, ctx);
  assert.deepEqual(last, first, "a later target provider receives the same fresh transformation");
  assert.deepEqual(body, snapshot);
});

test("new plugin does not accept the reference plugin's private counter marker", () => {
  const body = { ...codexBody(), __magpie_turn_limit: { version: 1, attempts: 100 } };
  const ctx = baseCtx();
  assert.equal(onRequest(body, ctx), undefined);
  assert.equal(onResponse(completed(), ctx), undefined,
    "another plugin's count must not trigger the independent guard");
  assert.deepEqual(body.__magpie_turn_limit, { version: 1, attempts: 100 });
});

test("recent Responses and Chat image blocks and long latest inputs survive checkpoints exactly", () => {
  for (const protocol of ["responses", "chat"]) {
    const items = history(100, protocol);
    const image = protocol === "responses"
      ? { type: "input_image", image_url: "data:image/png;base64,fixture" }
      : { type: "image_url", image_url: { url: "data:image/png;base64,fixture" } };
    const content = [{ type: protocol === "responses" ? "input_text" : "text", text: "latest-input".repeat(1000) }, image];
    const latest = { role: "user", content };
    items.push(latest);
    const body = protocol === "responses" ? codexBody(items)
      : { model: "group/gpt-6-astra", messages: items };
    const ctx = baseCtx({ protocol, agent: "dsh", options: { ...options, logCompactions: false } });
    onRequest(body, ctx);
    const result = onProvider(body, ctx);
    assert.ok(result);
    assert.deepEqual((result.input || result.messages).at(-1), latest);
  }
});

test("Codex compacts an already-over-limit window before upstream retry and does not double-signal", () => {
  const body = codexBody(history(100));
  body[marker] = { version: 1, attempts: 101, modelItems: 100 };
  const ctx = baseCtx();
  const clean = onRequest(body, ctx);
  const compacted = onProvider(clean, ctx);
  assert.ok(compacted, "a legacy/stale 100-turn conversation needs a checkpoint before retry");
  assert.equal(ctx.state.fourProviderGuardCheckpoint, true);
  assert.equal(onResponse(completed(), ctx), undefined, "a checkpointed reply must not also trigger native compaction");
});
