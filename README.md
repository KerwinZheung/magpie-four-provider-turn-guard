# magpie-four-provider-turn-guard

面向 Magpie 的独立百轮上下文保护插件，自动识别 **OmniAI、APIKey.Casa、APIFULI、星驰（Xingchi）和 ChatFlowsAI** 五家 provider。默认按 Magpie 每次 provider 尝试所提供的 `ctx.provider.id` 精确识别；标准 provider 也可按精确上游 origin 识别，不依赖模型名称片段、不读取账号凭据。

- 每个 Codex 路由组、模型、key、thread 和 context window 独立计数；ChatFlowsAI（`chatflowsai` / `magpie-plugin-chatflowsai` / `https://ai.chatflowsai.com`）按同样规则纳入 100 轮自动压缩。
- 每个会话达到配置的 `turnLimit`（默认 **100**）次模型请求尝试，或历史/回复累计达到 `modelItemLimit`（默认同 `turnLimit`）个模型输出项，Codex 成功回复会发出原生自动压缩信号；失败尝试也计数，不因 provider fallback 重复计数。
- ZCode、DSH 使用参考项目的结构化 checkpoint 策略：达到 `turnLimit` 个历史模型回复组时，把前 `turnLimit - 30` 轮折叠为锚点摘要并保留最近 30 轮。Codex 的健康会话优先使用原生压缩；只有旧会话已跨过上游限制时才在上游前做 checkpoint 救援。
- 支持 Responses、OpenAI Chat Completions、Anthropic Messages。Codex 的持久计数按逻辑路由组请求执行一次；checkpoint 在每次实际 provider 尝试前按精确 provider ID 判断，其他 provider 直通不变。
- 不创建、重命名或修改 Magpie 路由组；不修改五个 provider 插件的登录、key、模型目录或签到代码。

## 上游项目与规则

- `xiangyu5230/magpie-chat-turn-limit`（MIT）：Codex 请求尝试计数、历史恢复、100 请求/输出项双阈值、Codex 原生压缩信号及服务商错误兼容。
- `q80480305/xingchi-turn-guard`（MIT）：checkpoint/handoff 摘要构造、工具输出与调用关联、Responses/Chat/Anthropic 历史折叠、保留近期上下文。

这是独立项目，不是在两个参考仓库内直接修改的版本。它借鉴前者的持久计数与 Codex 触发机制，结合后者的 checkpoint 折叠方法服务 ZCode/DSH；无需安装任一参考插件，也不修改 provider 插件。包名、Git 仓库、内部请求标记和持久状态目录均独立。

## 安装与配置

需要支持异步 request hooks 和 gateway middleware 的 Magpie。源码仓库就绪后，可从 GitHub 安装：

```sh
magpie plugin add github:KerwinZheung/magpie-four-provider-turn-guard
```

本地安装包不依赖 GitHub 仓库是否已发布。将 `magpie-four-provider-turn-guard-1.0.0.tgz` 解压到任意目录后，把其中包含 `package.json` 的 `package` 目录作为完整插件目录添加：

```sh
magpie plugin add "/absolute/path/to/package"
```

Windows 示例（请替换成实际解压路径）：

```powershell
magpie plugin add "D:\Plugins\magpie-four-provider-turn-guard\package"
```

也可在 Magpie「插件」界面添加该目录。开发者可以直接添加本源码目录。目录必须保留 `package.json`、`scope.mjs`、`session-turn-limit.hooks.mjs`、`session-turn-limit.middleware.mjs` 和 `checkpoint.mjs`；不要只添加单个脚本文件。

在已安装插件的 Options 中保存：

```json
{
  "enabled": true,
  "agents": ["codex", "zcode", "dsh"],
  "turnLimit": 100,
  "modelItemLimit": 100,
  "providerLimits": {
    "chatflowsai": { "turnLimit": 100, "modelItemLimit": 100 },
    "magpie-plugin-chatflowsai": { "turnLimit": 100, "modelItemLimit": 100 },
    "https://ai.chatflowsai.com": { "turnLimit": 100, "modelItemLimit": 100 }
  },
  "signalTokens": 1000000000,
  "nativeCompaction": true,
  "historyRecovery": true
}
```

`turnLimit` 就是「多少轮开始压缩」，改成 30 就从第 30 轮起生效，100 只是没配置时的默认值，不会覆盖你设的数字（`maxTurns` 是同一个开关的别名）。`modelItemLimit` 同理，用于历史输出项过多时提前触发 Codex 原生压缩；`0` 表示关闭该项判断。新增 `providerLimits` 可按精确 provider ID 或 origin 单独覆盖两个阈值。内置 ChatFlowsAI 默认将两项都设为 100，因此其他站点已有的阈值（例如 90）不会改变。改完 Options 需要重新加载插件（`magpie plugin off/on <spec>`）才会生效。命令行等价写法：

```bash
magpie plugin options github:KerwinZheung/magpie-four-provider-turn-guard '{"turnLimit":60}'
```

本插件不会自动卸载、停用或改写任何现有插件。不要同时启用多个负责同一会话的百轮保护插件，否则可能发生双重计数或重复压缩；切换时应由用户自行决定停用哪一个。所有 provider 插件继续独立使用，不应移除。

