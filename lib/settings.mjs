import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  APPROVE_DECISIONS,
  DEFAULT_API_KEY_ENV,
  DEFAULT_APPROVE_DECISION,
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  DEFAULT_BASE_URL,
  DEFAULT_COMMAND_NOTIFICATION_TIMEOUT_SECONDS,
  DEFAULT_FALLBACK_DECISION,
  DEFAULT_FOLLOW_UP_REVIEW_MODE,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_REVIEW_MODE,
  DEFAULT_REVIEW_TIMEOUT_MS,
  DEFAULT_REVIEWER_MODEL,
  DEFAULT_REVIEWER_REASONING,
  DEFAULT_TRUNK_MAX_TOKENS,
  DEFAULTS_ENTRY,
  FALLBACK_DECISIONS,
  FOLLOW_UP_REVIEW_MODES,
  LIST_DIR_MAX_ENTRIES,
  MAX_COMMAND_NOTIFICATION_TIMEOUT_SECONDS,
  MAX_CONFIGURABLE_RETRIES,
  MAX_REVIEW_TIMEOUT_MS,
  MAX_TOOL_CALLS_PER_ROUND,
  MAX_TOOL_ROUNDS,
  OUTPUT_RESERVE_TOKENS,
  PLUGIN_ID,
  READ_FILE_MAX_CHARS,
  READ_FILE_MAX_LINES,
  REASONING_LEVELS,
  REVIEW_MODES,
  RULE_LIST_NAMES
} from './constants.mjs';

export function resolvePluginDataDirectory({ home = homedir(), env = process.env } = {}) {
  if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim()) {
    return resolve(env.PLUGIN_DATA.trim());
  }
  const appDataDir =
    env.ANTIGRAVITY_APP_DATA_DIR || join(home, '.gemini', 'antigravity-cli');
  return join(appDataDir, 'plugin_data', PLUGIN_ID);
}

export function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return DEFAULT_BASE_URL;
  }
  let cleaned = rawUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleaned)) {
    cleaned = `https://${cleaned}`;
  }
  if (!/\/v\d+$/i.test(cleaned)) {
    cleaned = `${cleaned}/v1`;
  }
  return cleaned;
}

export function normalizeWorkspaceKey(workspacePath, platform = process.platform) {
  if (typeof workspacePath !== 'string' || !workspacePath.trim()) return '';
  const cleaned = workspacePath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function resolveApiKey(settings, env = process.env) {
  if (typeof settings?.apiKey === 'string' && settings.apiKey.trim()) {
    return { key: settings.apiKey.trim(), source: 'settings.json' };
  }
  const envName =
    typeof settings?.apiKeyEnv === 'string' && settings.apiKeyEnv.trim()
      ? settings.apiKeyEnv.trim()
      : DEFAULT_API_KEY_ENV;
  const fromEnv = env?.[envName];
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return { key: fromEnv.trim(), source: `env:${envName}` };
  }
  return { key: '', source: null };
}

