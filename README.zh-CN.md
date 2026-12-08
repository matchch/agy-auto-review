# agy-auto-review

[English](./README.md) | 简体中文

基于大模型上下文理解的 Antigravity 自动权限审核插件。在执行有风险的操作前，由审核模型结合对话上下文判断“是否安全、是否符合你的意图”，在守住安全底线的前提下大幅减少重复的人工确认弹窗。

## 为什么用它替代 Antigravity 原生 Auto 审批？

Antigravity 原生的 `Auto` 模式使用内置模型自动评估出沙箱命令，但范围和策略比较受限；`agy-auto-review` 在覆盖面、准确度和可控性上更进一步：

- **覆盖面更全**：原生 `Auto` 只自动评估出沙箱命令，遇到跨仓库/工作区外写删、网页读取、MCP 工具仍会频繁弹窗；本插件一并结合上下文自动审核。
- **更贴合真实意图**：原生 `Auto` 偏保守，用户明确要求的命令（如 `sudo`、`curl -X POST`）也常被拦回弹窗；本插件结合对话上下文判断，并在需要时按需只读本地脚本或回查更早历史，大幅减少误拦截。
- **可控、可审计**：支持任意 OpenAI 兼容模型与推理强度，支持自定义敏感路径与策略规则，所有裁决原因、耗时与缓存命中率均记录在本地审计日志中。

如果同时开着 Antigravity 原生 `Auto` 模式，出沙箱命令会被**本插件 + 原生审批**各审一遍（更慢，且原生审批不同意时仍会弹窗）。因此建议**关闭原生 `Auto` 审批、保留终端沙箱**，由本插件单层接管：

- **Antigravity CLI（推荐）**：在 `/config` 设置 **`Agent Mode: accept-edits`** + **`Sandbox Mode: On`**（`enableTerminalSandbox: true`）+ **`Tool Permission: proceed-in-sandbox`**。
- **Antigravity 桌面版 / App（推荐）**：使用 **`Default`** 权限预设。
- **其他模式**：`Auto` 仍可用（但出沙箱命令会双审）；`Turbo` 下仅审核工作区外写/删与敏感路径（需全审可设 `sandboxPassthrough: false`，关闭可用 `cli.mjs mode off`）；CLI 的 `Default` / `Plan` 保持原生交互节奏。

## 核心能力

- **零依赖原生安装**：纯 Node.js（`>= 22.13`），无需编译构建。
- **智能分层分流**：
  - 工作区内的常规读写、沙箱内命令与非敏感只读直接放行，零额外延迟；
  - 出沙箱命令、工作区外写入/删除、网页读取、MCP 工具与敏感凭据路径，交由审核模型结合上下文判断；
  - 修改 Antigravity 或插件自身配置文件一律硬拦截。
- **增量对话缓存**：同一会话里的多次审核只发送新增变化，重复上下文复用大模型缓存，降低延迟与费用。
- **按需只读查看**：需要时可只读相关本地脚本或回查被截断的历史记录，查完即扔，不膨胀后续上下文。
- **默认命令超时兜底**：自动为未指定超时的非 daemon 命令注入 `NotificationTimeoutSeconds`（默认 `180s`，可调可关），避免命令挂死且不影响自动放行。
- **安全兜底**：高危或越权操作会拦截并说明原因；连续拦截自动熔断；若审核接口超时或不可用，自动退回 Antigravity 原生审批弹窗。

## 性能与成本

基于作者实测，使用 DeepSeek 官方平台（`deepseek-flash`，默认 `high` 推理强度）：

- **审核耗时**：工作区内常规操作与沙箱内命令 **0ms** 直通；进入大模型审核的常规操作通常只需 **1～3 秒**（需要额外读本地脚本或回查历史时约 **3～6 秒**）。
- **日常成本**：中度日常使用约 **2 CNY / 天**。

## 快速开始

### 1. 下载并安装

```bash
git clone https://github.com/matchch/agy-auto-review.git
agy plugin install ./agy-auto-review
```

*（安装命令会把插件复制到 Antigravity 的插件目录中，装完后本地克隆的目录可根据需要保留或删除。）*

### 2. 配置 API Key

