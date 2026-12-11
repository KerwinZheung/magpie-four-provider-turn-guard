// Checkpoint algorithm adapted from q80480305/xingchi-turn-guard (MIT).
// Keep the structured extractive digest and fixed-stride cache anchors. Unlike
// the reference, activate AT 100 historical replies, not AFTER the threshold.
import { nativeClient } from "./scope.mjs";

const DEFAULT_OPTIONS = {
  enabled: true,
  mode: "checkpoint", // "checkpoint" | "handoff" | "paused"
  maxTurns: 100,
  keepRecentTurns: 30,
  handoffKeepTurns: 12,
  rotateCacheKey: true,
  maxDigestChars: 18000,
  logCompactions: true,
}

const RESPONSES_MODEL_TYPES = new Set([
  "reasoning",
  "function_call",
  "custom_tool_call",
  "web_search_call",
  "tool_search_call",
  "local_shell_call",
  "image_generation_call",
  "mcp_call",
  "computer_call",
  "code_interpreter_call",
  "file_search_call",
])

const RESPONSES_CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "tool_search_call",
  "local_shell_call",
  "mcp_call",
  "computer_call",
])

const RESPONSES_OUTPUT_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "tool_search_output",
  "local_shell_call_output",
  "mcp_call_output",
  "computer_call_output",
])

function clampInt(val, fallback, min, max) {
  const n = typeof val === "number" ? Math.trunc(val) : parseInt(String(val ?? ""), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function resolveOptions(raw) {
  const src = raw && typeof raw === "object" ? raw : {}
  const mode = src.mode === "handoff" || src.mode === "paused" ? src.mode : "checkpoint"
  const enabled = src.enabled !== false && mode !== "paused"
  const maxTurns = clampInt(src.turnLimit ?? src.maxTurns, DEFAULT_OPTIONS.maxTurns, 20, 100000)
  const defaultKeep = mode === "handoff" ? DEFAULT_OPTIONS.handoffKeepTurns : DEFAULT_OPTIONS.keepRecentTurns
  const rawKeep = mode === "handoff" ? (src.handoffKeepTurns ?? src.keepRecentTurns) : src.keepRecentTurns
  const keepRecentTurns = clampInt(rawKeep, defaultKeep, 4, Math.max(4, maxTurns - 5))
  return {
    enabled,
    mode,
    maxTurns,
    keepRecentTurns,
    rotateCacheKey: src.rotateCacheKey !== false,
    maxDigestChars: clampInt(src.maxDigestChars, DEFAULT_OPTIONS.maxDigestChars, 2000, 60000),
    logCompactions: src.logCompactions !== false,
  }
}

function isResponsesModelItem(it) {
  if (!it || typeof it !== "object") return false
  if (RESPONSES_MODEL_TYPES.has(it.type)) return true
  if ((it.type === "message" || it.type === undefined) && it.role === "assistant") return true
  return false
}

function isResponsesOutputItem(it) {
  return Boolean(it && typeof it === "object" && RESPONSES_OUTPUT_TYPES.has(it.type))
}

function isResponsesCallItem(it) {
  return Boolean(it && typeof it === "object" && RESPONSES_CALL_TYPES.has(it.type))
}

function cleanInlineText(s, maxLen) {
  if (typeof s !== "string" || s.length === 0) return ""
  if (s.startsWith("data:image/") || s.startsWith("data:application/")) return "[binary-data]"
  let out = s
  if (out.indexOf("<environment_context>") >= 0) {
    out = out.replace(/<environment_context>[\s\S]*?<\/environment_context>/g, "")
  }
  if (out.indexOf("<system-reminder>") >= 0) {
    out = out.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
  }
  if (out.indexOf("<codex_apps_client_time_context>") >= 0) {
    out = out.replace(/<codex_apps_client_time_context>[\s\S]*?<\/codex_apps_client_time_context>/g, "")
  }
  out = out.trim()
  if (!out) return ""
  if (maxLen && out.length > maxLen) {
    const head = Math.floor(maxLen * 0.72)
    const tail = Math.max(80, maxLen - head - 24)
    return out.slice(0, head) + " ...[略]... " + out.slice(out.length - tail)
  }
  return out
}

function extractPartsText(content, maxLen) {
  if (typeof content === "string") return cleanInlineText(content, maxLen)
  if (!Array.isArray(content)) return ""
  const chunks = []
  let images = 0
  for (let i = 0; i < content.length; i++) {
    const p = content[i]
    if (!p || typeof p !== "object") continue
    if (p.type === "input_image" || p.type === "image" || p.type === "image_url") {
      images++
      continue
    }
    if (typeof p.text === "string" && !p.thought) {
      const t = cleanInlineText(p.text, maxLen)
      if (t) chunks.push(t)
    }
  }
  if (images > 0) chunks.push(`[附带 ${images} 张图片]`)
  const joined = chunks.join("\n").trim()
  return maxLen ? cleanInlineText(joined, maxLen) : joined
}

function previousCheckpointText(content) {
  const text = extractPartsText(content)
  if (!/<turn-guard-(?:checkpoint|session-handoff)\b/i.test(text)) return undefined
  return text.replace(/<\/?turn-guard-(?:checkpoint|session-handoff)\b[^>]*>/gi, "").trim()
}

function extractPatchPaths(patchText, touchedMap) {
  if (typeof patchText !== "string" || !patchText) return
  const lines = patchText.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith("*** Add File: ")) {
      touchedMap.set(line.slice(14).trim(), "新增")
    } else if (line.startsWith("*** Update File: ")) {
      const f = line.slice(17).trim()
      if (!touchedMap.has(f)) touchedMap.set(f, "修改")
    } else if (line.startsWith("*** Delete File: ")) {
      touchedMap.set(line.slice(17).trim(), "删除")
    } else if (line.startsWith("*** Move to: ")) {
      touchedMap.set(line.slice(13).trim(), "重命名")
    }
  }
}

