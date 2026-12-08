---
name: agy-auto-review
description: >-
  Guide for the agy-auto-review automatic permission review plugin. Activate when
  the user asks about automatic approval behavior, why a confirmation prompt
  still appeared, how to initialize or configure agy-auto-review, inspect review
  logs/cache stats, or adjust reviewer settings.
---

# agy-auto-review

Context-aware automatic permission review plugin for Antigravity.

- **Repository**: https://github.com/matchch/agy-auto-review
- **CLI entrypoint**: `~/.gemini/config/plugins/agy-auto-review/scripts/cli.mjs`
- **Settings file**: `~/.gemini/antigravity-cli/plugin_data/agy-auto-review/settings.json`
- **Audit logs**: `~/.gemini/antigravity-cli/plugin_data/agy-auto-review/logs/permission-review.jsonl`
- **Performance & cost**: Routine/sandboxed calls pass through with 0 ms LLM overhead; typical LLM reviews take ~1–3 s (3–6 s with multi-round inspection); ~2 CNY/day for moderate daily usage on DeepSeek (`deepseek-flash`).

## Antigravity Mode Compatibility

- **Antigravity CLI (Recommended)**: `Agent Mode: accept-edits` + `Sandbox Mode: On` (`enableTerminalSandbox: true`) + `Tool Permission: proceed-in-sandbox`. Full OS sandbox with zero-overhead workspace edits & sandboxed commands; unsandboxed commands, external writes/deletes, URL reads, MCP tools, and sensitive paths are auto-reviewed solely by this plugin (no host double-review).
- **Antigravity App / Desktop (Recommended)**: **`Default`** permission preset (sandbox enabled, workspace & sandboxed actions allowed, outside-sandbox/external/web/MCP actions handled by this plugin).
- **`Auto` mode (CLI & App)**: Works, but Antigravity's built-in sandbox-escape reviewer still runs after this plugin for `BypassSandbox` commands (adding ~5–8 s latency and still prompting if the built-in reviewer rejects the command). Recommend switching to the setups above if the user hits unexpected `Reason: ...` prompts or slow double reviews.
- **`Turbo`**: Regular commands pass through unreviewed; only external writes/deletes and sensitive paths trigger review. Use `cli.mjs mode off` to disable all review, or set `sandboxPassthrough: false` to review all commands without a sandbox.
- **`Default` (CLI) / `Plan`**: Routine in-workspace actions pass through to Antigravity's native diff/planning behavior.

## What It Covers

- **Zero-overhead passthrough**: Regular in-workspace reads/edits, sandboxed terminal commands, and built-in harness tools.
- **Fast auto-approval**: Global Skills/plugin reads, `search_web`, and non-sensitive file reads outside the workspace (when `reviewExternalReads` is `false`).
- **LLM auto-review**: Unsandboxed commands (e.g., network access), writes/deletes outside the workspace (including multi-repo edits), `read_url_content`, MCP tools, and reads/writes on sensitive credential paths (`.env*`, `.ssh/`, private keys, cloud/CLI auth dirs, and user-defined `extraSensitivePaths`).
- **Hard block**: Direct edits to Antigravity host settings or this plugin's own `settings.json`.

## When Manual Prompts Still Appear (Cannot Be Auto-Approved)

- **Antigravity host-protected paths**: Actions modifying or deleting files under `~/.gemini/` (host configs or installed plugins) are enforced by Antigravity itself and always prompt the user, even if this plugin approves them.
- **Blocked risky/unauthorized actions**: When the reviewer rejects an action, the agent receives the risk reason and must ask the user for explicit confirmation or use a safer alternative.
- **Plugin self-protection**: Agents are hard-blocked from editing plugin or host config files; users must run `cli.mjs` in their terminal to change settings.
- **API outage / missing key**: The plugin steps aside and hands approval back to Antigravity's native prompts (under the default `fallbackDecision: "allow"`).
- **Other `PreToolUse` `overwrite` hooks**: If another hook rewrites tool arguments via `overwrite`, Antigravity invalidates prior `auto_approve` decisions and prompts — check `~/.gemini/config/hooks.json` and `.agents/hooks.json`.

## Initialization & Verification

Ask the user to run these commands in their terminal:

```bash
# Install from GitHub (if not already installed)
git clone https://github.com/matchch/agy-auto-review.git
agy plugin install ./agy-auto-review

CLI=~/.gemini/config/plugins/agy-auto-review/scripts/cli.mjs

# 1. Configure API key (save to plugin settings or export env var)
node "$CLI" set apiKey "sk-..."
# or: export DEEPSEEK_API_KEY="sk-..."

# 2. Dry-run smoke test (sends one simulated sample to the review model; runs no real command)
node "$CLI" test

# 3. Inspect current status, recent decisions, and cache stats
node "$CLI" status
node "$CLI" logs 20
```

## Tunable Settings

Agents can read current settings via `node "$CLI" status`; users change them via `node "$CLI" set <key> <value>` or `node "$CLI" mode <mode>`:

- `mode`: `auto-review` (default) | `workspace-only` | `off`
- `baseUrl` / `model`: OpenAI-compatible API endpoint and review model (default: DeepSeek `deepseek-flash`)
- `reasoning`: `off` | `minimal` | `low` | `medium` | `high` (default) | `xhigh` | `max`
- `fallbackDecision`: behavior when the review API fails — `allow` (default: hand back to Antigravity's native prompts), `ask` (prompt while respecting Always Allow), `force_ask` (always prompt), or `deny` (block)
- `sandboxPassthrough`: `true` (default) | `false` (set `false` in unsandboxed environments to review all terminal commands)
- `defaultNotificationTimeoutSeconds`: `180` (default) | `0` / `false` to disable (injects `NotificationTimeoutSeconds` on non-daemon `run_command` calls missing it; avoid separate `PreToolUse` `overwrite` hooks, which invalidate `auto_approve`)
- `reviewExternalReads`: `false` (default) | `true`
- `extraSensitivePaths`: JSON array of extra sensitive paths (e.g., `'["~/.my-cli"]'`)
- `clear-sessions` / `reset`: CLI subcommands to clear cached review history or restore defaults
