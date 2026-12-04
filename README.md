# agy-auto-review

基于大模型上下文感知的 Antigravity 自动权限审核插件，通过 `PreToolUse` / `PreInvocation` 生命周期钩子自动评估工具调用风险与用户授权，减少日常人工确认打断。

## 核心功能

- **零依赖原生插件**：纯 Node.js（`>= 22.13`），无需构建，直接通过 `agy plugin install` 安装。
- **分层权限分流**：
  - 沙箱内命令（未开启 `BypassSandbox`）、工作区内常规读写与内置工具 0ms 直通；
  - 跨目录非敏感文件只读默认直接 `auto_approve`；
  - 宿主与插件配置写入硬拒绝；敏感凭据路径（`.env*`、`.ssh/`、`*.pem`/`*.key`、`.aws/`、`.kube/`、`.git-credentials`、`.git/hooks`、`.codex/`、`.gnupg/` 及自定义 `extraSensitivePaths`）、工作区外写删与出沙箱命令进入大模型审核。
- **增量上下文缓存**：按会话维护干净的审核主干（默认上限 128K tokens），后续审核仅追加会话增量（Transcript Delta）以复用服务端 Prefix Cache，触顶自动压缩重建。
- **受限只读查看工具**：审核模型可按需调用本地只读 `read_file`（支持行号范围）与 `list_dir` 查看待执行脚本或目录（最多 4 轮、每轮最多 6 次），查看结果仅在当次审核生效，不污染主干缓存。
- **明确裁决与安全兜底**：策略拒绝返回 `deny` 并附带风险说明；连续拒绝触发熔断保护；接口超时或异常时默认回落 `allow` 交由 Antigravity 原生审批流程（可配置为 `ask` / `force_ask`）。

## 安装与配置

### 1. 安装插件

```bash
agy plugin install /path/to/agy-auto-review
```

### 2. 配置模型接口与 API Key

默认对接 DeepSeek 官方接口（`https://api.deepseek.com/v1`，模型 `deepseek-flash`，`reasoning: "low"`），也支持任意 OpenAI 兼容接口。

推荐使用环境变量：

```bash
export DEEPSEEK_API_KEY="sk-..."
```

或写入本机 `0600` 权限配置文件 `~/.gemini/antigravity-cli/plugin_data/agy-auto-review/settings.json`：

```bash
node ./scripts/cli.mjs set apiKey "sk-..."
```

### 3. 连通性测试

```bash
node ./scripts/cli.mjs test
```

## CLI 命令

```bash
# 查看当前配置、API Key 状态与审核/缓存统计
node ./scripts/cli.mjs status

# 切换模式（auto-review | workspace-only | off）
node ./scripts/cli.mjs mode auto-review

# 修改配置项
node ./scripts/cli.mjs set reasoning low
node ./scripts/cli.mjs set model deepseek-flash
node ./scripts/cli.mjs set baseUrl https://api.deepseek.com/v1

# 查看最近审核日志与缓存命中率
node ./scripts/cli.mjs logs 20

# 清空会话主干缓存 / 重置默认配置
node ./scripts/cli.mjs clear-sessions
node ./scripts/cli.mjs reset
```

## 配置项说明

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `mode` | `"auto-review"` | `auto-review`（全局自动审核）/ `workspace-only`（跨工作区或敏感路径拦截）/ `off` |
| `baseUrl` | `"https://api.deepseek.com/v1"` | OpenAI 兼容接口地址 |
| `model` | `"deepseek-flash"` | 审核模型 ID |
| `apiKeyEnv` | `"DEEPSEEK_API_KEY"` | 读取 API Key 的环境变量名 |
| `reasoning` | `"low"` | 推理强度：`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` |
| `trunkMaxTokens` | `128000` | 持久主干软上限，超出前自动压缩重建 |
| `modelContextWindow` | `1000000` | 模型实际物理上下文窗口上限 |
| `outputReserveTokens` | `16384` | 为模型输出预留的 token 空间 |
| `attemptTimeoutMs` | `60000` | 单次模型请求超时（毫秒） |
| `timeoutMs` | `150000` | 整次审核含多轮工具与重试的总超时（毫秒，2.5 分钟） |
| `maxRetries` | `2` | 瞬时网络/限流/5xx 错误最大重试次数 |
| `sandboxPassthrough` | `true` | `run_command` 未带 `BypassSandbox=true` 时交由原生沙箱直通 |
| `reviewExternalReads` | `false` | 是否审核工作区外非敏感文件只读 |
| `enableReviewerTools` | `true` | 是否向审核模型开放只读 `read_file` / `list_dir` 工具 |
| `maxToolRounds` | `4` | 单次审核最多允许的工具查看轮次 |
| `maxToolCallsPerRound` | `6` | 单轮最多执行的工具调用数 |
| `readFileMaxChars` | `24000` | `read_file` 单次返回最大字符数 |
| `readFileMaxLines` | `500` | `read_file` 单次返回最大行数 |
| `listDirMaxEntries` | `200` | `list_dir` 单次返回最大条目数 |
| `approveDecision` | `"auto_approve"` | 审核通过的 Hook 返回值（`auto_approve` / `allow`） |
| `fallbackDecision` | `"allow"` | 接口故障/超时时的回退决策（`allow` / `ask` / `force_ask` / `deny`） |
| `extraSensitivePaths` | `[]` | 额外追加的敏感路径列表（支持 `~`） |

## 测试

```bash
npm test
```

## 致谢与许可

本项目基于 [MIT License](LICENSE) 开源，衍生自 [`zhangyu-ch/agy-auto-zy`](https://github.com/zhangyu-ch/agy-auto-zy)（MIT）。