function safeJsonParse(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 200000) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function summarizeToolOutput(rawOutput) {
  let text = ""
  if (typeof rawOutput === "string") {
    text = rawOutput
  } else if (Array.isArray(rawOutput)) {
    text = extractPartsText(rawOutput, 400)
  } else if (rawOutput && typeof rawOutput === "object" && typeof rawOutput.output === "string") {
    text = rawOutput.output
  }
  if (!text) return ""
  let exitMatch = /Process exited with code (\d+)/.exec(text)
  if (!exitMatch) exitMatch = /"exit_code"\s*:\s*(\d+)/.exec(text)
  const exitTag = exitMatch ? `exit=${exitMatch[1]}` : ""
  const outIdx = text.indexOf("Output:\n")
  const body = outIdx >= 0 ? text.slice(outIdx + 8) : text
  const snippet = cleanInlineText(body.replace(/\s+/g, " "), 160)
  if (exitTag && snippet) return `${exitTag} | ${snippet}`
  return exitTag || snippet
}

function buildResponsesDigest(foldedItems, meta, opts) {
  const userSteers = []
  const subagentReports = []
  const assistantCheckpoints = []
  const commandLogs = []
  const touchedFiles = new Map()
  const outputByCallId = new Map()
  let latestPlan = ""
  let latestGoal = ""

  for (let i = 0; i < foldedItems.length; i++) {
    const it = foldedItems[i]
    if (isResponsesOutputItem(it) && typeof it.call_id === "string") {
      outputByCallId.set(it.call_id, summarizeToolOutput(it.output))
    }
  }

  for (let i = 0; i < foldedItems.length; i++) {
    const it = foldedItems[i]
    if (!it || typeof it !== "object") continue
    const t = it.type

    if ((t === "message" || t === undefined) && it.role === "user") {
      const txt = extractPartsText(it.content, 1200)
      if (txt) userSteers.push(txt)
      continue
    }

    if (t === "agent_message") {
      const txt = extractPartsText(it.content, 900)
      if (txt) {
        const author = typeof it.author === "string" ? it.author : "subagent"
        subagentReports.push(`[${author}] ${txt}`)
      }
      continue
    }

    if ((t === "message" || t === undefined) && it.role === "assistant") {
      const txt = extractPartsText(it.content, 700)
      if (txt) assistantCheckpoints.push(txt)
      continue
    }

    if (t === "reasoning" && Array.isArray(it.summary)) {
      const sChunks = []
      for (let j = 0; j < it.summary.length; j++) {
        const sp = it.summary[j]
        if (sp && typeof sp.text === "string") {
          const cleaned = cleanInlineText(sp.text, 350)
          if (cleaned) sChunks.push(cleaned)
        }
      }
      if (sChunks.length > 0 && assistantCheckpoints.length < 40) {
        assistantCheckpoints.push(`[思考摘要] ${sChunks.join(" ")}`)
      }
      continue
    }

    if (t === "custom_tool_call") {
      const name = typeof it.name === "string" ? it.name : "custom_tool"
      const inputStr = typeof it.input === "string" ? it.input : ""
      if (name === "apply_patch") {
        extractPatchPaths(inputStr, touchedFiles)
      }
      const res = typeof it.call_id === "string" ? (outputByCallId.get(it.call_id) || "") : ""
      commandLogs.push(`${name}${res ? " -> " + res : ""}`)
      continue
    }

    if (t === "function_call") {
      const name = typeof it.name === "string" ? it.name : "tool"
      const argsStr = typeof it.arguments === "string" ? it.arguments : ""
      if (name === "apply_patch") {
        extractPatchPaths(argsStr, touchedFiles)
        const parsed = safeJsonParse(argsStr)
        if (parsed && typeof parsed.input === "string") extractPatchPaths(parsed.input, touchedFiles)
      } else if (name === "update_plan") {
        const parsed = safeJsonParse(argsStr)
        if (parsed && Array.isArray(parsed.plan)) {
          latestPlan = parsed.plan
            .map((p) => `- [${p && p.status ? p.status : "pending"}] ${p && p.step ? p.step : ""}`)
            .join("\n")
        }
      } else if (name === "create_goal" || name === "update_goal") {
        latestGoal = cleanInlineText(argsStr, 500)
      } else if (name === "exec_command") {
        const parsed = safeJsonParse(argsStr)
        const cmd = parsed && typeof parsed.cmd === "string"
          ? cleanInlineText(parsed.cmd.replace(/\s+/g, " "), 180)
          : cleanInlineText(argsStr, 140)
        const res = typeof it.call_id === "string" ? (outputByCallId.get(it.call_id) || "") : ""
        commandLogs.push(`exec: ${cmd}${res ? " => " + res : ""}`)
        continue
      }
      const res = typeof it.call_id === "string" ? (outputByCallId.get(it.call_id) || "") : ""
      commandLogs.push(`${name}(${cleanInlineText(argsStr.replace(/\s+/g, " "), 110)})${res ? " => " + res : ""}`)
    }
  }

  const tag = opts.mode === "handoff" ? "turn-guard-session-handoff" : "turn-guard-checkpoint"
  const title = opts.mode === "handoff"
    ? `会话自动交接单（第 ${meta.epoch} 轮交接 · 已归档前 ${meta.cutTurns} 轮模型交互）`
    : `上下文锚点压缩摘要（第 ${meta.epoch} 段 · 已折叠前 ${meta.cutTurns} 轮模型交互）`

  const sections = []
  sections.push(
    `<${tag} epoch="${meta.epoch}" folded_turns="1..${meta.cutTurns}">\n` +
    `The earlier ${meta.cutTurns} model turns were folded into this structured checkpoint because the upstream turn limit is near. ` +
    `This is a lossy summary; subsequent history present in the request remains below, but workspace files are not copied into this digest.\n` +
    `【${title}】`
  )

  if (latestGoal) {
    sections.push(`## 目标状态 (Goal)\n${latestGoal}`)
  }
  if (latestPlan) {
    sections.push(`## 最新执行计划 (Plan)\n${latestPlan}`)
  }
  if (userSteers.length > 0) {
    sections.push(`## 用户历史指令与中途纠偏摘要（${userSteers.length} 条原始片段）\n` +
      userSteers.map((u, idx) => `${idx + 1}. ${u}`).join("\n"))
  }
  if (touchedFiles.size > 0) {
    const fileLines = []
    touchedFiles.forEach((act, file) => {
      fileLines.push(`- [${act}] ${file}`)
    })
    sections.push(`## 已变更文件清单（共 ${fileLines.length} 个，无需重复修改已完成部分）\n` + fileLines.slice(-80).join("\n"))
  }
  if (subagentReports.length > 0) {
    sections.push(`## 子代理关键结论汇报（最近 ${Math.min(12, subagentReports.length)}/${subagentReports.length} 条）\n` +
      subagentReports.slice(-12).join("\n---\n"))
  }
  if (assistantCheckpoints.length > 0) {
    const picked = assistantCheckpoints.length <= 16
      ? assistantCheckpoints
      : assistantCheckpoints.slice(0, 4).concat(["...[中间进展已合并]..."], assistantCheckpoints.slice(-12))
    sections.push(`## 阶段性进展与判断记录\n` + picked.map((x) => `- ${x}`).join("\n"))
  }
  if (commandLogs.length > 0) {
    const recentCmds = commandLogs.slice(-25)
    sections.push(`## 关键工具与命令执行记录（最近 ${recentCmds.length}/${commandLogs.length} 次）\n` +
      recentCmds.map((x) => `- ${x}`).join("\n"))
  }

  sections.push(
    `## 续跑要求\n` +
    `请基于摘要和后续历史继续任务。摘要可能有损或截断；不要把它当作完整逐字记录，必要时以当前上下文和工作区事实为准。\n` +
    `</${tag}>`
  )

  let full = sections.join("\n\n")
  if (full.length > opts.maxDigestChars) {
    const closeTag = `\n...\n</${tag}>`
    full = full.slice(0, opts.maxDigestChars - closeTag.length) + closeTag
  }
  return full
}

