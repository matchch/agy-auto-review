import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DEFAULT_RECENT_LOGS_LIMIT,
  PLUGIN_ID,
  REVIEW_LOG_FIELD_MAX_WIDTH
} from './constants.mjs';
import { resolvePluginDataDirectory } from './settings.mjs';

const SECRET_BINDING_REGEX =
  /\b([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Za-z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|[^\s;|&]+)/gi;
const BEARER_HEADER_REGEX = /\b(Authorization\s*:\s*Bearer\s+)([^\s"']+)/gi;

export function maskNamedSecrets(rawString) {
  if (typeof rawString !== 'string' || !rawString) return rawString;
  return rawString
    .replace(SECRET_BINDING_REGEX, (_whole, varName) => `${varName}=[REDACTED]`)
    .replace(BEARER_HEADER_REGEX, (_whole, prefix) => `${prefix}[REDACTED]`);
}

export function clampLogField(rawValue, maxWidth = REVIEW_LOG_FIELD_MAX_WIDTH) {
  if (typeof rawValue === 'string') {
    const masked = maskNamedSecrets(rawValue);
    if (masked.length <= maxWidth) return masked;
    return `${masked.slice(0, Math.max(0, maxWidth - 1))}…`;
  }
  if (Array.isArray(rawValue)) {
    return rawValue.map(item => clampLogField(item, maxWidth));
  }
  if (rawValue && typeof rawValue === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(rawValue)) {
      if (/apiKey|token|secret|password|authorization/i.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = clampLogField(val, maxWidth);
      }
    }
    return out;
  }
  return rawValue;
}

export function createReviewLogger({
  dataDirectory = resolvePluginDataDirectory(),
  enabled = () => true
} = {}) {
  assert.equal(typeof dataDirectory, 'string', 'dataDirectory must be a string');
  const logFilePath = join(dataDirectory, 'logs', 'permission-review.jsonl');

  function appendEvent(eventName, fields = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      pluginId: PLUGIN_ID,
      event: eventName,
      ...clampLogField(fields)
    };
    if (enabled()) {
      try {
        mkdirSync(dirname(logFilePath), { recursive: true });
        appendFileSync(logFilePath, `${JSON.stringify(entry)}\n`, {
          encoding: 'utf8',
          mode: 0o600
        });
      } catch {
        // Logging failure must never break permission enforcement.
      }
    }
    return entry;
  }

  function readRecent(limit = DEFAULT_RECENT_LOGS_LIMIT) {
    const emptyUsage = { input: 0, cacheRead: 0, output: 0, cacheHitRate: '0.0%' };
    if (!existsSync(logFilePath)) {
      return {
        tally: { allow: 0, deny: 0, ask: 0, total: 0 },
        usage: emptyUsage,
        recent: []
      };
    }
    try {
      const rawContent = readFileSync(logFilePath, 'utf8');
      const lines = rawContent.split(/\r?\n/).filter(Boolean);
      const tally = { allow: 0, deny: 0, ask: 0, total: 0 };
      let totalInput = 0;
      let totalCacheRead = 0;
      let totalOutput = 0;
      const decisionRecords = [];

      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === 'auto_review.decision') {
            tally.total += 1;
            if (parsed.decision === 'allow' || parsed.decision === 'auto_approve') {
              tally.allow += 1;
            } else if (parsed.decision === 'deny') {
              tally.deny += 1;
            } else if (parsed.decision === 'ask' || parsed.decision === 'force_ask') {
              tally.ask += 1;
            }
            if (parsed.usage) {
              totalInput += Number(parsed.usage.input || 0);
              totalCacheRead += Number(parsed.usage.cacheRead || 0);
              totalOutput += Number(parsed.usage.output || 0);
            }
            decisionRecords.push(parsed);
          }
        } catch {
          // Skip malformed log lines.
        }
      }

      const totalPrompt = totalInput + totalCacheRead;
      const cacheHitRate =
        totalPrompt > 0 ? `${((totalCacheRead / totalPrompt) * 100).toFixed(1)}%` : '0.0%';

      return {
        tally,
        usage: {
          input: totalInput,
          cacheRead: totalCacheRead,
          output: totalOutput,
          cacheHitRate
        },
        recent: decisionRecords.slice(-limit).reverse()
      };
    } catch {
      return {
        tally: { allow: 0, deny: 0, ask: 0, total: 0 },
        usage: emptyUsage,
        recent: []
      };
    }
  }

  function clear() {
    if (!existsSync(logFilePath)) return;
    try {
      mkdirSync(dirname(logFilePath), { recursive: true });
      writeFileSync(logFilePath, '', { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Ignore clear errors.
    }
  }

  return {
    logFilePath,
    appendEvent,
    readRecent,
    clear
  };
}
