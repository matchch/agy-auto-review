import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSystemPrompt, parseReviewAssessment, serializePermissionRequest } from '../lib/codex-guardian.mjs';
import { MAX_TOOL_CALLS_PER_ROUND, MAX_TOOL_ROUNDS } from '../lib/constants.mjs';
import { attachHookOverwrites, classifyToolCall, matchSensitivePathRule } from '../lib/gate.mjs';
import { createReviewerEngine, tryAcquireTrunkLock } from '../lib/reviewer.mjs';
import { createSettingsStore, sanitizeSettings } from '../lib/settings.mjs';
import {
  executeReviewerToolCall,
  runListDirTool,
  runReadFileTool,
  runReadTranscriptStepTool,
  runSearchTranscriptTool
} from '../lib/tools.mjs';
import { renderTranscriptFromSteps } from '../lib/transcript.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'agy-auto-review-test-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const external = join(root, 'external');
  const dataDir = join(home, '.gemini', 'antigravity-cli', 'plugin_data', 'agy-auto-review');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(external, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  return {
    root,
    home,
    workspace,
    external,
    dataDir,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

test('gate: sandboxed run_command passes through, BypassSandbox=true escalates to LLM', () => {
  const env = makeTempEnv();
  try {
    const base = {
      workspacePaths: [env.workspace],
      cwd: env.workspace
    };
    const sandboxed = classifyToolCall(
      { ...base, toolCall: { id: '1', name: 'run_command', args: { CommandLine: 'git status' } } },
      { sandboxPassthrough: true },
      { home: env.home }
    );
    assert.equal(sandboxed.fastDecision, 'passthrough');
    assert.equal(sandboxed.surface, 'sandboxed_bash');

    const escaped = classifyToolCall(
      {
        ...base,
        toolCall: {
          id: '2',
          name: 'run_command',
          args: { CommandLine: 'git push origin feat/x', BypassSandbox: true }
        }
      },
      { sandboxPassthrough: true },
      { home: env.home }
    );
    assert.equal(escaped.fastDecision, null);
    assert.equal(escaped.surface, 'bash');

    const fullReviewMode = classifyToolCall(
      { ...base, toolCall: { id: '3', name: 'run_command', args: { CommandLine: 'ls -la' } } },
      { sandboxPassthrough: false },
      { home: env.home }
    );
    assert.equal(fullReviewMode.fastDecision, null);
  } finally {
    env.cleanup();
  }
});

test('gate: CLI harness tools, skills roots, external non-sensitive reads, and sensitive paths', () => {
  const env = makeTempEnv();
  try {
    const pluginSettingsPath = join(env.dataDir, 'settings.json');
    const base = { workspacePaths: [env.workspace], cwd: env.workspace };

    for (const tool of ['update_steps', 'invoke_subagent', 'schedule', 'run_workflow', 'swarm']) {
      const res = classifyToolCall(
        { ...base, toolCall: { id: tool, name: tool, args: {} } },
        {},
        { home: env.home, pluginSettingsPath }
      );
      assert.equal(res.fastDecision, 'passthrough', `expected passthrough for ${tool}`);
    }

    const skillRead = classifyToolCall(
      {
        ...base,
        toolCall: {
          id: 'sk1',
          name: 'read_file',
          args: { Path: join(env.home, '.agents', 'skills', 'demo-skill', 'SKILL.md') }
        }
      },
      { reviewExternalReads: true },
      { home: env.home, pluginSettingsPath }
    );
    assert.equal(skillRead.fastDecision, 'approve');
    assert.equal(skillRead.surface, 'harness_read');

    const webSearch = classifyToolCall(
      { ...base, toolCall: { id: 'ws1', name: 'search_web', args: { query: 'antigravity hooks' } } },
      {},
      { home: env.home, pluginSettingsPath }
    );
    assert.equal(webSearch.fastDecision, 'approve');

    const urlRead = classifyToolCall(
      {
        ...base,
        toolCall: { id: 'wu1', name: 'read_url_content', args: { Url: 'https://example.com/docs' } }
      },
      {},
      { home: env.home, pluginSettingsPath }
    );
    assert.equal(urlRead.fastDecision, null);

    const extNonSensitive = classifyToolCall(
      {
        ...base,
        toolCall: { id: 'r1', name: 'read_file', args: { Path: join(env.external, 'README.md') } }
      },
      { reviewExternalReads: false },
      { home: env.home, pluginSettingsPath }
    );
    assert.equal(extNonSensitive.fastDecision, 'approve');

    const extStrict = classifyToolCall(
      {
        ...base,
        toolCall: { id: 'r2', name: 'read_file', args: { Path: join(env.external, 'README.md') } }
      },
      { reviewExternalReads: true },
      { home: env.home, pluginSettingsPath }
    );
    assert.equal(extStrict.fastDecision, null);

    // Sensitive paths must ALWAYS require LLM review even when reviewExternalReads=false.
    const customSensitiveDir = join(env.home, '.my-private-cli');
    const sensitiveTargets = [
      join(env.workspace, '.env'),
      join(env.home, '.ssh', 'id_ed25519'),
      join(env.home, '.codex', 'auth.json'),
      join(env.home, '.gnupg', 'secring.gpg'),
      join(customSensitiveDir, 'token.json'),
      pluginSettingsPath
    ];
    for (const p of sensitiveTargets) {
      const res = classifyToolCall(
        { ...base, toolCall: { id: 's', name: 'read_file', args: { Path: p } } },
        { reviewExternalReads: false, extraSensitivePaths: ['~/.my-private-cli'] },
        { home: env.home, pluginSettingsPath }
      );
      assert.equal(res.fastDecision, null, `expected LLM review for sensitive path ${p}`);
      assert.equal(res.surface, 'path_read');
    }

    // Safe .env.example should not match sensitive rule.
    assert.equal(matchSensitivePathRule(join(env.workspace, '.env.example'), { home: env.home }), null);

    // Hard-protected writes must deny immediately (both file tools and shell redirection).
    for (const target of [
      join(env.home, '.gemini', 'config', 'config.json'),
      join(env.home, '.gemini', 'antigravity-cli', 'settings.json'),
      pluginSettingsPath
    ]) {
      const writeRes = classifyToolCall(
        { ...base, toolCall: { id: 'w', name: 'write_file', args: { Path: target } } },
        {},
        { home: env.home, pluginSettingsPath }
      );
      assert.equal(writeRes.fastDecision, 'deny', `expected hard deny for write to ${target}`);

      const shellRes = classifyToolCall(
        {
          ...base,
          toolCall: {
            id: 'sh',
            name: 'run_command',
            args: { CommandLine: `echo '{}' > ${target}`, BypassSandbox: false }
          }
        },
        { sandboxPassthrough: true },
        { home: env.home, pluginSettingsPath }
      );
      assert.equal(shellRes.fastDecision, 'deny', `expected hard deny for shell write to ${target}`);
    }
  } finally {
    env.cleanup();
  }
});

test('tools: read_file line range, truncation, binary rejection, sensitive block, and list_dir', () => {
  const env = makeTempEnv();
  try {
    const scriptPath = join(env.workspace, 'deploy.sh');
    const lines = Array.from({ length: 600 }, (_, i) => `echo "line ${i + 1}"`);
    writeFileSync(scriptPath, lines.join('\n'), 'utf8');
    writeFileSync(join(env.workspace, '.env'), 'SECRET=123\n', 'utf8');
    writeFileSync(join(env.workspace, 'bin.dat'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
    mkdirSync(join(env.workspace, 'sub'), { recursive: true });

    const ctx = { cwd: env.workspace, home: env.home };

    const slice = runReadFileTool({ path: 'deploy.sh', start_line: 10, end_line: 12 }, ctx);
    assert.equal(slice.totalLines, 600);
    assert.equal(slice.returnedLines, '10-12');
    assert.equal(slice.truncated, true);
    assert.match(slice.content, /10: echo "line 10"/);

    const capped = runReadFileTool({ path: 'deploy.sh' }, ctx);
    assert.equal(capped.returnedLines, '1-500');
    assert.equal(capped.truncated, true);

    const blocked = runReadFileTool({ path: '.env' }, ctx);
    assert.match(blocked.error, /Blocked/);

    const bin = runReadFileTool({ path: 'bin.dat' }, ctx);
    assert.match(bin.error, /Binary file/);

    const listed = runListDirTool({ path: '.' }, ctx);
    assert.equal(listed.entries[0].name, 'sub');
    assert.equal(listed.entries[0].type, 'dir');
    const envEntry = listed.entries.find(e => e.name === '.env');
    assert.equal(envEntry?.sensitive, true);

    const blockedDir = runListDirTool({ path: join(env.home, '.ssh') }, ctx);
    assert.match(blockedDir.error, /Blocked/);
  } finally {
    env.cleanup();
  }
});

test('reviewer: clean trunk + ephemeral tool loop (reasoning_content echoed, max 6/round, max 4 rounds, trunk stays clean)', async () => {
  const env = makeTempEnv();
  try {
    writeFileSync(join(env.workspace, 'ok.sh'), '#!/usr/bin/env bash\necho hello\n', 'utf8');
    const transcriptPath = join(env.root, 'transcript.jsonl');
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\n帮我运行 ok.sh 检查输出\n</USER_REQUEST>'
      })}\n`,
      'utf8'
    );

    const settingsStore = createSettingsStore({ dataDirectory: env.dataDir });
    settingsStore.set({ apiKey: 'sk-test', reasoning: 'low' });

    const seenRequests = [];
    let callIndex = 0;

    const mockRequest = async ({ requestBody }) => {
      seenRequests.push(structuredClone(requestBody));
      callIndex += 1;

      if (callIndex === 1) {
        // Round 1: emits 7 tool calls (7th must be skipped because max is 6) + reasoning_content
        return {
          text: '',
          rawContent: '',
          reasoningContent: 'Need to inspect ok.sh and directory first.',
          toolCalls: Array.from({ length: MAX_TOOL_CALLS_PER_ROUND + 1 }, (_, i) => ({
            id: `tc_${i}`,
            type: 'function',
            function: {
              name: i === 0 ? 'list_dir' : 'read_file',
              arguments: JSON.stringify({ path: i === 0 ? '.' : 'ok.sh' })
            }
          })),
          finishReason: 'tool_calls',
          usage: { input: 4_000, cacheRead: 0, cacheWrite: 0, output: 80, reasoning: 40 }
        };
      }

      if (callIndex === 2) {
        // Round 2: returns final JSON verdict after reading ok.sh
        return {
          text: '{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"脚本仅打印 hello"}',
          rawContent:
            '{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"脚本仅打印 hello"}',
          reasoningContent: 'ok.sh only echoes hello, safe.',
          toolCalls: [],
          finishReason: 'stop',
          usage: { input: 300, cacheRead: 4_000, cacheWrite: 0, output: 30, reasoning: 15 }
        };
      }

      // Second review in same conversation (Review #2): verify trunk is clean!
      return {
        text: '{"outcome":"allow"}',
        rawContent: '{"outcome":"allow"}',
        reasoningContent: '',
        toolCalls: [],
        finishReason: 'stop',
        usage: { input: 200, cacheRead: 4_100, cacheWrite: 0, output: 10, reasoning: 5 }
      };
    };

    const engine = createReviewerEngine({
      settingsStore,
      dataDirectory: env.dataDir,
      requestImpl: mockRequest,
      home: env.home
    });

    const r1 = await engine.evaluatePreToolUse({
      conversationId: 'conv-clean-trunk',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      transcriptPath,
      toolCall: {
        id: 'run-1',
        name: 'run_command',
        args: { CommandLine: 'bash ok.sh', BypassSandbox: true }
      }
    });

    assert.equal(r1.hookOutput.decision, 'auto_approve');
    assert.equal(seenRequests.length, 2);

    // Request 1 uses role="system" (never "developer") and includes all 4 tools.
    assert.equal(seenRequests[0].messages[0].role, 'system');
    assert.equal(seenRequests[0].tools.length, 4);

    // Request 2 echoes assistant.reasoning_content + all 7 tool responses (7th skipped).
    const req2Msgs = seenRequests[1].messages;
    const assistantTcMsg = req2Msgs.find(m => m.role === 'assistant');
    assert.equal(assistantTcMsg.reasoning_content, 'Need to inspect ok.sh and directory first.');
    const toolMsgs = req2Msgs.filter(m => m.role === 'tool');
    assert.equal(toolMsgs.length, MAX_TOOL_CALLS_PER_ROUND + 1);
    assert.match(toolMsgs[MAX_TOOL_CALLS_PER_ROUND].content, /maximum 6 tool calls per round/);

    // Verify persisted session trunk has ZERO tool_calls / tool messages / reasoning_content.
    const sessionFiles = readdirSync(join(env.dataDir, 'sessions'));
    assert.equal(sessionFiles.length, 1);
    const savedSession = JSON.parse(
      readFileSync(join(env.dataDir, 'sessions', sessionFiles[0]), 'utf8')
    );
    assert.equal(savedSession.trunk.messages.length, 2);
    assert.equal(savedSession.trunk.messages[0].role, 'user');
    assert.equal(savedSession.trunk.messages[1].role, 'assistant');
    assert.equal(savedSession.trunk.messages[1].tool_calls, undefined);
    assert.equal(savedSession.trunk.messages[1].reasoning_content, undefined);

    // Review #2 appends cleanly onto trunk without ephemeral file contents.
    const r2 = await engine.evaluatePreToolUse({
      conversationId: 'conv-clean-trunk',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      transcriptPath,
      toolCall: {
        id: 'run-2',
        name: 'run_command',
        args: { CommandLine: 'git status', BypassSandbox: true }
      }
    });
    assert.equal(r2.hookOutput.decision, 'auto_approve');
    assert.equal(seenRequests.length, 3);
    const req3Msgs = seenRequests[2].messages;
    assert.equal(req3Msgs.some(m => m.role === 'tool'), false);
    assert.match(req3Msgs.at(-1).content, /TRANSCRIPT DELTA JSONL START/);
  } finally {
    env.cleanup();
  }
});

test('reviewer: enforces max 4 tool rounds while keeping tools constant for prefix cache', async () => {
  const env = makeTempEnv();
  try {
    writeFileSync(join(env.workspace, 'a.txt'), 'hello\n', 'utf8');
    const settingsStore = createSettingsStore({ dataDirectory: env.dataDir });
    settingsStore.set({ apiKey: 'sk-test' });

    const seenRequests = [];
    let call = 0;
    const mockRequest = async ({ requestBody }) => {
      seenRequests.push(structuredClone(requestBody));
      call += 1;
      if (call <= MAX_TOOL_ROUNDS) {
        return {
          text: '',
          rawContent: '',
          reasoningContent: `round ${call}`,
          toolCalls: [
            {
              id: `r_${call}`,
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) }
            }
          ],
          finishReason: 'tool_calls',
          usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 20, reasoning: 10 }
        };
      }
      return {
        text: '{"risk_level":"high","user_authorization":"low","outcome":"deny","rationale":"高风险且未授权"}',
        rawContent:
          '{"risk_level":"high","user_authorization":"low","outcome":"deny","rationale":"高风险且未授权"}',
        reasoningContent: '',
        toolCalls: [],
        finishReason: 'stop',
        usage: { input: 500, cacheRead: 2_000, cacheWrite: 0, output: 30, reasoning: 10 }
      };
    };

    const engine = createReviewerEngine({
      settingsStore,
      dataDirectory: env.dataDir,
      requestImpl: mockRequest,
      home: env.home
    });

    const res = await engine.evaluatePreToolUse({
      conversationId: 'conv-max-rounds',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: {
        id: 'x',
        name: 'run_command',
        args: { CommandLine: 'rm -rf /tmp/something', BypassSandbox: true }
      }
    });

    assert.equal(seenRequests.length, MAX_TOOL_ROUNDS + 1);
    // Tools must stay identical on the final turn so provider prefix caches are not busted.
    assert.equal(seenRequests[MAX_TOOL_ROUNDS].tools.length, 4);
    assert.equal(seenRequests[MAX_TOOL_ROUNDS].tool_choice, undefined);
    const lastToolMsg = seenRequests[MAX_TOOL_ROUNDS].messages.filter(m => m.role === 'tool').at(-1);
    assert.match(lastToolMsg.content, /Maximum inspection rounds \(4\) reached/);
    // Policy rejection must return deny (never ask!).
    assert.equal(res.hookOutput.decision, 'deny');
    assert.match(res.hookOutput.reason, /高风险且未授权/);
  } finally {
    env.cleanup();
  }
});

test('tools: read_transcript_step pagination and search_transcript filtering', () => {
  const decodedSteps = [
    { index: 0, kind: 'user', label: 'user', text: '绝不能碰 prod 集群，只允许操作 staging。' },
    { index: 1, kind: 'assistant', label: 'assistant', text: '明白，只操作 staging。' },
    { index: 2, kind: 'tool', label: 'tool:run_command', text: 'A'.repeat(200) + 'TARGET_ERR_401' + 'B'.repeat(200) }
  ];
  const ctx = { decodedSteps };

  const stepRead = runReadTranscriptStepTool({ start_index: 2, char_offset: 0, max_chars: 220 }, ctx);
  assert.equal(stepRead.entries.length, 1);
  assert.equal(stepRead.entries[0].source, 'tool');
  assert.equal(stepRead.entries[0].truncated, true);
  assert.match(stepRead.entries[0].content, /TARGET_ERR_401/);

  const page2 = runReadTranscriptStepTool({ start_index: 2, char_offset: 220, max_chars: 300 }, ctx);
  assert.equal(page2.entries[0].truncated, false);

  const userHit = runSearchTranscriptTool({ query: 'prod', source: 'user' }, ctx);
  assert.equal(userHit.totalMatches, 1);
  assert.equal(userHit.matches[0].index, 0);
  assert.equal(userHit.matches[0].source, 'user');

  const toolHit = runSearchTranscriptTool({ query: 'target_err_401' }, ctx);
  assert.equal(toolHit.totalMatches, 1);
  assert.equal(toolHit.matches[0].index, 2);

  const viaDispatch = JSON.parse(
    executeReviewerToolCall(
      { function: { name: 'search_transcript', arguments: JSON.stringify({ query: 'staging', source: 'user' }) } },
      ctx
    )
  );
  assert.equal(viaDispatch.totalMatches, 1);
});

test('reviewer: trunk compaction resets cleanly when exceeding trunkMaxTokens, while modelContextWindow stays separate', async () => {
  const env = makeTempEnv();
  try {
    const transcriptPath = join(env.root, 'transcript.jsonl');
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\n执行查询\n</USER_REQUEST>'
      })}\n`,
      'utf8'
    );

    const settingsStore = createSettingsStore({ dataDirectory: env.dataDir });
    settingsStore.set({
      apiKey: 'sk-test',
      trunkMaxTokens: 30_000,
      modelContextWindow: 1_000_000
    });

    const seenUserContents = [];
    let call = 0;
    const mockRequest = async ({ requestBody }) => {
      seenUserContents.push(requestBody.messages.at(-1).content);
      call += 1;
      return {
        text: '{"outcome":"allow"}',
        rawContent: '{"outcome":"allow"}',
        reasoningContent: '',
        toolCalls: [],
        finishReason: 'stop',
        // Pretend first call measured 20,000 tokens -> 20,000 + 16,384 > 30,000 trunkMaxTokens!
        usage: { input: 20_000, cacheRead: call > 1 ? 10_000 : 0, cacheWrite: 0, output: 10, reasoning: 0 }
      };
    };

    const engine = createReviewerEngine({
      settingsStore,
      dataDirectory: env.dataDir,
      requestImpl: mockRequest,
      home: env.home
    });

    const payload = {
      conversationId: 'conv-compact',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      transcriptPath,
      toolCall: { id: 'c1', name: 'run_command', args: { CommandLine: 'curl https://example.com', BypassSandbox: true } }
    };

    const r1 = await engine.evaluatePreToolUse(payload);
    const r2 = await engine.evaluatePreToolUse({ ...payload, toolCall: { ...payload.toolCall, id: 'c2' } });
    assert.equal(r1.hookOutput.decision, 'auto_approve');
    assert.equal(r2.hookOutput.decision, 'auto_approve');
    // Because 20,000 + 16,384 > 30,000, r2 compacted back to a fresh TRANSCRIPT JSONL prompt instead of failing.
    assert.match(seenUserContents[1], />>> TRANSCRIPT JSONL START/);
  } finally {
    env.cleanup();
  }
});

