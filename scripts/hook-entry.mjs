import {
  DEFAULT_FALLBACK_DECISION,
  HOOK_PASSTHROUGH_DECISION,
  MODE_OFF
} from '../lib/constants.mjs';
import { attachHookOverwrites, classifyToolCall } from '../lib/gate.mjs';
import { createReviewerEngine } from '../lib/reviewer.mjs';
import {
  createSettingsStore,
  resolveEffectiveMode,
  resolvePluginDataDirectory
} from '../lib/settings.mjs';

async function readStdinText() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  return raw;
}

async function runHook() {
  const eventArg = process.argv[2] || '';
  const rawStdin = await readStdinText();
  const payload = rawStdin.trim() ? JSON.parse(rawStdin) : {};
  const eventName = eventArg || payload.hookEventName || 'PreToolUse';

  const dataDirectory = resolvePluginDataDirectory();
  const settingsStore = createSettingsStore({ dataDirectory });
  const settings = settingsStore.get({ force: true });

  if (eventName === 'PreInvocation') {
    const engine = createReviewerEngine({ settingsStore, dataDirectory });
    engine.resetTurn(payload.conversationId || 'default');
    process.stdout.write('{}\n');
    return;
  }

  const effectiveMode = resolveEffectiveMode(settings, payload.workspacePaths, payload.cwd);
  if (effectiveMode === MODE_OFF) {
    process.stdout.write(`${JSON.stringify({ decision: HOOK_PASSTHROUGH_DECISION })}\n`);
    return;
  }

  // Fast-path non-LLM actions in-process without loading transcript or session files.
  const quickCheck = classifyToolCall(payload, settings, {
    pluginSettingsPath: settingsStore.filePath
  });
  if (quickCheck.fastDecision === 'passthrough') {
    const out = attachHookOverwrites({ decision: HOOK_PASSTHROUGH_DECISION }, payload, settings);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return;
  }
  if (quickCheck.fastDecision === 'approve') {
    const out = attachHookOverwrites({ decision: settings.approveDecision }, payload, settings);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return;
  }

  const engine = createReviewerEngine({ settingsStore, dataDirectory });
  const result = await engine.evaluatePreToolUse(payload);
  const out = attachHookOverwrites(
    result.hookOutput || { decision: HOOK_PASSTHROUGH_DECISION },
    payload,
    settings
  );
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

runHook().catch(err => {
  process.stderr.write(`[agy-auto-review] Hook error: ${err?.message || String(err)}\n`);
  if ((process.argv[2] || '') === 'PreInvocation') {
    process.stdout.write('{}\n');
  } else {
    process.stdout.write(
      `${JSON.stringify({
        decision: DEFAULT_FALLBACK_DECISION,
        reason: '[agy-auto-review] 自动审核异常，已回退默认审批流程。'
      })}\n`
    );
  }
});