## 自动识别范围

Magpie 每次 provider 尝试都会向 `onProvider` 提供 `ctx.provider`，其中 `id` 和 `model` 可用于识别实际尝试对象。provider 插件 transport 的 `origin` 为空（因为它由插件自行传输），因此插件按 provider ID 精确匹配；标准 provider 可用 ID 或精确 origin 匹配。没有 `ctx.provider` 时一律不启用，不通过模型名推测 provider：

- `omniai` / `magpie-plugin-omniai`
- `apikeycasa`、兼容 ID `apikey` / `https-apikey-casa-v1` / `magpie-apikeycasa` / `magpie-plugin-apikeycasa`
- `apifuli` / `magpie-plugin-apifuli`
- `xingchi` / `xingchiapi` / `magpie-plugin-xingchi`
- `chatflowsai` / `magpie-plugin-chatflowsai`

精确 origin：`https://sub.omniai.cc`、`https://apikey.casa`、`https://apifuli.com`、`https://api.xingchiapi.com`、`https://xingchiapi.com`、`https://ai.chatflowsai.com`。

`agents` 默认允许 `codex`、`zcode`、`dsh`；Codex 也识别 Magpie 暴露的 `codex_cli_rs`。如果运行中的 Magpie 未将 ZCode 或 DSH 识别为这些 agent ID，可在 Options 添加其实际 `ctx.agent` 名称。来源不明确时不基于请求正文猜客户端。

## 计数、压缩与路由组隔离

持久计数文件位于 `$XDG_CONFIG_HOME/magpie/plugins/four-provider-turn-guard/state`；未设置 `XDG_CONFIG_HOME` 时使用用户配置目录下的 `.config/magpie/plugins/four-provider-turn-guard/state`。文件名为 SHA-256；文件只保存计数版本、次数，不保存会话正文、key 或摘要。计数 scope 包含 key ID、agent、协议、当前路由模型、thread ID 和 context window ID，因此不同模型和路由组不会共用计数；provider 内部 fallback 不会给同一请求重复计数。没有稳定 session/window 标识的 Codex Responses 请求不做持久轮数计数。

计数按模型请求尝试保守递增：失败和客户端重试不会扣回；Magpie 内部的 provider fallback 是同一次请求，不另计数。历史恢复取持久计数与已存在的模型回复组数较大值，避免插件首次安装或历史遗漏后重置阈值。

Codex 会在达到 100 次尝试或 100 个模型输出项的成功回复上看到 `usage.total_tokens` 控制信号，随后按客户端自身机制执行压缩；上游计费的 `input_tokens` / `output_tokens` 和 Magpie 记录的真实用量不改写。压缩请求、prewarm/memory 等非 turn 请求不计数。若会话已超过上游硬限制而拿不到成功回复，checkpoint 救援会在上游前折叠旧历史。

ZCode/DSH 的 checkpoint 使用固定步长锚点：100 轮触发时折叠前 70 轮、保留最近 30 轮；重复 checkpoint 会把上一段插件摘要并入新摘要，而不是不断堆叠摘要消息。Responses/Chat 中折叠区里的 system/developer 指令原样前置，工具调用与结果纳入摘要；Anthropic 延迟到切点之后的已匹配工具结果也会随调用一起归档，合并相邻 user 消息时保留原始内容块。Responses 若含 `previous_response_id`、`conversation`、`item_reference` 或加密 `compaction` 等不透明远端历史，则不尝试折叠，避免摘要不完整。压缩不发起额外模型调用、不创建新会话。被折叠区的图像只保留数量提示，近期保留区的图像块不改；历史摘要仍是有损提炼，过长内容会截断，不能视为无损转录。

模型优先级、可用模型和路由组成员仍由 Magpie 当前路由配置决定。本插件不会重排或新增 provider，也不强行将普通请求切换到某一家；如果一个会话的路由组按顺序设置了多个成员，Magpie 负责 fallback，本插件按逻辑路由组和实际尝试 provider 做隔离处理。

## 验证

```sh
node --test test/*.test.mjs
```

单元测试：`npm test`。安装包包含测试使用的全部 MJS/Python 文件。测试覆盖 provider 精确匹配、Codex/ZCode/DSH 范围、99/100 边界、持久计数、路由模型隔离、Codex 原生信号、三种 checkpoint 协议、system/developer 保留、Anthropic 多模态近期内容保留、工具调用摘要和不匹配 provider 直通。

Magpie 引擎集成测试需要通过 `MAGPIE_TEST_BINARY` 指定可执行文件路径，或将 `magpie` 加入 PATH；`MAGPIE_TEST_BUN` 可指定已有 Bun 运行时。不满足条件时测试会明确跳过。Codex 端到端测试另需已安装的 Codex 客户端。当前版本没有完成最终引擎及三客户端真实长期会话验收，不应把单元测试通过理解为真实账号/上游验收。

## 许可证

MIT。计数/原生压缩实现基于 `xiangyu5230/magpie-chat-turn-limit`；checkpoint 算法基于 `q80480305/xingchi-turn-guard`。相关许可见 `LICENSE`。