function compactResponsesBody(body, opts, ctx) {
  if (!body || !Array.isArray(body.input) || body.input.length === 0) return undefined
  const input = body.input
  // These forms refer to history held by the upstream, not visible here.
  // Folding the visible suffix cannot replace that history safely. Keep it
  // intact and let the client use native compaction/new-session handling.
  if (body.previous_response_id || body.conversation || input.some((item) =>
    item?.type === "item_reference" || item?.type === "compaction")) return undefined

  // Segment input into initial non-model prefix + contiguous model turns.
  let firstModelIdx = -1
  const turns = []
  let i = 0
  while (i < input.length) {
    if (!isResponsesModelItem(input[i])) {
      i++
      continue
    }
    if (firstModelIdx < 0) firstModelIdx = i
    const modelStart = i
    while (i < input.length && isResponsesModelItem(input[i])) i++
    const modelEnd = i - 1
    let afterToolsEnd = modelEnd
    let j = i
    while (j < input.length && !isResponsesModelItem(input[j])) {
      if (isResponsesOutputItem(input[j])) afterToolsEnd = j
      j++
    }
    turns.push({ modelStart, modelEnd, afterToolsEnd })
    i = j
  }

  const totalTurns = turns.length
  if (totalTurns < opts.maxTurns || firstModelIdx < 0) return undefined

  const stride = Math.max(5, opts.maxTurns - opts.keepRecentTurns)
  const epoch = Math.floor((totalTurns - opts.maxTurns) / stride) + 1
  const cutTurns = Math.max(1, Math.min(totalTurns - 1, epoch * stride))
  const rawCutIdx = turns[cutTurns - 1].afterToolsEnd + 1

  // Ensure no tool output in keptTail references a folded tool call.
  const foldedCallIds = new Set()
  for (let k = firstModelIdx; k < rawCutIdx; k++) {
    const it = input[k]
    if (isResponsesCallItem(it) && typeof it.call_id === "string") {
      foldedCallIds.add(it.call_id)
    }
  }

  const prefix = input.slice(0, firstModelIdx)
  const priorSummaries = []
  const stablePrefix = prefix.filter((item) => {
    const summary = item && item.role === "user" ? previousCheckpointText(item.content) : undefined
    if (summary === undefined) return true
    priorSummaries.push({ ...item, content: [{ type: "input_text", text: summary }] })
    return false
  })
  const foldedItems = priorSummaries.concat(input.slice(firstModelIdx, rawCutIdx))
  const preservedInstructions = foldedItems.filter((item) =>
    item && typeof item === "object" && (item.type === "message" || item.type === undefined) &&
    (item.role === "system" || item.role === "developer"))
  const keptTail = []
  for (let k = rawCutIdx; k < input.length; k++) {
    const it = input[k]
    if (isResponsesOutputItem(it) && typeof it.call_id === "string" && foldedCallIds.has(it.call_id)) {
      foldedItems.push(it)
      continue
    }
    keptTail.push(it)
  }

  const digestItems = foldedItems.filter((item) => !preservedInstructions.includes(item))
  const keptTurns = totalTurns - cutTurns
  const digestText = buildResponsesDigest(digestItems, { epoch, cutTurns, keptTurns, totalTurns }, opts)
  const digestItem = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: digestText }],
  }

  const nextBody = { ...body, input: stablePrefix.concat(preservedInstructions, [digestItem], keptTail) }

  if (opts.rotateCacheKey && typeof nextBody.prompt_cache_key === "string" && nextBody.prompt_cache_key) {
    nextBody.prompt_cache_key = `${nextBody.prompt_cache_key}-ep${epoch}`
  }

  if (opts.logCompactions && typeof console !== "undefined" && typeof console.log === "function") {
    const prov = ctx && ctx.provider && ctx.provider.id ? ctx.provider.id : "upstream"
    const mdl = body.model || (ctx && ctx.model) || ""
    console.log(`[magpie-four-provider-turn-guard] ${ opts.mode }: ${ prov } (${ mdl }) ${ totalTurns } -> ${ keptTurns } turns (epoch ${ epoch }, folded 1..${ cutTurns })`)
  }

  return nextBody
}

