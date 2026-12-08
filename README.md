# agy-auto-review

English | [简体中文](./README.zh-CN.md)

A context-aware automatic permission review plugin for Antigravity. Before risky actions run, a lightweight review model checks whether the action matches your request and is safe — reducing repetitive manual approval prompts without turning off safety guardrails.

## Why Use This Instead of Antigravity's Built-in Auto Mode?

Antigravity's built-in `Auto` mode only evaluates unsandboxed commands with a fixed, conservative reviewer. `agy-auto-review` replaces it with a broader, more accurate, and configurable review layer:

- **Broader coverage**: Built-in `Auto` still prompts on outside-workspace edits/deletes (e.g., multi-repo work), web URL reads, and MCP tools. `agy-auto-review` handles all of them alongside unsandboxed commands and sensitive paths.
- **Context-aware decisions**: Built-in `Auto` often still prompts on commands you explicitly asked for (such as `sudo` or `curl -X POST`). `agy-auto-review` checks your conversation context — and can inspect referenced local scripts or earlier history on demand — to cut false prompts while blocking genuine risks.
- **Customizable & auditable**: Choose any OpenAI-compatible model and reasoning depth, define custom sensitive paths and policy rules, and inspect full local audit logs (rationale, latency, and cache hit rate).

Because keeping Antigravity's built-in `Auto` mode enabled causes unsandboxed commands to be reviewed **twice** (extra latency, and still prompting whenever the built-in reviewer disagrees), we recommend turning off built-in `Auto` while keeping the terminal sandbox on:

- **Antigravity CLI (Recommended)**: In `/config`, set **`Agent Mode: accept-edits`**, **`Sandbox Mode: On`** (`enableTerminalSandbox: true`), and **`Tool Permission: proceed-in-sandbox`**.
- **Antigravity App / Desktop (Recommended)**: Use the **`Default`** permission preset.
- **Other modes**: `Auto` still works (with double review on unsandboxed commands); `Turbo` only reviews external writes/deletes and sensitive paths (set `sandboxPassthrough: false` to review all commands, or `cli.mjs mode off` to disable); CLI `Default` / `Plan` keep Antigravity's native diff-review and planning flow.

## Features

- **Zero-dependency install**: Pure Node.js (`>= 22.13`), no build step required.
- **Smart layered routing**:
  - Workspace edits, sandboxed commands, and non-sensitive reads pass through immediately with 0 ms LLM overhead.
  - Unsandboxed commands, external writes/deletes, web URL reads, MCP tools, and sensitive paths are reviewed against your conversation context.
  - Modifications to Antigravity or plugin config files are always blocked.
- **Incremental context reuse**: Follow-up reviews within the same conversation send only new changes rather than re-sending the entire history, taking advantage of prompt caching to keep latency and token costs low.
- **On-demand inspection**: When needed, the review model can read referenced local scripts/directories or look back at truncated/omitted history — and discards those temporary reads afterward.
- **Default command timeout**: Automatically injects `NotificationTimeoutSeconds` (`180s` by default, configurable or disableable) on non-daemon commands that omit it, without conflicting with auto-approval.
- **Safe fallback**: Dangerous or unauthorized actions are blocked with a clear reason; repeated blocks trip a circuit breaker; if the review API times out or is unavailable, the plugin steps aside and hands control back to Antigravity's native prompts.

## Performance & Cost

Based on the author's real-world usage with DeepSeek's official API (`deepseek-flash`, default `high` reasoning):

- **Latency**: Routine workspace edits and sandboxed commands pass through with **0 ms** LLM overhead; typical LLM reviews finish in **1–3 s** (or **3–6 s** when inspecting local scripts or earlier history).
- **Cost**: Moderate daily usage costs around **2 CNY/day**.

## Quick Start

### 1. Clone & Install

```bash
git clone https://github.com/matchch/agy-auto-review.git
agy plugin install ./agy-auto-review
```