export function writeJsonAtomically(filePath, dataObject) {
  assert.equal(typeof filePath, 'string', 'filePath must be a string');
  mkdirSync(dirname(filePath), { recursive: true });
  const tempFilePath = join(dirname(filePath), `.tmp-${randomUUID()}.json`);
  try {
    writeFileSync(tempFilePath, `${JSON.stringify(dataObject, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    });
    renameSync(tempFilePath, filePath);
  } finally {
    if (existsSync(tempFilePath)) {
      try {
        unlinkSync(tempFilePath);
      } catch {
        // Best-effort temporary file cleanup.
      }
    }
  }
}

function sanitizeRuleList(rawList) {
  if (!Array.isArray(rawList)) {
    return [DEFAULTS_ENTRY];
  }
  return rawList
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item.length > 0);
}

function sanitizeAutoMode(rawAutoMode = {}, fallbackAutoMode = {}) {
  const result = {};
  for (const listName of RULE_LIST_NAMES) {
    if (Array.isArray(rawAutoMode?.[listName])) {
      result[listName] = sanitizeRuleList(rawAutoMode[listName]);
    } else if (Array.isArray(fallbackAutoMode?.[listName])) {
      result[listName] = sanitizeRuleList(fallbackAutoMode[listName]);
    } else {
      result[listName] = [DEFAULTS_ENTRY];
    }
  }
  return result;
}

function sanitizeWorkspaceModes(rawMap = {}) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    return {};
  }
  const cleaned = {};
  for (const [rawKey, rawMode] of Object.entries(rawMap)) {
    const key = normalizeWorkspaceKey(rawKey);
    if (key && REVIEW_MODES.includes(rawMode)) {
      cleaned[key] = rawMode;
    }
  }
  return cleaned;
}

function sanitizeStringArray(rawList, fallback = []) {
  if (!Array.isArray(rawList)) return [...fallback];
  return rawList
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean);
}

function clampBoundedInt(rawValue, minValue, maxValue, fallbackValue) {
  if (!Number.isSafeInteger(rawValue)) return fallbackValue;
  if (rawValue < minValue || rawValue > maxValue) return fallbackValue;
  return rawValue;
}

export function buildDefaultSettings() {
  return {
    mode: DEFAULT_REVIEW_MODE,
    workspaceModes: {},
    baseUrl: DEFAULT_BASE_URL,
    apiKey: '',
    apiKeyEnv: DEFAULT_API_KEY_ENV,
    model: DEFAULT_REVIEWER_MODEL,
    reasoning: DEFAULT_REVIEWER_REASONING,
    trunkMaxTokens: DEFAULT_TRUNK_MAX_TOKENS,
    modelContextWindow: DEFAULT_MODEL_CONTEXT_WINDOW,
    outputReserveTokens: OUTPUT_RESERVE_TOKENS,
    timeoutMs: DEFAULT_REVIEW_TIMEOUT_MS,
    attemptTimeoutMs: DEFAULT_ATTEMPT_TIMEOUT_MS,
    maxRetries: DEFAULT_MAX_RETRIES,
    followUpReviews: DEFAULT_FOLLOW_UP_REVIEW_MODE,
    approveDecision: DEFAULT_APPROVE_DECISION,
    fallbackDecision: DEFAULT_FALLBACK_DECISION,
    sandboxPassthrough: true,
    defaultNotificationTimeoutSeconds: DEFAULT_COMMAND_NOTIFICATION_TIMEOUT_SECONDS,
    reviewExternalReads: false,
    reviewWorkspaceWrites: false,
    enableReviewerTools: true,
    maxToolRounds: MAX_TOOL_ROUNDS,
    maxToolCallsPerRound: MAX_TOOL_CALLS_PER_ROUND,
    readFileMaxChars: READ_FILE_MAX_CHARS,
    readFileMaxLines: READ_FILE_MAX_LINES,
    listDirMaxEntries: LIST_DIR_MAX_ENTRIES,
    extraSensitivePaths: [],
    permissionReviewLog: true,
    autoMode: {
      environment: [DEFAULTS_ENTRY],
      allow: [DEFAULTS_ENTRY],
      soft_deny: [DEFAULTS_ENTRY],
      hard_deny: [DEFAULTS_ENTRY]
    }
  };
}

export function sanitizeSettings(rawSettings = {}, defaults = null) {
  const baseDefaults = defaults || buildDefaultSettings();

  const modelContextWindow = clampBoundedInt(
    rawSettings.modelContextWindow,
    32_768,
    2_000_000,
    baseDefaults.modelContextWindow
  );
  const rawTrunkMax = clampBoundedInt(
    rawSettings.trunkMaxTokens,
    24_576,
    2_000_000,
    baseDefaults.trunkMaxTokens
  );
  const trunkMaxTokens = Math.min(rawTrunkMax, modelContextWindow);
  const outputReserveTokens = clampBoundedInt(
    rawSettings.outputReserveTokens,
    1_024,
    Math.min(131_072, Math.floor(modelContextWindow / 2)),
    baseDefaults.outputReserveTokens
  );

  const timeoutMs = clampBoundedInt(
    rawSettings.timeoutMs,
    1_000,
    MAX_REVIEW_TIMEOUT_MS,
    baseDefaults.timeoutMs
  );
  const attemptTimeoutMs = Math.min(
    clampBoundedInt(
      rawSettings.attemptTimeoutMs,
      1_000,
      MAX_REVIEW_TIMEOUT_MS,
      baseDefaults.attemptTimeoutMs
    ),
    timeoutMs
  );

  return {
    mode: REVIEW_MODES.includes(rawSettings.mode) ? rawSettings.mode : baseDefaults.mode,
    workspaceModes:
      rawSettings.workspaceModes !== undefined
        ? sanitizeWorkspaceModes(rawSettings.workspaceModes)
        : sanitizeWorkspaceModes(baseDefaults.workspaceModes),
    baseUrl:
      typeof rawSettings.baseUrl === 'string' && rawSettings.baseUrl.trim()
        ? normalizeBaseUrl(rawSettings.baseUrl)
        : baseDefaults.baseUrl,
    apiKey:
      typeof rawSettings.apiKey === 'string'
        ? rawSettings.apiKey.trim()
        : baseDefaults.apiKey,
    apiKeyEnv:
      typeof rawSettings.apiKeyEnv === 'string' && rawSettings.apiKeyEnv.trim()
        ? rawSettings.apiKeyEnv.trim()
        : baseDefaults.apiKeyEnv,
    model:
      typeof rawSettings.model === 'string' && rawSettings.model.trim()
        ? rawSettings.model.trim()
        : baseDefaults.model,
    reasoning: REASONING_LEVELS.includes(rawSettings.reasoning)
      ? rawSettings.reasoning
      : baseDefaults.reasoning,
    trunkMaxTokens,
    modelContextWindow,
    outputReserveTokens,
    timeoutMs,
    attemptTimeoutMs,
    maxRetries: clampBoundedInt(
      rawSettings.maxRetries,
      0,
      MAX_CONFIGURABLE_RETRIES,
      baseDefaults.maxRetries
    ),
    followUpReviews: FOLLOW_UP_REVIEW_MODES.includes(rawSettings.followUpReviews)
      ? rawSettings.followUpReviews
      : baseDefaults.followUpReviews,
    approveDecision: APPROVE_DECISIONS.includes(rawSettings.approveDecision)
      ? rawSettings.approveDecision
      : baseDefaults.approveDecision,
    fallbackDecision: FALLBACK_DECISIONS.includes(rawSettings.fallbackDecision)
      ? rawSettings.fallbackDecision
      : baseDefaults.fallbackDecision,
    sandboxPassthrough:
      typeof rawSettings.sandboxPassthrough === 'boolean'
        ? rawSettings.sandboxPassthrough
        : baseDefaults.sandboxPassthrough,
    defaultNotificationTimeoutSeconds:
      rawSettings.defaultNotificationTimeoutSeconds === false ||
      rawSettings.defaultNotificationTimeoutSeconds === 0
        ? 0
        : rawSettings.defaultNotificationTimeoutSeconds === true
          ? DEFAULT_COMMAND_NOTIFICATION_TIMEOUT_SECONDS
          : clampBoundedInt(
              rawSettings.defaultNotificationTimeoutSeconds,
              1,
              MAX_COMMAND_NOTIFICATION_TIMEOUT_SECONDS,
              baseDefaults.defaultNotificationTimeoutSeconds
            ),
    reviewExternalReads:
      typeof rawSettings.reviewExternalReads === 'boolean'
        ? rawSettings.reviewExternalReads
        : baseDefaults.reviewExternalReads,
    reviewWorkspaceWrites:
      typeof rawSettings.reviewWorkspaceWrites === 'boolean'
        ? rawSettings.reviewWorkspaceWrites
        : baseDefaults.reviewWorkspaceWrites,
    enableReviewerTools:
      typeof rawSettings.enableReviewerTools === 'boolean'
        ? rawSettings.enableReviewerTools
        : baseDefaults.enableReviewerTools,
    maxToolRounds: clampBoundedInt(rawSettings.maxToolRounds, 1, 12, baseDefaults.maxToolRounds),
    maxToolCallsPerRound: clampBoundedInt(
      rawSettings.maxToolCallsPerRound,
      1,
      20,
      baseDefaults.maxToolCallsPerRound
    ),
    readFileMaxChars: clampBoundedInt(
      rawSettings.readFileMaxChars,
      2_000,
      200_000,
      baseDefaults.readFileMaxChars
    ),
    readFileMaxLines: clampBoundedInt(
      rawSettings.readFileMaxLines,
      20,
      5_000,
      baseDefaults.readFileMaxLines
    ),
    listDirMaxEntries: clampBoundedInt(
      rawSettings.listDirMaxEntries,
      10,
      1_000,
      baseDefaults.listDirMaxEntries
    ),
    extraSensitivePaths:
      rawSettings.extraSensitivePaths !== undefined
        ? sanitizeStringArray(rawSettings.extraSensitivePaths)
        : [...baseDefaults.extraSensitivePaths],
    permissionReviewLog:
      typeof rawSettings.permissionReviewLog === 'boolean'
        ? rawSettings.permissionReviewLog
        : baseDefaults.permissionReviewLog,
    autoMode: sanitizeAutoMode(rawSettings.autoMode, baseDefaults.autoMode)
  };
}

export function resolveEffectiveMode(settings, workspacePaths = [], cwd = '') {
  assert.ok(settings && typeof settings === 'object', 'settings object is required');
  const candidates = [
    ...(Array.isArray(workspacePaths) ? workspacePaths : []),
    ...(cwd ? [cwd] : [])
  ];
  for (const candidate of candidates) {
    const key = normalizeWorkspaceKey(candidate);
    if (key && settings.workspaceModes?.[key]) {
      return settings.workspaceModes[key];
    }
  }
  return REVIEW_MODES.includes(settings.mode) ? settings.mode : DEFAULT_REVIEW_MODE;
}

export function computePolicyFingerprint(settings) {
  const fingerprintTarget = {
    mode: settings.mode,
    baseUrl: settings.baseUrl,
    model: settings.model,
    reasoning: settings.reasoning,
    followUpReviews: settings.followUpReviews,
    enableReviewerTools: settings.enableReviewerTools,
    maxToolRounds: settings.maxToolRounds,
    maxToolCallsPerRound: settings.maxToolCallsPerRound,
    autoMode: settings.autoMode
  };
  return createHash('sha256').update(JSON.stringify(fingerprintTarget), 'utf8').digest('hex');
}

export function publicSettingsView(settings, env = process.env) {
  const { apiKey: _redacted, ...rest } = settings;
  const resolved = resolveApiKey(settings, env);
  return {
    ...rest,
    apiKeyConfigured: Boolean(resolved.key),
    apiKeySource: resolved.source,
    policyFingerprint: computePolicyFingerprint(settings)
  };
}

export function createSettingsStore({
  dataDirectory = resolvePluginDataDirectory()
} = {}) {
  const settingsFilePath = join(dataDirectory, 'settings.json');
  const defaultSettings = buildDefaultSettings();

  let cachedSettings = null;
  let lastMtimeMs = -1;

  function loadFromDisk({ force = false } = {}) {
    if (!existsSync(settingsFilePath)) {
      cachedSettings = sanitizeSettings({}, defaultSettings);
      lastMtimeMs = -1;
      return cachedSettings;
    }
    try {
      const mtimeMs = statSync(settingsFilePath).mtimeMs;
      if (!force && cachedSettings && mtimeMs === lastMtimeMs) {
        return cachedSettings;
      }
      const parsed = JSON.parse(readFileSync(settingsFilePath, 'utf8'));
      cachedSettings = sanitizeSettings(parsed, defaultSettings);
      lastMtimeMs = mtimeMs;
      return cachedSettings;
    } catch {
      cachedSettings = sanitizeSettings({}, defaultSettings);
      return cachedSettings;
    }
  }

  return {
    filePath: settingsFilePath,
    defaults: defaultSettings,
    get({ force = false } = {}) {
      const active = loadFromDisk({ force });
      return {
        ...active,
        workspaceModes: { ...active.workspaceModes },
        extraSensitivePaths: [...active.extraSensitivePaths],
        autoMode: sanitizeAutoMode(active.autoMode)
      };
    },
    set(partialPatch = {}) {
      const current = loadFromDisk({ force: true });
      const mergedAutoMode =
        partialPatch.autoMode && typeof partialPatch.autoMode === 'object'
          ? { ...current.autoMode, ...partialPatch.autoMode }
          : current.autoMode;
      const mergedWorkspaceModes =
        partialPatch.workspaceModes && typeof partialPatch.workspaceModes === 'object'
          ? partialPatch.replaceWorkspaceModes === true
            ? partialPatch.workspaceModes
            : { ...current.workspaceModes, ...partialPatch.workspaceModes }
          : current.workspaceModes;

      const updated = sanitizeSettings(
        {
          ...current,
          ...partialPatch,
          workspaceModes: mergedWorkspaceModes,
          autoMode: mergedAutoMode
        },
        defaultSettings
      );
      writeJsonAtomically(settingsFilePath, updated);
      cachedSettings = updated;
      try {
        lastMtimeMs = statSync(settingsFilePath).mtimeMs;
      } catch {
        lastMtimeMs = Date.now();
      }
      return { ...updated };
    },
    reset() {
      if (existsSync(settingsFilePath)) {
        try {
          unlinkSync(settingsFilePath);
        } catch {
          // Ignore if already removed.
        }
      }
      cachedSettings = sanitizeSettings({}, defaultSettings);
      lastMtimeMs = -1;
      return { ...cachedSettings };
    }
  };
}
