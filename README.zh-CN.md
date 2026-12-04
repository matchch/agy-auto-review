# agy-auto-review

[English](./README.md) | 简体中文

基于大模型上下文理解的 Antigravity 自动权限审核插件。在执行有风险的操作前，由审核模型结合对话上下文判断“是否安全、是否符合你的意图”，在守住安全底线的前提下大幅减少重复的人工确认弹窗。

## 核心能力

- **零依赖原生安装**：纯 Node.js（`>= 22.13`），无需编译构建。
- **智能分层分流**：
  - 工作区内的常规读写和沙箱内命令直接放行，零额外延迟；
  - 跨目录读取非敏感普通文件自动放行；
  - 出沙箱命令（如联网操作）、工作区外的写入/删除、以及敏感凭据路径访问，交由审核模型结合上下文判断；
  - 修改 Antigravity 宿主或插件自身配置文件一律硬拦截。
- **增量对话缓存**：同一会话里的多次审核只发送新增的对话变化，重复上下文自动复用大模型缓存，降低响应耗时与 token 费用。
- **按需只读查看**：遇到本地脚本或被截断的历史记录时，审核模型可按需查阅相关文件或回查更早的对话上下文，查完即扔，不会让后续审核越来越重。
- **安全兜底**：发现高危或越权操作会直接拦截并说明原因；连续多次被拦自动熔断暂停；若审核接口超时或不可用，自动退回 Antigravity 原生审批流程，不阻塞正常使用。

## 性能与成本

基于作者实测，使用 DeepSeek 官方平台（`deepseek-flash`，默认 `high` 推理强度）：

- **审核耗时**：工作区内常规操作与沙箱内命令 **0ms** 直通；进入大模型审核的常规操作通常只需 **1～3 秒**（需要额外读本地脚本或回查历史的复杂场景约 **3～6 秒**）。
- **日常成本**：中度日常使用约 **2 CNY / 天**。

## Antigravity 模式要求

本插件专为 Antigravity 的 **`Auto`** 模式设计，**日常始终建议使用 `Auto` 模式**：

- **`Auto` 模式（强烈推荐）**：工作区内常规操作与沙箱内命令直接放行；出沙箱命令、工作区外写/删与敏感路径由本插件自动审核，兼顾效率与安全。
- **`Turbo` 模式（全放行 / 无沙箱）**：常规终端命令直接放行、不做审核（尊重 Turbo 预期）；仅工作区外写/删与敏感路径仍会触发审核。如需在 Turbo 下彻底关闭所有审核可执行 `cli.mjs mode off`；若希望在无沙箱环境下也审核所有命令，可将 `sandboxPassthrough` 设为 `false`。
- **`Default` / `Accept Edits` 模式**：工作区内操作与沙箱内命令保持透传，交给 Antigravity 维持你原本的手动确认节奏；想要完整的自动审批体验请切换到 **`Auto`** 模式。
- **`Plan` 模式**：只读规划模式，基本不会触发写入或出沙箱执行，插件几乎不介入。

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

装上本插件后，以下 3 类情况仍然会由你手动确认，属于正常预期：

- **Antigravity 自身受保护目录**：修改或删除 `~/.gemini/`（Antigravity 配置及已安装插件目录）等宿主硬保护路径时，Antigravity 会始终强制弹出人工确认，插件无法跳过。
- **被审核模型拦截的高危或未授权操作**：插件拦下后会把风险原因反馈给 Agent，由 Agent 向你说明后请你明确确认，或改用更安全的替代方案。
- **未配置 API Key 或审核接口故障**：插件自动退回 Antigravity 原生审批，原本需要你确认的操作会恢复弹窗，不会静默放行高危操作。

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
