// Exact matching shared by the native hook and the sandboxed middleware.
// Package names are aliases, never substring matches. No account data is read.
export const DEFAULT_PROVIDERS = [
  "omniai", "magpie-plugin-omniai",
  "apikeycasa", "apikey", "https-apikey-casa-v1", "magpie-apikeycasa", "magpie-plugin-apikeycasa",
  "apifuli", "magpie-plugin-apifuli",
  "xingchi", "xingchiapi", "magpie-plugin-xingchi",
  "chatflowsai", "magpie-plugin-chatflowsai",
];
export const DEFAULT_ORIGINS = [
  "https://sub.omniai.cc", "https://apikey.casa", "https://apifuli.com",
  "https://api.xingchiapi.com", "https://xingchiapi.com",
  "https://ai.chatflowsai.com",
];
export const DEFAULT_AGENTS = ["codex", "zcode", "dsh"];

export function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function metadataObject(value) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return object(value) ? value : undefined;
}

export function agentOf(body, ctx) {
  const reported = typeof ctx.agent === "string" ? ctx.agent.toLowerCase() : "";
  const agent = reported && reported !== "magpie" ? reported : ctx.caller?.agent || reported;
  if (typeof agent === "string" && agent) {
    const normalized = agent.toLowerCase();
    if (["codex_cli_rs", "codex-cli", "codex-desktop"].includes(normalized)) return "codex";
    return normalized;
  }
  // Older Magpie versions do not expose agent. Only native Codex metadata is
  // strong enough to infer a client; never infer it from arbitrary prompt text.
  const client = metadataObject(body?.client_metadata) || {};
  const compat = metadataObject(body?.metadata) || {};
  if (client["x-codex-window-id"] || compat["x-codex-window-id"] ||
    client["x-codex-turn-metadata"] || compat["x-codex-turn-metadata"]) return "codex";
  return "";
}

export function requestEnabled(body, ctx) {
  const options = object(ctx.options) ? ctx.options : {};
  if (options.off || options.enabled === false || options.mode === "paused") return false;
  if (!["responses", "chat", "anthropic"].includes(ctx.protocol)) return false;
  const agents = options.agents === undefined ? DEFAULT_AGENTS : options.agents;
  return Array.isArray(agents) && agents.includes(agentOf(body, ctx));
}

export function nativeClient(body, ctx) {
  return ctx.protocol === "responses" && agentOf(body, ctx) === "codex" &&
    ctx.options?.nativeCompaction !== false;
}

export function providerEnabled(ctx) {
  const options = object(ctx.options) ? ctx.options : {};
  const provider = ctx.provider;
  // Magpie supplies ctx.provider.id for every provider attempt. Plugin-backed
  // transports have no upstream origin, so match their exact local IDs instead.
  if (!object(provider)) return false;
  const ids = options.providers === undefined ? DEFAULT_PROVIDERS : options.providers;
  const origins = options.origins === undefined ? DEFAULT_ORIGINS : options.origins;
  if (Array.isArray(ids) && ids.some((id) => typeof id === "string" && id === provider.id)) return true;
  if (typeof provider.origin !== "string" || !Array.isArray(origins)) return false;
  const origin = provider.origin.toLowerCase().replace(/\/+$/, "");
  return origins.some((entry) => typeof entry === "string" &&
    entry.toLowerCase().replace(/\/+$/, "") === origin);
}
