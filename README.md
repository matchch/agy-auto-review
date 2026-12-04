# agy-auto-review

English | [简体中文](./README.zh-CN.md)

A context-aware automatic permission review plugin for Antigravity. Before risky actions run, a lightweight review model checks whether the action matches your request and is safe — reducing repetitive manual approval prompts without turning off safety guardrails.

## Features

- **Zero-dependency install**: Pure Node.js (`>= 22.13`), no build step required.
- **Smart layered routing**:
  - Routine edits inside your workspace and sandboxed commands pass through immediately with zero extra latency.
  - Non-sensitive file reads outside the workspace are approved automatically.
  - Unsandboxed commands (e.g., network access), edits/deletions outside the workspace, and reads/writes on sensitive credential paths are sent to the review model to evaluate against your conversation context.
  - Agent attempts to modify Antigravity or plugin configuration files are always blocked.
- **Incremental context reuse**: Follow-up reviews within the same conversation send only new changes rather than re-sending the entire history, taking advantage of model prompt caching to keep latency and token costs low.
- **On-demand inspection**: When needed, the review model can read referenced local scripts/directories or look back at truncated/omitted conversation history — and discards those temporary reads afterward so they do not bloat future checks.
- **Safe fallback**: Dangerous or unauthorized actions are blocked with a clear reason; repeated blocks pause further attempts automatically; if the review API times out or is unavailable, the plugin steps aside and hands control back to Antigravity's native approval prompts.

## Performance & Cost

Based on the author's real-world usage with DeepSeek's official API (`deepseek-flash`, default `high` reasoning):

- **Latency**: Routine workspace edits and sandboxed commands pass through with **0 ms** LLM overhead; typical LLM reviews finish in **1–3 s** (or **3–6 s** when the reviewer inspects local scripts or earlier history).
- **Cost**: Moderate daily usage costs around **2 CNY/day**.

## Antigravity Mode Compatibility

This plugin is designed for Antigravity's **`Auto`** mode (recommended):

- **`Auto` (Recommended)**: Routine workspace edits and sandboxed commands run with zero overhead; unsandboxed commands, external writes/deletes, and sensitive paths are automatically reviewed by this plugin.
- **`Turbo` (Full access / no sandbox)**: Regular terminal commands run without sandbox escalation and pass straight through unreviewed; only external writes/deletes and sensitive paths still trigger review. Run `cli.mjs mode off` if you want zero review in Turbo, or set `sandboxPassthrough: false` if you want all commands reviewed even without a sandbox.
- **`Default` / `Accept Edits`**: Routine in-workspace actions and sandboxed commands pass through to Antigravity's own prompts so your manual review workflow stays intact. Switch to **`Auto`** for full hands-free approval.
- **`Plan`**: Read-only planning mode; the plugin rarely needs to intervene.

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