*(You can remove the cloned folder afterward if you don't need local development — `agy plugin install` copies the plugin into Antigravity's plugin directory.)*

### 2. Configure API Key

Defaults to DeepSeek's official API (`https://api.deepseek.com/v1`, model `deepseek-flash`, `reasoning: "high"`), and works with any OpenAI-compatible provider.

Configure your key using either option:

**Option A — Save to plugin settings (`0600` local file):**

```bash
node ~/.gemini/config/plugins/agy-auto-review/scripts/cli.mjs set apiKey "sk-..."
```

**Option B — Environment variable:**

```bash
export DEEPSEEK_API_KEY="sk-..."
```

### 3. Verify Connectivity

Run a dry-run smoke test (sends one simulated approval sample to your configured model; executes no real commands):

```bash
node ~/.gemini/config/plugins/agy-auto-review/scripts/cli.mjs test
```

## When Will You Still See Manual Prompts?

Even with this plugin enabled, a few situations will intentionally still ask for your confirmation:

- **Antigravity's own protected directories**: Editing or deleting files under `~/.gemini/` (Antigravity configs or installed plugins) is guarded by Antigravity itself and always requires manual confirmation.
- **High-risk or unauthorized actions blocked by the reviewer**: When the reviewer blocks an action, the agent explains the risk so you can either explicitly confirm it in chat or take a safer approach.
- **Review API outage or missing API key**: The plugin automatically falls back to Antigravity's native confirmation flow so your work is never silently left unprotected or stuck.
- **Other `PreToolUse` hooks that rewrite arguments**: If another hook uses `overwrite` to mutate tool arguments, Antigravity invalidates prior `auto_approve` decisions and falls back to a prompt.

## Common Commands

```bash
CLI=~/.gemini/config/plugins/agy-auto-review/scripts/cli.mjs

node "$CLI" status                        # View config, API key status, and cache stats
node "$CLI" mode auto-review              # Switch mode: auto-review | workspace-only | off
node "$CLI" set reasoning high            # Adjust reasoning effort (e.g. low / high)
node "$CLI" set model deepseek-flash      # Change review model
node "$CLI" set baseUrl https://...       # Change OpenAI-compatible API endpoint
node "$CLI" logs 20                       # Inspect recent review decisions and cache hit rate
node "$CLI" clear-sessions                # Clear cached review history
node "$CLI" reset                         # Reset settings to defaults
```

## Key Settings

Run `cli.mjs status` to see all available settings. Most users only need to adjust:

| Key | Default | Purpose |
| --- | --- | --- |
| `mode` | `"auto-review"` | `auto-review` (full), `workspace-only` (only review workspace actions; block external/sensitive), or `off` |
| `baseUrl` / `model` | DeepSeek / `deepseek-flash` | OpenAI-compatible API endpoint and review model |
| `reasoning` | `"high"` | Thinking depth (`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`) |
| `fallbackDecision` | `"allow"` | What to do if the review API fails: `allow` (hand back to Antigravity's native prompts), `ask` (prompt while respecting Always Allow), `force_ask` (always prompt), or `deny` (block) |
| `sandboxPassthrough` | `true` | Let sandboxed terminal commands run without LLM review |
| `defaultNotificationTimeoutSeconds` | `180` | Default `NotificationTimeoutSeconds` injected on non-daemon `run_command` calls that omit it (`0` or `false` to disable) |
| `reviewExternalReads` | `false` | Also ask the review model before non-sensitive reads outside the workspace |
| `extraSensitivePaths` | `[]` | Extra local paths (supports `~`) that must always be reviewed |

## Development

```bash
npm test
```

## License & Credits

Licensed under the [MIT License](LICENSE).

- Derived from [`zhangyu-ch/agy-auto-zy`](https://github.com/zhangyu-ch/agy-auto-zy) (MIT).
- Review policy prompt, incremental context caching, and on-demand history inspection are inspired by [`openai/codex`](https://github.com/openai/codex) (Guardian auto-review).
