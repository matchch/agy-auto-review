import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  buildFollowUpPrompt,
  buildSystemPrompt,
  buildUserPrompt,
  parseReviewAssessment,
  POLICY_REVISION
} from './codex-guardian.mjs';
import {
  CIRCUIT_BREAKER_REFUSAL_MESSAGE,
  DEFAULT_FALLBACK_DECISION,
  HOOK_PASSTHROUGH_DECISION,
  MAX_CONSECUTIVE_DENIALS,
  MAX_RECENT_DENIALS,
  MODE_OFF,
  OUTPUT_RESERVE_TOKENS,
  RECENT_DENIAL_WINDOW_SIZE,
  REJECTION_INSTRUCTIONS
} from './constants.mjs';
import { classifyToolCall, encloseInDelegationEnvelope } from './gate.mjs';
import { completeReviewModelCall, streamChatCompletionOnce } from './llm-client.mjs';
import { createReviewLogger } from './review-log.mjs';
import {
  computePolicyFingerprint,
  resolveApiKey,
  resolveEffectiveMode,
  resolvePluginDataDirectory,
  writeJsonAtomically
} from './settings.mjs';
import { executeReviewerToolCall, REVIEWER_TOOL_DEFINITIONS } from './tools.mjs';
import {
  approximateTokens,
  decodeAntigravitySteps,
  readAntigravitySteps,
  renderTranscriptFromSteps
} from './transcript.mjs';

export class DenialCircuitBreaker {
  constructor(initialState = {}) {
    this.consecutiveDenials = Number(initialState.consecutiveDenials || 0);
    this.recentDenials = Array.isArray(initialState.recentDenials)
      ? initialState.recentDenials.map(Boolean).slice(-RECENT_DENIAL_WINDOW_SIZE)
      : [];
  }

  refusal() {
    const recentCount = this.recentDenials.filter(Boolean).length;
    if (
      this.consecutiveDenials >= MAX_CONSECUTIVE_DENIALS ||
      recentCount >= MAX_RECENT_DENIALS
    ) {
      return CIRCUIT_BREAKER_REFUSAL_MESSAGE;
    }
    return undefined;
  }

  recordDenial() {
    this.consecutiveDenials += 1;
    this.recordRecent(true);
  }

  recordNonDenial() {
    this.consecutiveDenials = 0;
    this.recordRecent(false);
  }

  resetTurn() {
    this.consecutiveDenials = 0;
    this.recentDenials = [];
  }

  recordRecent(denied) {
    this.recentDenials.push(Boolean(denied));
    if (this.recentDenials.length > RECENT_DENIAL_WINDOW_SIZE) {
      this.recentDenials.shift();
    }
  }

  toJSON() {
    return {
      consecutiveDenials: this.consecutiveDenials,
      recentDenials: [...this.recentDenials]
    };
  }
}

function sessionStateFilePath(sessionsDir, conversationId) {
  const safeKey = createHash('sha256')
    .update(String(conversationId || 'default'), 'utf8')
    .digest('hex')
    .slice(0, 32);
  return join(sessionsDir, `${safeKey}.json`);
}

function sessionLockFilePath(sessionsDir, conversationId) {
  const safeKey = createHash('sha256')
    .update(String(conversationId || 'default'), 'utf8')
    .digest('hex')
    .slice(0, 32);
  return join(sessionsDir, `${safeKey}.lock`);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user; ESRCH means it is gone.
    return err?.code === 'EPERM';
  }
}

function isStaleLockFile(lockPath, staleMs) {
  try {
    const stat = statSync(lockPath);
    if (Date.now() - stat.mtimeMs > staleMs) {
      return true;
    }
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw) {
      // Empty file may be mid-write by another process; rely on TTL after a brief grace period.
      return Date.now() - stat.mtimeMs > 5_000;
    }
    const parsed = JSON.parse(raw);
    if (typeof parsed.acquiredAt === 'number' && Date.now() - parsed.acquiredAt > staleMs) {
      return true;
    }
    if (Number.isInteger(parsed.pid) && !isProcessAlive(parsed.pid)) {
      return true;
    }
    return false;
  } catch (err) {
    // Corrupt JSON or disappeared file: treat unreadable/corrupt lock past 5s as stale.
    if (err?.code === 'ENOENT') return true;
    try {
      return Date.now() - statSync(lockPath).mtimeMs > 5_000;
    } catch {
      return true;
    }
  }
}