function compactChatBody(body, opts, ctx) {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) return undefined
  const msgs = body.messages
  let firstModelIdx = -1
  const turns = []
  let i = 0
  while (i < msgs.length) {
    const m = msgs[i]
    if (!m || m.role !== "assistant") {
      i++
      continue
    }
    if (firstModelIdx < 0) firstModelIdx = i
    const modelStart = i
    while (i < msgs.length && msgs[i] && msgs[i].role === "assistant") i++
    const modelEnd = i - 1
    let afterToolsEnd = modelEnd
    let j = i
    while (j < msgs.length && (!msgs[j] || msgs[j].role !== "assistant")) {
      if (msgs[j] && (msgs[j].role === "tool" || msgs[j].role === "function")) afterToolsEnd = j
      j++
    }
    turns.push({ modelStart, modelEnd, afterToolsEnd })
    i = j
  }

  const totalTurns = turns.length
  if (totalTurns < opts.maxTurns || firstModelIdx < 0) return undefined

  const stride = Math.max(5, opts.maxTurns - opts.keepRecentTurns)
  const epoch = Math.floor((totalTurns - opts.maxTurns) / stride) + 1
  const cutTurns = Math.max(1, Math.min(totalTurns - 1, epoch * stride))
  const rawCutIdx = turns[cutTurns - 1].afterToolsEnd + 1

  const foldedCallIds = new Set()
  for (let k = firstModelIdx; k < rawCutIdx; k++) {
    const m = msgs[k]
    if (m && Array.isArray(m.tool_calls)) {
      for (let c = 0; c < m.tool_calls.length; c++) {
        if (m.tool_calls[c] && typeof m.tool_calls[c].id === "string") foldedCallIds.add(m.tool_calls[c].id)
      }
    }
  }

  const prefix = msgs.slice(0, firstModelIdx)
  const priorSummaries = []
  const stablePrefix = prefix.filter((message) => {
    const summary = message && message.role === "user" ? previousCheckpointText(message.content) : undefined
    if (summary === undefined) return true
    priorSummaries.push({ ...message, content: summary })
    return false
  })
  const foldedMsgs = priorSummaries.concat(msgs.slice(firstModelIdx, rawCutIdx))
  const preservedInstructions = foldedMsgs.filter((message) =>
    message && (message.role === "system" || message.role === "developer"))
  const keptTail = []
  for (let k = rawCutIdx; k < msgs.length; k++) {
    const m = msgs[k]
    if (m && m.role === "tool" && typeof m.tool_call_id === "string" && foldedCallIds.has(m.tool_call_id)) {
      foldedMsgs.push(m)
      continue
    }
    keptTail.push(m)
  }

  const digestMsgs = foldedMsgs.filter((message) => !preservedInstructions.includes(message))
  const userSteers = []
  const assistantNotes = []
  const toolLogs = []
  for (let k = 0; k < digestMsgs.length; k++) {
    const m = digestMsgs[k]
    if (!m) continue
    if (m.role === "user") {
      const t = extractPartsText(m.content, 1000)
      if (t) userSteers.push(t)
    } else if (m.role === "assistant") {
      const t = extractPartsText(m.content, 600)
      if (t) assistantNotes.push(t)
      if (Array.isArray(m.tool_calls)) {
        for (let c = 0; c < m.tool_calls.length; c++) {
          const tc = m.tool_calls[c]
          if (tc && tc.function) {
            toolLogs.push(`${tc.function.name || "tool"}(${cleanInlineText(String(tc.function.arguments || ""), 120)})`)
          }
        }
      }
    } else if (m.role === "tool" || m.role === "function") {
      const output = extractPartsText(m.content, 500)
      if (output) toolLogs.push(`${m.name || m.tool_call_id || m.role} -> ${output}`)
    }
  }

  const keptTurns = totalTurns - cutTurns
  const lines = [
    `<turn-guard-checkpoint epoch="${epoch}" folded_turns="1..${cutTurns}">`,
    `已自动折叠前 ${cutTurns} 轮模型对话摘要（后续近期消息已原样保留），请直接继续当前任务：`,
  ]
  if (userSteers.length) lines.push(`## 用户历史指令\n` + userSteers.map((u, idx) => `${idx + 1}. ${u}`).join("\n"))
  if (assistantNotes.length) lines.push(`## 阶段性结论\n` + assistantNotes.slice(-14).map((a) => `- ${a}`).join("\n"))
  if (toolLogs.length) lines.push(`## 关键工具调用\n` + toolLogs.slice(-20).map((t) => `- ${t}`).join("\n"))
  lines.push(`</turn-guard-checkpoint>`)

  let digest = lines.join("\n\n")
  if (digest.length > opts.maxDigestChars) {
    digest = digest.slice(0, opts.maxDigestChars - 32) + "\n...\n</turn-guard-checkpoint>"
  }

  const nextBody = { ...body, messages: stablePrefix.concat(preservedInstructions, [{ role: "user", content: digest }], keptTail) }
  if (opts.logCompactions && typeof console !== "undefined" && typeof console.log === "function") {
    const prov = ctx && ctx.provider && ctx.provider.id ? ctx.provider.id : "upstream"
    console.log(`[magpie-four-provider-turn-guard] chat ${ opts.mode }: ${ prov } ${ totalTurns } -> ${ keptTurns } turns (epoch ${ epoch })`)
  }
  return nextBody
}