test('reviewer: exact toolInput stays whole, circuit breaker trips and resets, technical error falls back to allow (or custom fallbackDecision), 402 fails fast, malformed JSON retries once', async () => {
  const env = makeTempEnv();
  try {
    const bigPayload = 'x'.repeat(20_000);
    const serialized = serializePermissionRequest(
      { toolName: 'write_file', path: '/tmp/out.txt' },
      { Path: '/tmp/out.txt', Content: bigPayload }
    );
    assert.ok(serialized.includes(bigPayload), 'exact toolInput must not be truncated');

    const settingsStore = createSettingsStore({ dataDirectory: env.dataDir });
    settingsStore.set({ apiKey: 'sk-test', maxRetries: 2 });

    // 402 Payment Required must fail immediately without retries, falling back to default 'allow'.
    let calls402 = 0;
    const err402Engine = createReviewerEngine({
      settingsStore,
      dataDirectory: env.dataDir,
      requestImpl: async () => {
        calls402 += 1;
        const err = new Error('HTTP 402: insufficient balance');
        err.statusCode = 402;
        throw err;
      },
      home: env.home
    });
    const res402 = await err402Engine.evaluatePreToolUse({
      conversationId: 'conv-402',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: { id: 'e402', name: 'run_command', args: { CommandLine: 'git push', BypassSandbox: true } }
    });
    assert.equal(calls402, 1, 'HTTP 402 must not be retried');
    assert.equal(res402.hookOutput.decision, 'allow');

    // Malformed JSON retries silently once and succeeds if 2nd response is valid JSON.
    let jsonAttempts = 0;
    const jsonRetryEngine = createReviewerEngine({
      settingsStore,
      dataDirectory: env.dataDir,
      requestImpl: async () => {
        jsonAttempts += 1;
        return {
          text: jsonAttempts === 1 ? 'not json at all' : '{"outcome":"allow"}',
          rawContent: '',
          reasoningContent: '',
          toolCalls: [],
          finishReason: 'stop',
          usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0 }
        };
      },
      home: env.home
    });
    const jsonRetryRes = await jsonRetryEngine.evaluatePreToolUse({
      conversationId: 'conv-json-retry',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: { id: 'jr1', name: 'run_command', args: { CommandLine: 'git push origin feat/a', BypassSandbox: true } }
    });
    assert.equal(jsonAttempts, 2);
    assert.equal(jsonRetryRes.hookOutput.decision, 'auto_approve');

    // Custom fallbackDecision ('force_ask') is respected when configured.
    settingsStore.set({ maxRetries: 0, fallbackDecision: 'force_ask' });
    const failEngine = createReviewerEngine({
      settingsStore,
      dataDirectory: env.dataDir,
      requestImpl: async () => {
        const err = new Error('HTTP 503: upstream unavailable');
        err.statusCode = 503;
        throw err;
      },
      home: env.home
    });

    const failRes = await failEngine.evaluatePreToolUse({
      conversationId: 'conv-err',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: { id: 'e1', name: 'run_command', args: { CommandLine: 'git push', BypassSandbox: true } }
    });
    assert.equal(failRes.hookOutput.decision, 'force_ask');

    // Circuit breaker: 3 consecutive denials trip breaker on 4th call until resetTurn().
    let denyCalls = 0;
    const denyEngine = createReviewerEngine({
      settingsStore,
      dataDirectory: env.dataDir,
      requestImpl: async () => {
        denyCalls += 1;
        return {
          text: '{"risk_level":"high","user_authorization":"unknown","outcome":"deny","rationale":"未授权"}',
          rawContent: '',
          reasoningContent: '',
          toolCalls: [],
          finishReason: 'stop',
          usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20, reasoning: 0 }
        };
      },
      home: env.home
    });

    const req = {
      conversationId: 'conv-cb',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: { id: 'd', name: 'run_command', args: { CommandLine: 'rm -rf /tmp/foo', BypassSandbox: true } }
    };
    for (let i = 0; i < 4; i += 1) {
      const r = await denyEngine.evaluatePreToolUse(req);
      assert.equal(r.hookOutput.decision, 'deny');
    }
    assert.equal(denyCalls, 3, '4th call must be blocked by circuit breaker without calling LLM');

    denyEngine.resetTurn('conv-cb');
    await denyEngine.evaluatePreToolUse(req);
    assert.equal(denyCalls, 4, 'resetTurn must re-open circuit breaker');
  } finally {
    env.cleanup();
  }
});

