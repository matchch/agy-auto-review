export const PLUGIN_ID = 'agy-auto-review';
export const PLUGIN_DISPLAY_NAME = 'Agy Auto Review';
export const PLUGIN_VERSION = '1.0.0';

export const MODE_AUTO_REVIEW = 'auto-review';
export const MODE_WORKSPACE_ONLY = 'workspace-only';
export const MODE_OFF = 'off';
export const REVIEW_MODES = Object.freeze([MODE_AUTO_REVIEW, MODE_WORKSPACE_ONLY, MODE_OFF]);
export const DEFAULT_REVIEW_MODE = MODE_AUTO_REVIEW;

export const DEFAULT_APPROVE_DECISION = 'auto_approve';
export const DEFAULT_FALLBACK_DECISION = 'allow';
export const HOOK_PASSTHROUGH_DECISION = 'allow';
export const APPROVE_DECISIONS = Object.freeze(['auto_approve', 'allow']);
export const FALLBACK_DECISIONS = Object.freeze(['allow', 'ask', 'force_ask', 'deny']);

export const REASONING_LEVELS = Object.freeze([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
]);

export const FOLLOW_UP_REVIEW_MODES = Object.freeze(['auto', 'always', 'off']);
export const DEFAULT_FOLLOW_UP_REVIEW_MODE = 'auto';

export const RULE_LIST_NAMES = Object.freeze(['environment', 'allow', 'soft_deny', 'hard_deny']);
export const DEFAULTS_ENTRY = '$defaults';

export const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';
export const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY';
export const DEFAULT_REVIEWER_MODEL = 'deepseek-flash';
export const DEFAULT_REVIEWER_REASONING = 'high';

export const DEFAULT_REVIEW_TIMEOUT_MS = 150_000;
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 60_000;
export const MAX_REVIEW_TIMEOUT_MS = 300_000;
export const DEFAULT_COMMAND_NOTIFICATION_TIMEOUT_SECONDS = 180;
export const MAX_COMMAND_NOTIFICATION_TIMEOUT_SECONDS = 3_600;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_MAX_JSON_RETRIES = 1;
export const MAX_CONFIGURABLE_RETRIES = 10;
export const FIRST_RETRY_DELAY_MS = 250;
export const MAX_RETRY_DELAY_MS = 15_000;

export const OUTPUT_RESERVE_TOKENS = 16_384;
export const DEFAULT_TRUNK_MAX_TOKENS = 128_000;
export const DEFAULT_MODEL_CONTEXT_WINDOW = 1_000_000;
export const SESSION_AFFINITY_PREFIX = 'agy-auto-review:';

export const MAX_TOOL_ROUNDS = 4;
export const MAX_TOOL_CALLS_PER_ROUND = 6;
export const READ_FILE_MAX_CHARS = 24_000;
export const READ_FILE_MAX_LINES = 500;
export const LIST_DIR_MAX_ENTRIES = 200;

export const MAX_CONSECUTIVE_DENIALS = 3;
export const RECENT_DENIAL_WINDOW_SIZE = 50;
export const MAX_RECENT_DENIALS = 10;
export const CIRCUIT_BREAKER_REFUSAL_MESSAGE =
  'Too many denials this turn; further requests are refused unreviewed until the next turn. Ask the user for explicit approval before retrying.';
export const REJECTION_INSTRUCTIONS =
  'The agent must not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input.';

export const MAX_RECENT_UNTRUSTED_ENTRIES = 40;
export const TRANSCRIPT_MESSAGE_TOKEN_BUDGET = 10_000;
export const TRANSCRIPT_TOOL_TOKEN_BUDGET = 5_000;
export const ENTRY_MESSAGE_TOKEN_BUDGET = 2_000;
export const ENTRY_TOOL_TOKEN_BUDGET = 500;
export const CHARS_PER_TOKEN_ESTIMATE = 4;
export const TRUNCATION_HEAD_RATIO = 0.7;
export const TRUNCATION_MARKER = '\n...[truncated]...\n';

export const MAX_RATIONALE_LENGTH = 4_000;
export const REVIEW_LOG_FIELD_MAX_WIDTH = 1_000;
export const DEFAULT_RECENT_LOGS_LIMIT = 20;
