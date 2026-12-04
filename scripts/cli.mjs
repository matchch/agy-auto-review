import { POLICY_REVISION } from '../lib/codex-guardian.mjs';
import { REVIEW_MODES } from '../lib/constants.mjs';
import { createReviewLogger } from '../lib/review-log.mjs';
import { createReviewerEngine } from '../lib/reviewer.mjs';
import {
  createSettingsStore,
  publicSettingsView,
  resolvePluginDataDirectory
} from '../lib/settings.mjs';

const args = process.argv.slice(2);
const subcommand = (args[0] || 'status').toLowerCase();

const dataDirectory = resolvePluginDataDirectory();
const settingsStore = createSettingsStore({ dataDirectory });
const logger = createReviewLogger({ dataDirectory });

function parseCliValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if ((raw.startsWith('[') && raw.endsWith(']')) || (raw.startsWith('{') && raw.endsWith('}'))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function printHelp() {
  console.log(`agy-auto-review CLI

Usage:
  node ./scripts/cli.mjs status                     Show current config, API key status, and stats
  node ./scripts/cli.mjs mode <mode>                Switch mode (${REVIEW_MODES.join(' | ')})
  node ./scripts/cli.mjs set <key> <value>          Update a setting in settings.json
  node ./scripts/cli.mjs logs [limit]               Show recent review decisions and cache hit rate
  node ./scripts/cli.mjs test                       Run a live sample review against the configured LLM
  node ./scripts/cli.mjs clear-sessions             Clear cached conversation trunks
  node ./scripts/cli.mjs reset                      Reset settings.json to built-in defaults
`);
}

if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
  printHelp();
} else if (subcommand === 'mode' || REVIEW_MODES.includes(subcommand)) {
  const targetMode = subcommand === 'mode' ? (args[1] || '').toLowerCase() : subcommand;
  if (!REVIEW_MODES.includes(targetMode)) {
    console.error(`Invalid mode: "${targetMode}". Valid modes: ${REVIEW_MODES.join(' | ')}`);
    process.exit(1);
  }
  const updated = settingsStore.set({ mode: targetMode });
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: updated.mode,
        model: updated.model,
        reasoning: updated.reasoning,
        settingsFile: settingsStore.filePath
      },
      null,
      2
    )
  );
} else if (subcommand === 'set') {
  const key = args[1];
  const rawVal = args[2];
  if (!key || rawVal === undefined) {
    console.error('Usage: node ./scripts/cli.mjs set <key> <value>');
    process.exit(1);
  }
  const updated = settingsStore.set({ [key]: parseCliValue(rawVal) });
  console.log(
    JSON.stringify(
      {
        ok: true,
        settingsFile: settingsStore.filePath,
        settings: publicSettingsView(updated)
      },
      null,
      2
    )
  );
} else if (subcommand === 'logs') {
  const limit = Math.max(1, Math.min(200, Number(args[1] || 20)));
  console.log(JSON.stringify(logger.readRecent(limit), null, 2));
} else if (subcommand === 'test') {
  const engine = createReviewerEngine({ settingsStore, dataDirectory, logger });
  const result = await engine.testSampleReview();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
} else if (subcommand === 'clear-sessions') {
  const engine = createReviewerEngine({ settingsStore, dataDirectory, logger });
  engine.clearSessions();
  console.log(JSON.stringify({ ok: true, cleared: true }, null, 2));
} else if (subcommand === 'reset') {
  const reset = settingsStore.reset();
  console.log(JSON.stringify({ ok: true, settings: publicSettingsView(reset) }, null, 2));
} else {
  const current = settingsStore.get({ force: true });
  const { tally, usage } = logger.readRecent(10);
  console.log(
    JSON.stringify(
      {
        policyRevision: POLICY_REVISION,
        settingsFile: settingsStore.filePath,
        logFile: logger.logFilePath,
        settings: publicSettingsView(current),
        tally,
        usage
      },
      null,
      2
    )
  );
}