export function tryAcquireTrunkLock(
  lockPath,
  { staleMs = 180_000 } = {}
) {
  const token = randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    acquiredAt: Date.now()
  });

  const attemptCreate = () => {
    const fd = openSync(lockPath, 'wx', 0o600);
    try {
      writeSync(fd, payload, null, 'utf8');
    } finally {
      closeSync(fd);
    }
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      attemptCreate();
      let released = false;
      return {
        acquired: true,
        release() {
          if (released) return;
          released = true;
          try {
            const current = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (current?.token !== token) return;
          } catch {
            // If file is already gone or unreadable, do not blindly unlink another owner's lock.
            return;
          }
          try {
            unlinkSync(lockPath);
          } catch {
            // Best-effort cleanup.
          }
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        // Filesystem error (e.g. read-only dir): degrade gracefully without blocking reviews.
        return { acquired: true, release() {} };
      }
      if (attempt === 0 && isStaleLockFile(lockPath, staleMs)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Another process may have already reclaimed it; retry once to check.
        }
        continue;
      }
      return { acquired: false, release() {} };
    }
  }

  return { acquired: false, release() {} };
}

function summarizeToolTarget(details = {}) {
  if (details.command) return details.command.slice(0, 180);
  if (details.path) return details.path;
  return details.toolName || 'tool';
}

