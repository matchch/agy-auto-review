import http from 'node:http';
import https from 'node:https';
import {
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  DEFAULT_MAX_JSON_RETRIES,
  DEFAULT_REVIEW_TIMEOUT_MS,
  FIRST_RETRY_DELAY_MS,
  MAX_RETRY_DELAY_MS,
  MAX_TOOL_CALLS_PER_ROUND,
  MAX_TOOL_ROUNDS,
  OUTPUT_RESERVE_TOKENS,
  SESSION_AFFINITY_PREFIX
} from './constants.mjs';
import { normalizeBaseUrl } from './settings.mjs';
import { approximateTokens } from './transcript.mjs';

const THINK_BLOCK_REGEX = /<think>[\s\S]*?<\/think>/gi;
const UNCLOSED_THINK_REGEX = /<think>[\s\S]*$/i;

export function stripThinkTags(rawText) {
  if (typeof rawText !== 'string') return '';
  return rawText.replace(THINK_BLOCK_REGEX, '').replace(UNCLOSED_THINK_REGEX, '').trim();
}

export function resolveReasoningEffort(reasoningLevel) {
  if (!reasoningLevel || reasoningLevel === 'off' || reasoningLevel === 'minimal') {
    return undefined;
  }
  return reasoningLevel;
}

export function parseUsageBlock(rawUsage = {}) {
  const promptTokens = Number(rawUsage.prompt_tokens || 0);
  const cacheRead = Number(
    rawUsage.prompt_tokens_details?.cached_tokens ??
      rawUsage.prompt_cache_hit_tokens ??
      rawUsage.cached_tokens ??
      0
  );
  const cacheWrite = Number(rawUsage.prompt_tokens_details?.cache_write_tokens || 0);
  const input = Math.max(0, promptTokens - cacheRead - cacheWrite);
  const output = Number(rawUsage.completion_tokens || 0);
  const reasoning = Number(rawUsage.completion_tokens_details?.reasoning_tokens || 0);
  return { input, cacheRead, cacheWrite, output, reasoning };
}

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeToolCalls(rawToolCalls) {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) return [];
  return rawToolCalls
    .filter(tc => tc && typeof tc === 'object')
    .map((tc, idx) => ({
      id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${idx}`,
      type: tc.type || 'function',
      function: {
        name: String(tc.function?.name || ''),
        arguments:
          typeof tc.function?.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc.function?.arguments || {})
      }
    }));
}

export function streamChatCompletionOnce({
  endpointUrl,
  apiKey,
  sessionId,
  requestBody,
  timeoutMs,
  signal
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Operation aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    const parsedUrl = new URL(endpointUrl);
    const transport = parsedUrl.protocol === 'https:' ? https : http;
    const payloadBuffer = Buffer.from(JSON.stringify(requestBody), 'utf8');
    const affinityValue = sessionId ? `${SESSION_AFFINITY_PREFIX}${sessionId}` : undefined;

    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'text/event-stream, application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      'Content-Length': payloadBuffer.length,
      ...(affinityValue
        ? {
            session_id: affinityValue,
            'x-client-request-id': affinityValue,
            'x-session-affinity': affinityValue
          }
        : {})
    };

    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      signal?.removeEventListener('abort', handleAbort);
      if (err) reject(err);
      else resolve(val);
    };

    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        agent: false,
        headers
      },
      res => {
        const statusCode = res.statusCode || 0;
        const contentType = String(res.headers['content-type'] || '').toLowerCase();
        res.setEncoding('utf8');

        if (statusCode < 200 || statusCode >= 300) {
          let errBody = '';
          res.on('data', chunk => {
            if (errBody.length < 4_096) errBody += chunk;
          });
          res.on('end', () => {
            const error = new Error(
              `HTTP ${statusCode}: ${errBody.trim().slice(0, 320) || res.statusMessage || 'Request failed'}`
            );
            error.statusCode = statusCode;
            finish(error);
          });
          res.on('error', finish);
          return;
        }

        if (!contentType.includes('text/event-stream')) {
          let rawJson = '';
          res.on('data', chunk => {
            rawJson += chunk;
          });
          res.on('end', () => {
            try {
              const parsed = JSON.parse(rawJson);
              const msg = parsed?.choices?.[0]?.message || {};
              const rawContent = typeof msg.content === 'string' ? msg.content : '';
              const reasoningContent =
                typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
              const toolCalls = normalizeToolCalls(msg.tool_calls);
              const finishReason = parsed?.choices?.[0]?.finish_reason || 'stop';
              const usage = parseUsageBlock(parsed?.usage);
              finish(null, {
                text: stripThinkTags(rawContent),
                rawContent,
                reasoningContent,
                toolCalls,
                finishReason,
                usage
              });
            } catch (parseErr) {
              finish(new Error(`Invalid JSON completion response: ${parseErr.message}`));
            }
          });
          res.on('error', finish);
          return;
        }

        let accumulatedContent = '';
        let accumulatedReasoning = '';
        const toolCallMap = new Map();
        let finishReason = null;
        let usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
        let lineBuffer = '';

        const processSseLine = rawLine => {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) return;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') return;
          try {
            const chunk = JSON.parse(payload);
            if (chunk?.usage) {
              usage = parseUsageBlock(chunk.usage);
            }
            const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined;
            if (!choice) return;
            if (!chunk.usage && choice.usage) {
              usage = parseUsageBlock(choice.usage);
            }
            if (choice.finish_reason) {
              finishReason = choice.finish_reason;
            }
            const delta = choice.delta || choice.message || {};
            if (typeof delta.content === 'string' && delta.content.length > 0) {
              accumulatedContent += delta.content;
            }
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
              accumulatedReasoning += delta.reasoning_content;
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tcDelta of delta.tool_calls) {
                const index = Number.isInteger(tcDelta.index) ? tcDelta.index : 0;
                const existing = toolCallMap.get(index) || {
                  id: '',
                  type: 'function',
                  function: { name: '', arguments: '' }
                };
                if (typeof tcDelta.id === 'string' && tcDelta.id) {
                  existing.id = tcDelta.id;
                }
                if (typeof tcDelta.type === 'string' && tcDelta.type) {
                  existing.type = tcDelta.type;
                }
                if (typeof tcDelta.function?.name === 'string' && tcDelta.function.name) {
                  existing.function.name += tcDelta.function.name;
                }
                if (typeof tcDelta.function?.arguments === 'string' && tcDelta.function.arguments) {
                  existing.function.arguments += tcDelta.function.arguments;
                }
                toolCallMap.set(index, existing);
              }
            }
          } catch {
            // Ignore non-JSON SSE keepalives.
          }
        };

        res.on('data', chunk => {
          lineBuffer += chunk;
          let idx;
          while ((idx = lineBuffer.indexOf('\n')) !== -1) {
            const line = lineBuffer.slice(0, idx);
            lineBuffer = lineBuffer.slice(idx + 1);
            processSseLine(line);
          }
        });

        res.on('end', () => {
          if (lineBuffer.trim()) {
            processSseLine(lineBuffer);
          }
          const orderedToolCalls = [...toolCallMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, tc], idx) => ({
              id: tc.id || `call_${idx}`,
              type: tc.type || 'function',
              function: {
                name: tc.function.name,
                arguments: tc.function.arguments
              }
            }))
            .filter(tc => tc.function.name);

          finish(null, {
            text: stripThinkTags(accumulatedContent),
            rawContent: accumulatedContent,
            reasoningContent: accumulatedReasoning,
            toolCalls: orderedToolCalls,
            finishReason: finishReason || 'stop',
            usage
          });
        });

        res.on('error', finish);
      }
    );

    const handleAbort = () => {
      const abortErr = new Error('Operation aborted');
      abortErr.name = 'AbortError';
      req.destroy(abortErr);
      finish(abortErr);
    };
    signal?.addEventListener('abort', handleAbort, { once: true });

    const timeoutHandle = setTimeout(() => {
      const timeoutErr = new Error(`Attempt timed out after ${timeoutMs}ms`);
      timeoutErr.code = 'ETIMEDOUT';
      req.destroy(timeoutErr);
      finish(timeoutErr);
    }, timeoutMs);

    req.on('error', finish);
    req.write(payloadBuffer);
    req.end();
  });
}

function isPermanentHttpError(err) {
  const status = err?.statusCode;
  return (
    status === 400 ||
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 404 ||
    status === 422
  );
}

async function requestSingleCompletionWithRetries({
  endpointUrl,
  apiKey,
  sessionId,
  requestBody,
  deadline,
  configuredAttemptMs,
  maxRetries,
  combinedSignals,
  deadlineController,
  requestImpl
}) {
  const stepUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };

  for (let attempt = 0; ; attempt += 1) {
    if (combinedSignals.aborted) {
      return {
        ok: false,
        failure: deadlineController.signal.aborted ? 'timeout' : 'cancelled',
        usage: stepUsage
      };
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { ok: false, failure: 'timeout', usage: stepUsage };
    }

    const attemptBudgetMs = Math.max(250, Math.min(configuredAttemptMs, remainingMs));
    try {
      const reply = await requestImpl({
        endpointUrl,
        apiKey,
        sessionId,
        requestBody,
        timeoutMs: attemptBudgetMs,
        signal: combinedSignals
      });

      stepUsage.input += reply.usage?.input || 0;
      stepUsage.cacheRead += reply.usage?.cacheRead || 0;
      stepUsage.cacheWrite += reply.usage?.cacheWrite || 0;
      stepUsage.output += reply.usage?.output || 0;
      stepUsage.reasoning += reply.usage?.reasoning || 0;

      if (reply.finishReason === 'content_filter') {
        return { ok: false, failure: 'provider-error', usage: stepUsage };
      }

      return { ok: true, reply, usage: stepUsage };
    } catch (err) {
      if (combinedSignals.aborted) {
        return {
          ok: false,
          failure: deadlineController.signal.aborted ? 'timeout' : 'cancelled',
          usage: stepUsage
        };
      }

      if (isPermanentHttpError(err) || attempt >= maxRetries) {
        return {
          ok: false,
          failure: err?.code === 'ETIMEDOUT' ? 'attempt-timeout' : 'provider-error',
          errorMessage: err?.message,
          usage: stepUsage
        };
      }

      const backoffMs = Math.min(FIRST_RETRY_DELAY_MS * 4 ** attempt, MAX_RETRY_DELAY_MS);
      await sleepWithSignal(backoffMs, combinedSignals);
    }
  }
}

export async function completeReviewModelCall({
  settings,
  apiKey,
  sessionId,
  systemPrompt,
  messages,
  estimatedTokens,
  tools = null,
  executeTool = null,
  parseResponse,
  requestImpl = streamChatCompletionOnce,
  signal
}) {
  const modelContextWindow = Number(settings.modelContextWindow || 1_000_000);
  const outputReserveTokens = Number(settings.outputReserveTokens || OUTPUT_RESERVE_TOKENS);
  if (estimatedTokens + outputReserveTokens > modelContextWindow) {
    return {
      ok: false,
      failure: 'input-budget-exceeded',
      usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }
    };
  }

  const totalTimeoutMs = Number(settings.timeoutMs || DEFAULT_REVIEW_TIMEOUT_MS);
  const configuredAttemptMs = Number(settings.attemptTimeoutMs || DEFAULT_ATTEMPT_TIMEOUT_MS);
  const maxRetries = Number(settings.maxRetries ?? 2);
  const maxToolRounds = Number(settings.maxToolRounds || MAX_TOOL_ROUNDS);
  const maxToolCallsPerRound = Number(settings.maxToolCallsPerRound || MAX_TOOL_CALLS_PER_ROUND);
  const deadline = Date.now() + totalTimeoutMs;

  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => deadlineController.abort(), totalTimeoutMs);
  const combinedSignals = signal
    ? AbortSignal.any([signal, deadlineController.signal])
    : deadlineController.signal;

  const endpointUrl = `${normalizeBaseUrl(settings.baseUrl)}/chat/completions`;
  const reasoningEffort = resolveReasoningEffort(settings.reasoning);
  const totalUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };

  const workingMessages = [...messages];
  const hasTools = Array.isArray(tools) && tools.length > 0 && typeof executeTool === 'function';
  let toolRounds = 0;
  let toolCallsExecuted = 0;
  let jsonParseRetries = 0;
  let forceFinalRetries = 0;
  let firstCallUsage = null;
  let runningEstimatedTokens = estimatedTokens;

  try {
    // Up to maxToolRounds tool iterations + 1 final decision turn (+ 1 optional JSON/final retry).
    for (let turn = 0; turn <= maxToolRounds + DEFAULT_MAX_JSON_RETRIES + 2; turn += 1) {
      // Keep `tools` bytes identical across every turn so provider prefix caches (e.g. DeepSeek)
      // stay hot; both omitting `tools` and setting `tool_choice: "none"` drop the tools prefix.
      const requestBody = {
        model: settings.model,
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'system', content: systemPrompt }, ...workingMessages],
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(hasTools ? { tools } : {})
      };

      const callRes = await requestSingleCompletionWithRetries({
        endpointUrl,
        apiKey,
        sessionId,
        requestBody,
        deadline,
        configuredAttemptMs,
        maxRetries,
        combinedSignals,
        deadlineController,
        requestImpl
      });

      totalUsage.input += callRes.usage.input;
      totalUsage.cacheRead += callRes.usage.cacheRead;
      totalUsage.cacheWrite += callRes.usage.cacheWrite;
      totalUsage.output += callRes.usage.output;
      totalUsage.reasoning += callRes.usage.reasoning;

      if (!callRes.ok) {
        return {
          ok: false,
          failure: callRes.failure,
          errorMessage: callRes.errorMessage,
          usage: totalUsage,
          toolRounds,
          toolCallsExecuted
        };
      }

      const { reply } = callRes;
      if (!firstCallUsage) {
        firstCallUsage = reply.usage || {
          input: 0,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          reasoning: 0
        };
      }

      if (reply.usage && (reply.usage.input || reply.usage.cacheRead)) {
        runningEstimatedTokens =
          (reply.usage.input || 0) +
          (reply.usage.cacheRead || 0) +
          (reply.usage.cacheWrite || 0) +
          (reply.usage.output || 0);
      }

      const toolCalls = Array.isArray(reply.toolCalls) ? reply.toolCalls : [];
      if (toolCalls.length > 0 && hasTools) {
        const assistantMessage = {
          role: 'assistant',
          content: reply.rawContent || '',
          tool_calls: toolCalls
        };
        if (reply.reasoningContent) {
          assistantMessage.reasoning_content = reply.reasoningContent;
        }
        workingMessages.push(assistantMessage);

        if (toolRounds >= maxToolRounds) {
          if (forceFinalRetries >= 1 || deadline - Date.now() <= 500) {
            break;
          }
          forceFinalRetries += 1;
          for (const tc of toolCalls) {
            workingMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: JSON.stringify({
                error:
                  'Maximum inspection rounds reached. Do not call any more tools; output your final JSON assessment now.'
              })
            });
          }
          continue;
        }

        toolRounds += 1;
        const isLastAllowedRound = toolRounds >= maxToolRounds;
        let hitWindowCeiling = false;

        for (let i = 0; i < toolCalls.length; i += 1) {
          const tc = toolCalls[i];
          let toolContent;

          if (i >= maxToolCallsPerRound) {
            toolContent = JSON.stringify({
              error: `Skipped: maximum ${maxToolCallsPerRound} tool calls per round exceeded.`
            });
          } else if (runningEstimatedTokens + outputReserveTokens >= modelContextWindow) {
            hitWindowCeiling = true;
            toolContent = JSON.stringify({
              error:
                'Stopped: approaching model context window limit. Output your final JSON assessment now.'
            });
          } else {
            toolCallsExecuted += 1;
            toolContent = executeTool(tc);
            runningEstimatedTokens += approximateTokens(toolContent);
            if (runningEstimatedTokens + outputReserveTokens >= modelContextWindow) {
              hitWindowCeiling = true;
            }
          }

          if (isLastAllowedRound && i === toolCalls.length - 1) {
            toolContent = `${toolContent}\n\n[Note: Maximum inspection rounds (${maxToolRounds}) reached. Do not call any more tools; output your final JSON assessment now.]`;
          } else if (hitWindowCeiling && i === toolCalls.length - 1) {
            toolContent = `${toolContent}\n\n[Note: Approaching model context window limit. Do not call any more tools; output your final JSON assessment now.]`;
          }

          workingMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: toolContent
          });
        }

        if (hitWindowCeiling) {
          toolRounds = maxToolRounds;
        }
        continue;
      }

      // Final turn: parse JSON verdict (retry once silently if output is malformed).
      try {
        const parsedValue = parseResponse(reply.text);
        return {
          ok: true,
          value: parsedValue,
          replyText: reply.text,
          firstCallUsage,
          replyUsage: reply.usage || firstCallUsage,
          usage: totalUsage,
          toolRounds,
          toolCallsExecuted
        };
      } catch (parseErr) {
        if (jsonParseRetries < DEFAULT_MAX_JSON_RETRIES && deadline - Date.now() > 500) {
          jsonParseRetries += 1;
          continue;
        }
        return {
          ok: false,
          failure: 'invalid-response',
          errorMessage: parseErr?.message,
          usage: totalUsage,
          toolRounds,
          toolCallsExecuted
        };
      }
    }

    return {
      ok: false,
      failure: 'invalid-response',
      errorMessage: 'Exceeded maximum review tool rounds without a final JSON decision',
      usage: totalUsage,
      toolRounds,
      toolCallsExecuted
    };
  } finally {
    clearTimeout(deadlineTimer);
  }
}