function hasAnthropicToolResult(msg) {
  if (!msg || msg.role !== "user" || !Array.isArray(msg.content)) return false
  for (let i = 0; i < msg.content.length; i++) {
    if (msg.content[i] && msg.content[i].type === "tool_result") return true
  }
  return false
}

function compactAnthropicBody(body, opts, ctx) {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) return undefined
  const msgs = body.messages
  // Anthropic system instructions belong in the top-level `system` field.
  // Unknown in-band instruction roles are left untouched rather than moved.
  if (msgs.some((message) => message && (message.role === "system" || message.role === "developer"))) return undefined
  let firstModelIdx = -1
  const turns = []
  let i = 0
  while (i < msgs.length) {
    if (!msgs[i] || msgs[i].role !== "assistant") {
      i++
      continue
    }
    if (firstModelIdx < 0) firstModelIdx = i
    const modelStart = i
    while (i < msgs.length && msgs[i] && msgs[i].role === "assistant") i++
    const modelEnd = i - 1
    let afterToolsEnd = modelEnd
    let j = i
    while (j < msgs.length && (!msgs[j] || msgs[j].role !== "assistant")) {
      if (hasAnthropicToolResult(msgs[j])) afterToolsEnd = j
      j++
    }
    turns.push({ modelStart, modelEnd, afterToolsEnd })
    i = j
  }

  const totalTurns = turns.length
  if (totalTurns < opts.maxTurns || firstModelIdx < 0) return undefined

  const stride = Math.max(5, opts.maxTurns - opts.keepRecentTurns)
  const epoch = Math.floor((totalTurns - opts.maxTurns) / stride) + 1
  const cutTurns = Math.max(1, Math.min(totalTurns - 1, epoch * stride))
  const rawCutIdx = turns[cutTurns - 1].afterToolsEnd + 1

  const prefix = msgs.slice(0, firstModelIdx)
  const priorSummaries = []
  const stablePrefix = prefix.filter((message) => {
    const summary = message && message.role === "user" ? previousCheckpointText(message.content) : undefined
    if (summary === undefined) return true
    priorSummaries.push({ ...message, content: [{ type: "text", text: summary }] })
    return false
  })
  const foldedMsgs = priorSummaries.concat(msgs.slice(firstModelIdx, rawCutIdx))
  const foldedCallIds = new Set()
  for (const message of foldedMsgs) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === "tool_use" && typeof block.id === "string") foldedCallIds.add(block.id)
    }
  }
  const keptTail = []
  for (const message of msgs.slice(rawCutIdx)) {
    if (message?.role !== "user" || !Array.isArray(message.content)) {
      keptTail.push(message)
      continue
    }
    // A delayed tool result must not outlive the call folded into the digest.
    // Move only that block; keep every adjacent user text/image block intact.
    const archived = message.content.filter((block) =>
      block?.type === "tool_result" && foldedCallIds.has(block.tool_use_id))
    if (!archived.length) {
      keptTail.push(message)
      continue
    }
    foldedMsgs.push({ role: "user", content: archived })
    const retained = message.content.filter((block) => !archived.includes(block))
    if (retained.length) keptTail.push({ ...message, content: retained })
  }
  const userSteers = []
  const assistantNotes = []
  const toolNotes = []
  const toolNames = new Map()
  for (let k = 0; k < foldedMsgs.length; k++) {
    const message = foldedMsgs[k]
    if (!message || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (message.role === "assistant" && block?.type === "tool_use" && typeof block.id === "string") {
        const name = typeof block.name === "string" ? block.name : "tool"
        toolNames.set(block.id, name)
        toolNotes.push(`${name}(${cleanInlineText(JSON.stringify(block.input ?? {}), 160)})`)
      } else if (message.role === "user" && block?.type === "tool_result") {
        const label = toolNames.get(block.tool_use_id) || block.tool_use_id || "tool"
        const output = extractPartsText(block.content, 500)
        if (output) toolNotes.push(`${label} -> ${output}`)
      }
    }
  }
  for (let k = 0; k < foldedMsgs.length; k++) {
    const m = foldedMsgs[k]
    if (!m) continue
    if (m.role === "user") {
      // Text beside a tool_result may be a user correction, not tool output.
      const t = extractPartsText(m.content, 900)
      if (t) userSteers.push(t)
    } else if (m.role === "assistant") {
      const t = extractPartsText(m.content, 600)
      if (t) assistantNotes.push(t)
    }
  }

  const keptTurns = totalTurns - cutTurns
  const lines = [
    `<turn-guard-checkpoint epoch="${epoch}" folded_turns="1..${cutTurns}">`,
    `已自动折叠前 ${cutTurns} 轮模型对话摘要（后续近期消息已原样保留），请直接继续当前任务：`,
  ]
  if (userSteers.length) lines.push(`## 用户历史指令\n` + userSteers.map((u, idx) => `${idx + 1}. ${u}`).join("\n"))
  if (assistantNotes.length) lines.push(`## 阶段性结论\n` + assistantNotes.slice(-14).map((a) => `- ${a}`).join("\n"))
  if (toolNotes.length) lines.push(`## 工具调用与结果\n` + toolNotes.slice(-30).map((entry) => `- ${entry}`).join("\n"))
  lines.push(`</turn-guard-checkpoint>`)
  let digest = lines.join("\n\n")
  if (digest.length > opts.maxDigestChars) {
    const closeTag = "\n...\n</turn-guard-checkpoint>"
    digest = digest.slice(0, opts.maxDigestChars - closeTag.length) + closeTag
  }

  // Maintain strict user/assistant alternation required by Anthropic Messages API.
  const merged = stablePrefix.map((m) => ({ ...m }))
  const contentBlocks = (content) => typeof content === "string"
    ? [{ type: "text", text: content }]
    : Array.isArray(content) ? content.slice() : null
  const appendUserContent = (content) => {
    const last = merged.length > 0 ? merged[merged.length - 1] : null
    const incoming = contentBlocks(content)
    if (!incoming) return false
    if (last && last.role === "user") {
      const existing = contentBlocks(last.content)
      if (!existing) return false
      const separator = existing.length && incoming.length
        ? [{ type: "text", text: "\n\n" }] : []
      last.content = existing.concat(separator, incoming)
    } else {
      merged.push({ role: "user", content: typeof content === "string" ? content : incoming })
    }
    return true
  }
  appendUserContent([{ type: "text", text: digest }])
  for (let k = 0; k < keptTail.length; k++) {
    const item = keptTail[k]
    const last = merged.length > 0 ? merged[merged.length - 1] : null
    if (item && item.role === "user" && last && last.role === "user" && !hasAnthropicToolResult(item) &&
      appendUserContent(item.content)) {
      continue
    }
    merged.push(item)
  }

  if (opts.logCompactions && typeof console !== "undefined" && typeof console.log === "function") {
    const prov = ctx && ctx.provider && ctx.provider.id ? ctx.provider.id : "upstream"
    console.log(`[magpie-four-provider-turn-guard] anthropic ${ opts.mode }: ${ prov } ${ totalTurns } -> ${ keptTurns } turns (epoch ${ epoch })`)
  }
  return { ...body, messages: merged }
}

export function compactBody(body, ctx, staleNative = false) {
  if (!body || typeof body !== "object") return undefined
  const opts = resolveOptions(ctx ? ctx.options : undefined)
  if (!opts.enabled) return undefined
  // Healthy Codex windows retain the upstream-native history until its own
  // compaction. Once history itself reaches the cap, rescue a stuck window.
  // Non-native clients use the exact same deterministic checkpoint strategy.
  const protocol = ctx && ctx.protocol ? ctx.protocol : ""
  if (protocol === "responses") {
    if (nativeClient(body, ctx) && !staleNative) {
      const count = responseTurns(body.input)
      if (count < opts.maxTurns) return undefined
    }
    return compactResponsesBody(body, opts, ctx)
  }
  if (protocol === "anthropic") return compactAnthropicBody(body, opts, ctx)
  if (protocol === "chat") return compactChatBody(body, opts, ctx)
  return undefined
}

function responseTurns(input) {
  if (!Array.isArray(input)) return 0
  let count = 0
  let inModel = false
  for (const item of input) {
    const model = isResponsesModelItem(item)
    if (model && !inModel) count++
    if (model || item?.role || isResponsesOutputItem(item)) inModel = model
  }
  return count
}