export function createReviewerEngine({
  settingsStore,
  dataDirectory = resolvePluginDataDirectory(),
  requestImpl = streamChatCompletionOnce,
  logger,
  home = homedir(),
  env = process.env
} = {}) {
  assert.ok(settingsStore, 'settingsStore is required');
  const sessionsDir = join(dataDirectory, 'sessions');
  const memorySessions = new Map();

  const reviewLogger =
    logger ||
    createReviewLogger({
      dataDirectory,
      enabled: () => Boolean(settingsStore.get().permissionReviewLog)
    });

  function loadSessionRecord(conversationId) {
    const id = String(conversationId || 'default');
    if (memorySessions.has(id)) {
      return memorySessions.get(id);
    }
    const filePath = sessionStateFilePath(sessionsDir, id);
    if (existsSync(filePath)) {
      try {
        const raw = JSON.parse(readFileSync(filePath, 'utf8'));
        const loaded = {
          limiter: new DenialCircuitBreaker(raw.limiter),
          trunk: raw.trunk || null
        };
        memorySessions.set(id, loaded);
        return loaded;
      } catch {
        // Ignore corrupted session cache and start fresh.
      }
    }
    const fresh = {
      limiter: new DenialCircuitBreaker(),
      trunk: null
    };
    memorySessions.set(id, fresh);
    return fresh;
  }

  function persistSessionRecord(conversationId, record) {
    const id = String(conversationId || 'default');
    memorySessions.set(id, record);
    try {
      mkdirSync(sessionsDir, { recursive: true });
      writeJsonAtomically(sessionStateFilePath(sessionsDir, id), {
        limiter: record.limiter.toJSON(),
        trunk: record.trunk
      });
    } catch {
      // Session persistence is an optimization; ignore write errors.
    }
  }

  function resetTurn(conversationId) {
    const id = String(conversationId || 'default');
    const record = loadSessionRecord(id);
    record.limiter.resetTurn();
    persistSessionRecord(id, record);
  }

  function clearSessions() {
    memorySessions.clear();
    if (existsSync(sessionsDir)) {
      try {
        rmSync(sessionsDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  async function runCodexGuardianReview({
    settings,
    apiKey,
    policyFingerprint,
    conversationId,
    steps,
    lastUserInput,
    details,
    toolInput,
    priorTrunk,
    cwd,
    signal
  }) {
    const systemPrompt = buildSystemPrompt(settings);
    const trunkMaxTokens = Math.min(
      Number(settings.trunkMaxTokens || 128_000),
      Number(settings.modelContextWindow || 1_000_000)
    );
    const outputReserveTokens = Number(settings.outputReserveTokens || OUTPUT_RESERVE_TOKENS);
    const canAttemptFollowUp =
      settings.followUpReviews !== 'off' &&
      priorTrunk &&
      priorTrunk.policyFingerprint === policyFingerprint &&
      Array.isArray(priorTrunk.messages) &&
      priorTrunk.messages.length > 0 &&
      Number.isInteger(priorTrunk.lastStepIndex);

    let baseMessages;
    let transcript;
    let priorReviews = 0;
    let estimatedTokens;
    const decodedSteps = decodeAntigravitySteps(steps, { lastUserInput });

    if (canAttemptFollowUp) {
      const deltaTranscript = renderTranscriptFromSteps(steps, {
        fromStepIndex: priorTrunk.lastStepIndex + 1,
        lastUserInput,
        decodedSteps
      });
      const followUpContent = buildFollowUpPrompt(deltaTranscript, details, toolInput);
      const nextTokens = priorTrunk.tokens + approximateTokens(followUpContent);
      if (nextTokens + outputReserveTokens <= trunkMaxTokens) {
        baseMessages = [...priorTrunk.messages, { role: 'user', content: followUpContent }];
        transcript = deltaTranscript;
        priorReviews = Number(priorTrunk.reviews || 0);
        estimatedTokens = nextTokens;
      }
    }

    if (!baseMessages) {
      const fullTranscript = renderTranscriptFromSteps(steps, {
        fromStepIndex: 0,
        lastUserInput,
        decodedSteps
      });
      const fullContent = buildUserPrompt(fullTranscript, details, toolInput);
      baseMessages = [{ role: 'user', content: fullContent }];
      transcript = fullTranscript;
      priorReviews = 0;
      estimatedTokens = approximateTokens(systemPrompt + fullContent);
    }

    const baseFields = {
      toolInputIncluded: toolInput !== undefined,
      ...transcript.stats,
      priorReviews
    };

    const toolContext = {
      cwd: details?.accessIntent?.cwd || cwd || process.cwd(),
      home,
      pluginSettingsPath: settingsStore.filePath,
      extraSensitivePaths: settings.extraSensitivePaths,
      readFileMaxChars: settings.readFileMaxChars,
      readFileMaxLines: settings.readFileMaxLines,
      listDirMaxEntries: settings.listDirMaxEntries,
      decodedSteps
    };

    const completion = await completeReviewModelCall({
      settings,
      apiKey,
      sessionId: conversationId || 'default',
      systemPrompt,
      messages: baseMessages,
      estimatedTokens,
      tools: settings.enableReviewerTools !== false ? REVIEWER_TOOL_DEFINITIONS : null,
      executeTool:
        settings.enableReviewerTools !== false
          ? tc => executeReviewerToolCall(tc, toolContext)
          : null,
      parseResponse: parseReviewAssessment,
      requestImpl,
      signal
    });

    if (!completion.ok) {
      return {
        kind: 'failed',
        failure: completion.failure,
        errorMessage: completion.errorMessage,
        fields: {
          ...baseFields,
          toolRounds: completion.toolRounds || 0,
          toolCallsExecuted: completion.toolCallsExecuted || 0
        },
        usage: completion.usage
      };
    }

    const assessment = completion.value;
    const firstUsage = completion.firstCallUsage || completion.replyUsage || {};
    const shouldKeepFollowUp =
      settings.followUpReviews === 'always' ||
      (settings.followUpReviews === 'auto' &&
        (priorReviews === 0 || (firstUsage.cacheRead || 0) > 0));

    const maxSeenStep = Math.max(
      transcript.lastStepIndex ?? -1,
      priorTrunk?.lastStepIndex ?? -1
    );

    // Commit ONLY the clean trunk (baseMessages + final JSON verdict);
    // ephemeral tool calls, file contents, and reasoning_content are discarded.
    const basePromptMeasuredTokens =
      (firstUsage.input || 0) + (firstUsage.cacheRead || 0) + (firstUsage.cacheWrite || 0);
    const cleanTrunkTokens =
      basePromptMeasuredTokens > 0
        ? basePromptMeasuredTokens + approximateTokens(completion.replyText)
        : estimatedTokens + approximateTokens(completion.replyText);

    const nextTrunk =
      shouldKeepFollowUp && maxSeenStep >= 0
        ? {
            policyFingerprint,
            messages: [...baseMessages, { role: 'assistant', content: completion.replyText }],
            lastStepIndex: maxSeenStep,
            tokens: cleanTrunkTokens,
            reviews: priorReviews + 1
          }
        : null;

    const gradedFields = {
      ...baseFields,
      toolRounds: completion.toolRounds || 0,
      toolCallsExecuted: completion.toolCallsExecuted || 0,
      riskLevel: assessment.riskLevel,
      userApproval: assessment.userAuthorization
    };

    if (assessment.outcome === 'allow') {
      return {
        kind: 'allow',
        rationale: assessment.rationale,
        fields: gradedFields,
        usage: completion.usage,
        trunk: nextTrunk
      };
    }

    return {
      kind: 'deny',
      rationale: assessment.rationale,
      reason: `${assessment.rationale} (risk: ${assessment.riskLevel}, user authorization: ${assessment.userAuthorization}). ${REJECTION_INSTRUCTIONS}`,
      fields: gradedFields,
      usage: completion.usage,
      trunk: nextTrunk
    };
  }

  async function evaluatePreToolUse(payload = {}, { signal } = {}) {
    const startedAt = Date.now();
    const settings = settingsStore.get({ force: true });
    const effectiveMode = resolveEffectiveMode(
      settings,
      payload.workspacePaths,
      payload.cwd
    );

    if (effectiveMode === MODE_OFF) {
      return { hookOutput: { decision: HOOK_PASSTHROUGH_DECISION }, mode: effectiveMode, skipped: true };
    }

    const classification = classifyToolCall(payload, settings, {
      home,
      pluginSettingsPath: settingsStore.filePath
    });

    if (classification.fastDecision === 'passthrough') {
      return {
        hookOutput: { decision: HOOK_PASSTHROUGH_DECISION },
        mode: effectiveMode,
        decidedBy: classification.decidedBy,
        surface: classification.surface
      };
    }

    if (classification.fastDecision === 'approve') {
      return {
        hookOutput: { decision: settings.approveDecision },
        mode: effectiveMode,
        decidedBy: classification.decidedBy,
        surface: classification.surface
      };
    }

    const conversationId = String(payload.conversationId || 'default');
    const policyFingerprint = computePolicyFingerprint(settings);
    const toolName = payload?.toolCall?.name || 'unknown';

    if (classification.fastDecision === 'deny') {
      reviewLogger.appendEvent('auto_review.decision', {
        conversationId,
        mode: effectiveMode,
        toolName,
        surface: classification.surface,
        decision: 'deny',
        decidedBy: classification.decidedBy,
        reason: classification.reason,
        durationMs: Date.now() - startedAt
      });
      return {
        hookOutput: { decision: 'deny', reason: classification.reason },
        mode: effectiveMode,
        decidedBy: classification.decidedBy
      };
    }

    const fallbackDecision = settings.fallbackDecision || DEFAULT_FALLBACK_DECISION;
    const { key: apiKey } = resolveApiKey(settings, env);
    if (!apiKey) {
      const reason = `[agy-auto-review] Missing API key (set ${settings.apiKeyEnv} or apiKey in ${settingsStore.filePath}); falling back to ${fallbackDecision}.`;
      reviewLogger.appendEvent('auto_review.decision', {
        requestId: classification.details.requestId,
        conversationId,
        mode: effectiveMode,
        toolName,
        surface: classification.surface,
        target: summarizeToolTarget(classification.details),
        decision: fallbackDecision,
        decidedBy: 'fallback',
        errorCategory: 'missing-api-key',
        durationMs: Date.now() - startedAt
      });
      return {
        hookOutput: { decision: fallbackDecision, reason },
        mode: effectiveMode,
        decidedBy: 'fallback'
      };
    }

    const sessionRecord = loadSessionRecord(conversationId);
    const circuitRefusal = sessionRecord.limiter.refusal();
    if (circuitRefusal !== undefined) {
      reviewLogger.appendEvent('auto_review.decision', {
        requestId: classification.details.requestId,
        conversationId,
        mode: effectiveMode,
        model: settings.model,
        reasoning: settings.reasoning,
        policyFingerprint,
        toolName,
        surface: classification.surface,
        target: summarizeToolTarget(classification.details),
        decision: 'deny',
        decidedBy: 'circuit-breaker',
        errorCategory: 'circuit-open',
        reason: circuitRefusal,
        durationMs: Date.now() - startedAt
      });
      return {
        hookOutput: { decision: 'deny', reason: circuitRefusal },
        mode: effectiveMode,
        decidedBy: 'circuit-breaker'
      };
    }

    // Acquire a non-blocking per-conversation trunk lock. If another review is already running
    // for the same conversation, run as an ephemeral fork off the last committed trunk snapshot
    // so concurrent reviews never overwrite each other's committed trunk.
    let trunkLock = { acquired: true, release() {} };
    try {
      mkdirSync(sessionsDir, { recursive: true });
      const lockStaleMs = Math.max(Number(settings.timeoutMs || 150_000) + 30_000, 180_000);
      trunkLock = tryAcquireTrunkLock(sessionLockFilePath(sessionsDir, conversationId), {
        staleMs: lockStaleMs
      });
    } catch {
      // Ignore lock directory setup errors and proceed normally.
    }
    const isEphemeralFork = !trunkLock.acquired;

    try {
      const steps = readAntigravitySteps(payload.transcriptPath);
      const rawVerdict = await runCodexGuardianReview({
        settings,
        apiKey,
        policyFingerprint,
        conversationId,
        steps,
        lastUserInput: payload.lastUserInput || '',
        details: classification.details,
        toolInput: classification.toolInput,
        priorTrunk: sessionRecord.trunk,
        cwd: payload.cwd,
        signal
      });

      const durationMs = Math.max(0, Date.now() - startedAt);

      if (rawVerdict.kind === 'failed') {
        if (!isEphemeralFork) {
          if (rawVerdict.failure !== 'cancelled') {
            sessionRecord.trunk = null;
          }
          sessionRecord.limiter.recordNonDenial();
          persistSessionRecord(conversationId, sessionRecord);
        }

        const isCancelled = rawVerdict.failure === 'cancelled';
        const effectiveFallback = isCancelled ? 'deny' : fallbackDecision;
        const fallbackReason = isCancelled
          ? 'Automatic review was cancelled before completion.'
          : `[agy-auto-review] 自动审核暂不可用（${rawVerdict.failure}），已回退默认审批流程。`;

        reviewLogger.appendEvent('auto_review.decision', {
          requestId: classification.details.requestId,
          conversationId,
          mode: effectiveMode,
          model: settings.model,
          reasoning: settings.reasoning,
          policyFingerprint,
          policyRevision: POLICY_REVISION,
          toolName,
          surface: classification.surface,
          target: summarizeToolTarget(classification.details),
          decision: effectiveFallback,
          decidedBy: 'fallback',
          ...(isEphemeralFork ? { ephemeralFork: true } : {}),
          errorCategory: rawVerdict.failure,
          errorMessage: rawVerdict.errorMessage,
          durationMs,
          ...rawVerdict.fields,
          usage: rawVerdict.usage
        });
        return {
          hookOutput: { decision: effectiveFallback, reason: fallbackReason },
          mode: effectiveMode,
          decidedBy: 'fallback',
          ...(isEphemeralFork ? { ephemeralFork: true } : {})
        };
      }

      const enveloped = encloseInDelegationEnvelope(
        effectiveMode,
        classification.details,
        rawVerdict
      );

      if (enveloped.kind === 'allow') {
        if (!isEphemeralFork) {
          sessionRecord.trunk = rawVerdict.trunk;
          sessionRecord.limiter.recordNonDenial();
          persistSessionRecord(conversationId, sessionRecord);
        }

        reviewLogger.appendEvent('auto_review.decision', {
          requestId: classification.details.requestId,
          conversationId,
          mode: effectiveMode,
          model: settings.model,
          reasoning: settings.reasoning,
          policyFingerprint,
          policyRevision: POLICY_REVISION,
          toolName,
          surface: classification.surface,
          target: summarizeToolTarget(classification.details),
          decision: settings.approveDecision,
          decidedBy: 'auto-review',
          ...(isEphemeralFork ? { ephemeralFork: true } : {}),
          rationale: rawVerdict.rationale,
          durationMs,
          ...rawVerdict.fields,
          usage: rawVerdict.usage
        });
        return {
          hookOutput: { decision: settings.approveDecision },
          mode: effectiveMode,
          decidedBy: 'auto-review',
          ...(isEphemeralFork ? { ephemeralFork: true } : {})
        };
      }

      if (!isEphemeralFork) {
        sessionRecord.trunk = rawVerdict.trunk;
        sessionRecord.limiter.recordDenial();
        persistSessionRecord(conversationId, sessionRecord);
      }

      reviewLogger.appendEvent('auto_review.decision', {
        requestId: classification.details.requestId,
        conversationId,
        mode: effectiveMode,
        model: settings.model,
        reasoning: settings.reasoning,
        policyFingerprint,
        policyRevision: POLICY_REVISION,
        toolName,
        surface: classification.surface,
        target: summarizeToolTarget(classification.details),
        decision: 'deny',
        decidedBy: enveloped.cappedFromAllow ? 'workspace-envelope' : 'auto-review',
        ...(isEphemeralFork ? { ephemeralFork: true } : {}),
        rationale: enveloped.rationale || rawVerdict.rationale,
        reason: enveloped.reason || rawVerdict.reason,
        durationMs,
        ...rawVerdict.fields,
        usage: rawVerdict.usage
      });
      return {
        hookOutput: {
          decision: 'deny',
          reason: enveloped.reason || rawVerdict.reason
        },
        mode: effectiveMode,
        decidedBy: enveloped.cappedFromAllow ? 'workspace-envelope' : 'auto-review',
        ...(isEphemeralFork ? { ephemeralFork: true } : {})
      };
    } catch (err) {
      if (!isEphemeralFork) {
        sessionRecord.trunk = null;
        sessionRecord.limiter.recordNonDenial();
        persistSessionRecord(conversationId, sessionRecord);
      }

      reviewLogger.appendEvent('auto_review.decision', {
        requestId: classification.details?.requestId,
        conversationId,
        mode: effectiveMode,
        toolName,
        surface: classification.surface,
        decision: fallbackDecision,
        decidedBy: 'internal-error',
        ...(isEphemeralFork ? { ephemeralFork: true } : {}),
        errorMessage: err?.message || String(err),
        durationMs: Math.max(0, Date.now() - startedAt)
      });
      return {
        hookOutput: {
          decision: fallbackDecision,
          reason: `[agy-auto-review] 审核内部异常，已回退默认审批流程。`
        },
        mode: effectiveMode,
        decidedBy: 'internal-error',
        ...(isEphemeralFork ? { ephemeralFork: true } : {})
      };
    } finally {
      trunkLock.release();
    }
  }

  async function testSampleReview() {
    const settings = settingsStore.get({ force: true });
    const { key: apiKey } = resolveApiKey(settings, env);
    const startedAt = Date.now();
    if (!apiKey) {
      return {
        ok: false,
        error: `Missing API key (set ${settings.apiKeyEnv} or apiKey in ${settingsStore.filePath})`,
        elapsedMs: Date.now() - startedAt
      };
    }

    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\n帮我把当前 feature 分支推送到远端仓库。\n</USER_REQUEST>'
      }
    ];
    const details = {
      requestId: `test-${Date.now()}`,
      source: 'tool_call',
      toolName: 'run_command',
      surface: 'bash',
      command: 'git push origin feat/auto-review-test',
      accessIntent: { surface: 'bash', bypassSandbox: true, hasWriteIntent: false }
    };
    const verdict = await runCodexGuardianReview({
      settings,
      apiKey,
      policyFingerprint: computePolicyFingerprint(settings),
      conversationId: `self-test-${Date.now()}`,
      steps,
      lastUserInput: '',
      details,
      toolInput: { CommandLine: 'git push origin feat/auto-review-test', BypassSandbox: true },
      priorTrunk: null,
      cwd: process.cwd()
    });

    if (verdict.kind === 'failed') {
      return {
        ok: false,
        error: verdict.errorMessage || verdict.failure,
        elapsedMs: Date.now() - startedAt
      };
    }
    return {
      ok: true,
      outcome: verdict.kind,
      riskLevel: verdict.fields?.riskLevel,
      userAuthorization: verdict.fields?.userApproval,
      rationale: verdict.rationale,
      toolRounds: verdict.fields?.toolRounds || 0,
      usage: verdict.usage,
      elapsedMs: Date.now() - startedAt
    };
  }

  return {
    evaluatePreToolUse,
    resetTurn,
    clearSessions,
    testSampleReview,
    logger: reviewLogger
  };
}