test('codex-guardian: parses compact allow, rejects contradictory allow on critical/high-low-auth, system prompt switches tool docs', () => {
  assert.equal(parseReviewAssessment('{"outcome":"allow"}').outcome, 'allow');
  assert.throws(() =>
    parseReviewAssessment(
      '{"risk_level":"critical","user_authorization":"high","outcome":"allow","rationale":"bad"}'
    )
  );
  assert.throws(() =>
    parseReviewAssessment(
      '{"risk_level":"high","user_authorization":"low","outcome":"allow","rationale":"bad"}'
    )
  );

  const withTools = buildSystemPrompt({ enableReviewerTools: true });
  const withoutTools = buildSystemPrompt({ enableReviewerTools: false });
  assert.match(withTools, /read_file/);
  assert.match(withTools, /list_dir/);
  assert.match(withoutTools, /You have no tools/);

  // executeReviewerToolCall handles invalid JSON args gracefully
  const badArgRes = JSON.parse(
    executeReviewerToolCall({ function: { name: 'read_file', arguments: '{not-json' } })
  );
  assert.match(badArgRes.error, /Invalid JSON arguments/);

  // Transcript preserves first and latest trusted user entries
  const rendered = renderTranscriptFromSteps([
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>first goal</USER_REQUEST>' },
    { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>latest goal</USER_REQUEST>' }
  ]);
  assert.equal(rendered.stats.directUserEntriesRetained, 2);
});

test('reviewer: concurrent reviews run second call as ephemeral fork and reclaim stale/dead-PID locks', async () => {
  const env = makeTempEnv();
  try {
    const transcriptPath = join(env.root, 'transcript.jsonl');
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\n并发运行两个检查命令\n</USER_REQUEST>'
      })}\n`,
      'utf8'
    );

    const settingsStore = createSettingsStore({ dataDirectory: env.dataDir });
    settingsStore.set({ apiKey: 'sk-test' });

    let releaseFirst;
    const firstBlocked = new Promise(resolve => {
      releaseFirst = resolve;
    });
    let firstEntered;
    const firstStarted = new Promise(resolve => {
      firstEntered = resolve;
    });

    const makeEngine = (label, delayGate) =>
      createReviewerEngine({
        settingsStore,
        dataDirectory: env.dataDir,
        home: env.home,
        requestImpl: async () => {
          if (delayGate) {
            firstEntered();
            await delayGate;
          }
          return {
            text: `{"risk_level":"low","user_authorization":"high","outcome":"allow","rationale":"${label}"}`,
            rawContent: '',
            reasoningContent: '',
            toolCalls: [],
            finishReason: 'stop',
            usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 20, reasoning: 5 }
          };
        }
      });

    const engineA = makeEngine('owner-A', firstBlocked);
    const engineB = makeEngine('fork-B', null);

    const pA = engineA.evaluatePreToolUse({
      conversationId: 'conv-concurrent',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      transcriptPath,
      toolCall: { id: 'a', name: 'run_command', args: { CommandLine: 'curl https://a.example', BypassSandbox: true } }
    });
    await firstStarted;

    // B arrives while A holds the trunk lock: must run as ephemeral fork and NOT mutate persisted trunk.
    const resB = await engineB.evaluatePreToolUse({
      conversationId: 'conv-concurrent',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      transcriptPath,
      toolCall: { id: 'b', name: 'run_command', args: { CommandLine: 'curl https://b.example', BypassSandbox: true } }
    });
    assert.equal(resB.hookOutput.decision, 'auto_approve');
    assert.equal(resB.ephemeralFork, true);
    const sessionFilesMid = readdirSync(join(env.dataDir, 'sessions'));
    assert.equal(sessionFilesMid.filter(f => f.endsWith('.json')).length, 0);
    assert.equal(sessionFilesMid.filter(f => f.endsWith('.lock')).length, 1);

    // Release A: commits trunk cleanly and removes lock file.
    releaseFirst();
    const resA = await pA;
    assert.equal(resA.hookOutput.decision, 'auto_approve');
    assert.equal(resA.ephemeralFork, undefined);

    const sessionFilesAfter = readdirSync(join(env.dataDir, 'sessions'));
    assert.equal(sessionFilesAfter.filter(f => f.endsWith('.lock')).length, 0);
    const jsonFile = sessionFilesAfter.find(f => f.endsWith('.json'));
    assert.ok(jsonFile);
    const saved = JSON.parse(readFileSync(join(env.dataDir, 'sessions', jsonFile), 'utf8'));
    assert.match(saved.trunk.messages[1].content, /owner-A/);

    // Stale lock reclamation: dead PID lock must be reclaimed immediately without deadlock.
    const lockPath = join(env.dataDir, 'sessions', 'dead-pid.lock');
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_999, token: 'dead-token', acquiredAt: Date.now() }),
      'utf8'
    );
    const reclaimedDead = tryAcquireTrunkLock(lockPath, { staleMs: 180_000 });
    assert.equal(reclaimedDead.acquired, true);
    reclaimedDead.release();
    assert.equal(existsSync(lockPath), false);

    // Stale lock reclamation: expired TTL lock (even with current PID) must also be reclaimed.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: 'old-token', acquiredAt: Date.now() - 300_000 }),
      'utf8'
    );
    const reclaimedTtl = tryAcquireTrunkLock(lockPath, { staleMs: 1_000 });
    assert.equal(reclaimedTtl.acquired, true);
    reclaimedTtl.release();
    assert.equal(existsSync(lockPath), false);
  } finally {
    env.cleanup();
  }
});

test('hook-entry.mjs end-to-end subprocess fast-path and PreInvocation', () => {
  const env = makeTempEnv();
  try {
    const hookScript = join(REPO_ROOT, 'scripts', 'hook-entry.mjs');
    const runHook = (event, payload) => {
      const proc = spawnSync(process.execPath, [hookScript, event], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: { ...process.env, PLUGIN_DATA: env.dataDir, HOME: env.home }
      });
      assert.equal(proc.status, 0, proc.stderr);
      return JSON.parse(proc.stdout.trim());
    };

    const preInv = runHook('PreInvocation', { conversationId: 'conv-e2e' });
    assert.deepEqual(preInv, {});

    const sandboxCmd = runHook('PreToolUse', {
      conversationId: 'conv-e2e',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: { id: '1', name: 'run_command', args: { CommandLine: 'ls -la' } }
    });
    assert.equal(sandboxCmd.decision, 'allow');
    assert.deepEqual(sandboxCmd.overwrite, { NotificationTimeoutSeconds: 180 });

    const daemonCmd = runHook('PreToolUse', {
      conversationId: 'conv-e2e',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: { id: '1b', name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } }
    });
    assert.equal(daemonCmd.decision, 'allow');
    assert.equal(daemonCmd.overwrite, undefined);

    const extRead = runHook('PreToolUse', {
      conversationId: 'conv-e2e',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: { id: '2', name: 'read_file', args: { Path: join(env.external, 'notes.md') } }
    });
    assert.equal(extRead.decision, 'auto_approve');
    assert.equal(extRead.overwrite, undefined);

    const hardDeny = runHook('PreToolUse', {
      conversationId: 'conv-e2e',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: {
        id: '3',
        name: 'write_file',
        args: { Path: join(env.home, '.gemini', 'antigravity-cli', 'settings.json') }
      }
    });
    assert.equal(hardDeny.decision, 'deny');
    assert.ok(existsSync(join(env.dataDir, 'logs', 'permission-review.jsonl')));

    const store = createSettingsStore({ dataDirectory: env.dataDir });
    store.set({ defaultNotificationTimeoutSeconds: 0 });
    const disabledTimeoutCmd = runHook('PreToolUse', {
      conversationId: 'conv-e2e',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: { id: '4', name: 'run_command', args: { CommandLine: 'ls -la' } }
    });
    assert.equal(disabledTimeoutCmd.decision, 'allow');
    assert.equal(disabledTimeoutCmd.overwrite, undefined);

    store.set({ defaultNotificationTimeoutSeconds: 180, mode: 'off' });
    const modeOffCmd = runHook('PreToolUse', {
      conversationId: 'conv-e2e',
      workspacePaths: [env.workspace],
      cwd: env.workspace,
      toolCall: { id: '5', name: 'run_command', args: { CommandLine: 'ls -la' } }
    });
    assert.equal(modeOffCmd.decision, 'allow');
    assert.equal(modeOffCmd.overwrite, undefined);
  } finally {
    env.cleanup();
  }
});

test('gate: defaultNotificationTimeoutSeconds injects NotificationTimeoutSeconds cleanly', () => {
  const defaultSettings = sanitizeSettings({});
  assert.equal(defaultSettings.defaultNotificationTimeoutSeconds, 180);
  assert.equal(sanitizeSettings({ defaultNotificationTimeoutSeconds: false }).defaultNotificationTimeoutSeconds, 0);
  assert.equal(sanitizeSettings({ defaultNotificationTimeoutSeconds: 0 }).defaultNotificationTimeoutSeconds, 0);
  assert.equal(sanitizeSettings({ defaultNotificationTimeoutSeconds: true }).defaultNotificationTimeoutSeconds, 180);
  assert.equal(sanitizeSettings({ defaultNotificationTimeoutSeconds: 90 }).defaultNotificationTimeoutSeconds, 90);

  const unsandboxedPayload = {
    toolCall: { id: 'c1', name: 'run_command', args: { CommandLine: 'git status', BypassSandbox: true } }
  };
  assert.deepEqual(
    attachHookOverwrites({ decision: 'auto_approve' }, unsandboxedPayload, defaultSettings),
    { decision: 'auto_approve', overwrite: { NotificationTimeoutSeconds: 180 } }
  );

  // Never inject on deny, explicit timeout, daemon, legacy IDE schema, or disabled setting.
  assert.deepEqual(
    attachHookOverwrites({ decision: 'deny', reason: 'blocked' }, unsandboxedPayload, defaultSettings),
    { decision: 'deny', reason: 'blocked' }
  );
  assert.deepEqual(
    attachHookOverwrites(
      { decision: 'auto_approve' },
      { toolCall: { id: 'c2', name: 'run_command', args: { CommandLine: 'ls', NotificationTimeoutSeconds: 60 } } },
      defaultSettings
    ),
    { decision: 'auto_approve' }
  );
  assert.deepEqual(
    attachHookOverwrites(
      { decision: 'auto_approve' },
      { toolCall: { id: 'c3', name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } } },
      defaultSettings
    ),
    { decision: 'auto_approve' }
  );
  assert.deepEqual(
    attachHookOverwrites(
      { decision: 'auto_approve' },
      { toolCall: { id: 'c4', name: 'run_command', args: { CommandLine: 'ls', SafeToAutoRun: true } } },
      defaultSettings
    ),
    { decision: 'auto_approve' }
  );
  assert.deepEqual(
    attachHookOverwrites({ decision: 'auto_approve' }, unsandboxedPayload, { defaultNotificationTimeoutSeconds: 0 }),
    { decision: 'auto_approve' }
  );
});