默认对接 DeepSeek 官方平台（`https://api.deepseek.com/v1`，模型 `deepseek-flash`，推理强度 `high`），也支持任意 OpenAI 兼容接口。

任选以下一种方式配置 Key：

**方式一：写入插件本地配置（`0600` 权限，不暴露给全局 shell 环境变量）**

```bash
node ~/.gemini/config/plugins/agy-auto-review/scripts/cli.mjs set apiKey "sk-..."
```

**方式二：通过环境变量提供**

```bash
export DEEPSEEK_API_KEY="sk-..."
```

### 3. 连通性验证

执行一次只读冒烟测试（在内存中构造模拟样本向审核模型发起一次真实调用，不执行任何本地命令）：

```bash
node ~/.gemini/config/plugins/agy-auto-review/scripts/cli.mjs test
```

## 哪些场景仍会触发人工确认？

装上本插件后，以下情况仍然会由你手动确认，属于正常预期：

- **Antigravity 自身受保护目录**：修改或删除 `~/.gemini/`（Antigravity 配置及已安装插件目录）等受保护路径时，Antigravity 会始终强制弹出人工确认，插件无法跳过。
- **被审核模型拦截的高危或未授权操作**：插件拦下后会把风险原因反馈给 Agent，由 Agent 向你说明后请你明确确认，或改用更安全的替代方案。
- **未配置 API Key 或审核接口故障**：插件自动退回 Antigravity 原生审批，原本需要你确认的操作会恢复弹窗，不会静默放行高危操作。
- **其他改写参数的 `PreToolUse` hook**：若同时启用了通过 `overwrite` 修改工具参数的独立 hook，Antigravity 会作废前序 `auto_approve` 并退回弹窗。

## 常用命令

```bash
CLI=~/.gemini/config/plugins/agy-auto-review/scripts/cli.mjs

node "$CLI" status                        # 查看当前配置、Key 状态与缓存统计
node "$CLI" mode auto-review              # 切换模式：auto-review | workspace-only | off
node "$CLI" set reasoning high            # 调整推理强度（如 low / high）
node "$CLI" set model deepseek-flash      # 更换审核模型
node "$CLI" set baseUrl https://...       # 更换 OpenAI 兼容接口地址
node "$CLI" logs 20                       # 查看最近审核裁决与缓存命中率
node "$CLI" clear-sessions                # 清空已缓存的审核会话记录
node "$CLI" reset                         # 重置为默认配置
```

## 常用配置项

完整配置字段可通过 `cli.mjs status` 查看，日常主要关注以下几项：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `mode` | `"auto-review"` | `auto-review`（全面自动审核）/ `workspace-only`（仅放行工作区内操作，跨区和敏感路径拦截）/ `off`（关闭） |
| `baseUrl` / `model` | DeepSeek / `deepseek-flash` | OpenAI 兼容接口地址与审核模型 |
| `reasoning` | `"high"` | 思考深度（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`） |
| `fallbackDecision` | `"allow"` | 审核接口故障时的处理方式：`allow`（退回 Antigravity 原生审批）、`ask`（弹窗确认，尊重已有白名单）、`force_ask`（强制弹窗确认）、`deny`（直接拒绝） |
| `sandboxPassthrough` | `true` | 沙箱内的终端命令直接放行，不进审核模型 |
| `defaultNotificationTimeoutSeconds` | `180` | 为未指定超时的非 daemon `run_command` 自动注入 `NotificationTimeoutSeconds`（设为 `0` 或 `false` 关闭） |
| `reviewExternalReads` | `false` | 是否对工作区外非敏感文件只读也启用模型审核 |
| `extraSensitivePaths` | `[]` | 额外需要强制送审的敏感路径列表（支持 `~`） |

## 开发与测试

```bash
npm test
```

## 致谢与许可

本项目基于 [MIT License](LICENSE) 开源。

- 衍生自 [`zhangyu-ch/agy-auto-zy`](https://github.com/zhangyu-ch/agy-auto-zy)（MIT）。
- 审核策略 Prompt、增量上下文缓存与按需历史回查思路借鉴自 [`openai/codex`](https://github.com/openai/codex)（Guardian 自动审核机制）。
