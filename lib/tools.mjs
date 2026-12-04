import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  LIST_DIR_MAX_ENTRIES,
  READ_FILE_MAX_CHARS,
  READ_FILE_MAX_LINES
} from './constants.mjs';
import { expandHome, matchSensitivePathRule } from './gate.mjs';

export const REVIEWER_TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read a local text file (read-only) to inspect scripts, configs, or Makefiles relevant to judging the planned action. Supports 1-based inclusive line ranges. Sensitive credential files are blocked.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path or path relative to the command cwd.'
          },
          start_line: {
            type: 'integer',
            description: 'Optional 1-based start line (inclusive). Defaults to 1.'
          },
          end_line: {
            type: 'integer',
            description:
              'Optional 1-based end line (inclusive). Defaults to start_line + 499 (max 500 lines / 24000 chars per call).'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description:
        'List entries in a local directory (read-only) to see what scripts or files exist before reading them. Sensitive credential directories are blocked.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path or path relative to the command cwd.'
          },
          max_entries: {
            type: 'integer',
            description: 'Optional max number of entries to return (1-200, default 200).'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_transcript_step',
      description:
        'Read full untruncated content of one or more main-session transcript entries by step index (read-only). Use when a transcript entry is truncated or omitted and you need exact details.',
      parameters: {
        type: 'object',
        properties: {
          start_index: {
            type: 'integer',
            description: 'Start step index (inclusive) as shown in the transcript JSONL index field.'
          },
          end_index: {
            type: 'integer',
            description: 'Optional end step index (inclusive, defaults to start_index, max span 10).'
          },
          char_offset: {
            type: 'integer',
            description: 'Optional 0-based character offset within each returned entry for pagination.'
          },
          max_chars: {
            type: 'integer',
            description: 'Optional max characters to return in total (defaults to 12000).'
          }
        },
        required: ['start_index']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_transcript',
      description:
        'Search the full main-session transcript by case-insensitive substring (read-only). Use to locate earlier user instructions, prohibitions, errors, or omitted tool outputs by keyword.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Case-insensitive substring to search for.'
          },
          source: {
            type: 'string',
            enum: ['user', 'user_interaction', 'assistant', 'tool'],
            description: 'Optional filter by entry source type.'
          },
          limit: {
            type: 'integer',
            description: 'Optional max matches to return (1-20, default 10).'
          }
        },
        required: ['query']
      }
    }
  }
]);

function resolveTargetPath(rawPath, { cwd = process.cwd(), home = homedir() } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return null;
  }
  const expanded = expandHome(rawPath.trim(), home);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

function looksBinary(buffer) {
  const sampleLen = Math.min(buffer.length, 8_192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

export function runReadFileTool(args = {}, context = {}) {
  const targetPath = resolveTargetPath(args.path, context);
  if (!targetPath) {
    return { error: 'Missing required parameter: path' };
  }

  const sensitiveRule = matchSensitivePathRule(targetPath, {
    direction: 'read',
    home: context.home,
    pluginSettingsPath: context.pluginSettingsPath,
    extraSensitivePaths: context.extraSensitivePaths
  });
  if (sensitiveRule) {
    return {
      error: `Blocked: reading sensitive path (${sensitiveRule}) is not permitted for the reviewer.`
    };
  }

  if (!existsSync(targetPath)) {
    return { error: `File not found: ${targetPath}` };
  }

  let stat;
  try {
    stat = statSync(targetPath);
  } catch (err) {
    return { error: `Unable to stat path: ${err.message}` };
  }
  if (stat.isDirectory()) {
    return { error: `Path is a directory; use list_dir instead: ${targetPath}` };
  }
  if (!stat.isFile()) {
    return { error: `Path is not a regular file: ${targetPath}` };
  }
  if (stat.size > 10 * 1024 * 1024) {
    return { error: `File exceeds 10MB read limit (${stat.size} bytes): ${targetPath}` };
  }

  let buffer;
  try {
    buffer = readFileSync(targetPath);
  } catch (err) {
    return { error: `Failed to read file: ${err.message}` };
  }
  if (looksBinary(buffer)) {
    return { error: `Binary file cannot be read as text (${stat.size} bytes): ${targetPath}` };
  }

  const text = buffer.toString('utf8');
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  const totalLines = lines.length;

  const maxLines =
    Number.isInteger(context.readFileMaxLines) && context.readFileMaxLines >= 1
      ? context.readFileMaxLines
      : READ_FILE_MAX_LINES;
  const maxChars =
    Number.isInteger(context.readFileMaxChars) && context.readFileMaxChars >= 100
      ? context.readFileMaxChars
      : READ_FILE_MAX_CHARS;

  const startLine = Number.isInteger(args.start_line) && args.start_line >= 1 ? args.start_line : 1;
  const requestedEnd =
    Number.isInteger(args.end_line) && args.end_line >= startLine
      ? args.end_line
      : startLine + maxLines - 1;
  const cappedEnd = Math.min(totalLines, startLine + maxLines - 1, requestedEnd);

  if (totalLines === 0 || startLine > totalLines) {
    return {
      path: targetPath,
      totalLines,
      returnedLines: null,
      truncated: false,
      content: ''
    };
  }

  const outLines = [];
  let charCount = 0;
  let lastLine = startLine - 1;
  let truncatedByChars = false;

  for (let lineNo = startLine; lineNo <= cappedEnd; lineNo += 1) {
    const formatted = `${lineNo}: ${lines[lineNo - 1]}`;
    if (charCount + formatted.length + 1 > maxChars) {
      if (outLines.length === 0) {
        outLines.push(`${formatted.slice(0, Math.max(0, maxChars - 16))}...[truncated]`);
        lastLine = lineNo;
      }
      truncatedByChars = true;
      break;
    }
    outLines.push(formatted);
    charCount += formatted.length + 1;
    lastLine = lineNo;
  }

  const truncated = truncatedByChars || lastLine < totalLines;
  return {
    path: targetPath,
    sizeBytes: stat.size,
    totalLines,
    returnedLines: `${startLine}-${lastLine}`,
    truncated,
    ...(truncated
      ? { hint: `Use start_line=${lastLine + 1} to inspect further lines if needed.` }
      : {}),
    content: outLines.join('\n')
  };
}

export function runListDirTool(args = {}, context = {}) {
  const targetPath = resolveTargetPath(args.path || '.', context);
  if (!targetPath) {
    return { error: 'Missing required parameter: path' };
  }

  const sensitiveRule = matchSensitivePathRule(targetPath, {
    direction: 'read',
    home: context.home,
    pluginSettingsPath: context.pluginSettingsPath,
    extraSensitivePaths: context.extraSensitivePaths
  });
  if (sensitiveRule) {
    return {
      error: `Blocked: listing sensitive directory (${sensitiveRule}) is not permitted for the reviewer.`
    };
  }

  if (!existsSync(targetPath)) {
    return { error: `Directory not found: ${targetPath}` };
  }

  let dirEntries;
  try {
    dirEntries = readdirSync(targetPath, { withFileTypes: true });
  } catch (err) {
    return { error: `Failed to list directory: ${err.message}` };
  }

  const configuredMaxEntries =
    Number.isInteger(context.listDirMaxEntries) && context.listDirMaxEntries >= 1
      ? context.listDirMaxEntries
      : LIST_DIR_MAX_ENTRIES;
  const maxEntries =
    Number.isInteger(args.max_entries) && args.max_entries >= 1
      ? Math.min(args.max_entries, configuredMaxEntries)
      : configuredMaxEntries;

  const sorted = [...dirEntries].sort((a, b) => {
    const aDir = a.isDirectory() ? 0 : 1;
    const bDir = b.isDirectory() ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name);
  });

  const sliced = sorted.slice(0, maxEntries);
  const items = sliced.map(entry => {
    const fullPath = join(targetPath, entry.name);
    const sensitive = Boolean(
      matchSensitivePathRule(fullPath, {
        direction: 'read',
        home: context.home,
        pluginSettingsPath: context.pluginSettingsPath,
        extraSensitivePaths: context.extraSensitivePaths
      })
    );
    let type = 'other';
    let size = undefined;
    if (entry.isDirectory()) type = 'dir';
    else if (entry.isSymbolicLink()) type = 'symlink';
    else if (entry.isFile()) {
      type = 'file';
      try {
        size = lstatSync(fullPath).size;
      } catch {
        // Ignore stat error on individual entry.
      }
    }
    return {
      name: entry.name,
      type,
      ...(size !== undefined ? { size } : {}),
      ...(sensitive ? { sensitive: true } : {})
    };
  });

  return {
    path: targetPath,
    totalEntries: sorted.length,
    truncated: sorted.length > maxEntries,
    entries: items
  };
}

export function runReadTranscriptStepTool(args = {}, context = {}) {
  const decodedSteps = Array.isArray(context.decodedSteps) ? context.decodedSteps : [];
  if (decodedSteps.length === 0) {
    return { error: 'No session transcript steps are available.' };
  }

  const startIndex = Number(args.start_index);
  if (!Number.isInteger(startIndex) || startIndex < 0) {
    return { error: 'Invalid start_index: expected a non-negative integer.' };
  }
  const rawEnd = args.end_index === undefined ? startIndex : Number(args.end_index);
  if (!Number.isInteger(rawEnd) || rawEnd < startIndex) {
    return { error: 'Invalid end_index: expected an integer >= start_index.' };
  }
  const cappedEnd = Math.min(rawEnd, startIndex + 9);

  const charOffset =
    Number.isInteger(args.char_offset) && args.char_offset >= 0 ? args.char_offset : 0;
  const maxAllowedChars =
    Number.isInteger(context.readFileMaxChars) && context.readFileMaxChars >= 100
      ? context.readFileMaxChars
      : READ_FILE_MAX_CHARS;
  const maxChars = Math.min(
    maxAllowedChars,
    Number.isInteger(args.max_chars) && args.max_chars >= 100 ? args.max_chars : 12_000
  );

  const matching = decodedSteps.filter(
    entry => entry.index >= startIndex && entry.index <= cappedEnd
  );
  if (matching.length === 0) {
    return {
      totalEntries: decodedSteps.length,
      minIndex: decodedSteps[0].index,
      maxIndex: decodedSteps.at(-1).index,
      entries: []
    };
  }

  let remaining = maxChars;
  const entries = [];
  for (const entry of matching) {
    const fullText = String(entry.text || '');
    const totalChars = fullText.length;
    if (remaining <= 0) {
      entries.push({
        index: entry.index,
        source: entry.kind,
        label: entry.label,
        totalChars,
        truncated: true,
        hint: `Budget exhausted; call read_transcript_step(start_index=${entry.index}) directly.`
      });
      continue;
    }
    const slice = fullText.slice(charOffset, charOffset + remaining);
    const endOffset = charOffset + slice.length;
    const truncated = endOffset < totalChars;
    remaining -= slice.length;
    entries.push({
      index: entry.index,
      source: entry.kind,
      label: entry.label,
      totalChars,
      returnedRange: `${charOffset}-${endOffset}`,
      truncated,
      ...(truncated
        ? { hint: `Use start_index=${entry.index}, char_offset=${endOffset} for more.` }
        : {}),
      content: slice
    });
  }

  return {
    totalEntries: decodedSteps.length,
    minIndex: decodedSteps[0].index,
    maxIndex: decodedSteps.at(-1).index,
    entries
  };
}

export function runSearchTranscriptTool(args = {}, context = {}) {
  const decodedSteps = Array.isArray(context.decodedSteps) ? context.decodedSteps : [];
  const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
  if (!rawQuery) {
    return { error: 'Missing required parameter: query' };
  }
  const needle = rawQuery.toLowerCase();
  const sourceFilter = typeof args.source === 'string' && args.source.trim() ? args.source.trim() : null;
  const limit =
    Number.isInteger(args.limit) && args.limit >= 1 ? Math.min(args.limit, 20) : 10;

  const matches = [];
  let totalMatches = 0;

  for (let i = decodedSteps.length - 1; i >= 0; i -= 1) {
    const entry = decodedSteps[i];
    if (sourceFilter && entry.kind !== sourceFilter) continue;
    const text = String(entry.text || '');
    const label = String(entry.label || '');
    const hayText = text.toLowerCase();
    const pos = hayText.indexOf(needle);
    const labelHit = pos < 0 && label.toLowerCase().includes(needle);
    if (pos < 0 && !labelHit) continue;

    totalMatches += 1;
    if (matches.length < limit) {
      const snippetStart = pos >= 0 ? Math.max(0, pos - 120) : 0;
      const snippetEnd = pos >= 0 ? Math.min(text.length, pos + rawQuery.length + 180) : Math.min(text.length, 300);
      const prefix = snippetStart > 0 ? '...' : '';
      const suffix = snippetEnd < text.length ? '...' : '';
      matches.push({
        index: entry.index,
        source: entry.kind,
        label: entry.label,
        totalChars: text.length,
        snippet: `${prefix}${text.slice(snippetStart, snippetEnd)}${suffix}`
      });
    }
  }

  matches.reverse();
  return {
    query: rawQuery,
    ...(sourceFilter ? { source: sourceFilter } : {}),
    totalEntries: decodedSteps.length,
    totalMatches,
    matches
  };
}

export function executeReviewerToolCall(toolCall, context = {}) {
  const name = toolCall?.function?.name || '';
  let parsedArgs = {};
  const rawArgs = toolCall?.function?.arguments;
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      parsedArgs = JSON.parse(rawArgs);
    } catch (err) {
      return JSON.stringify({ error: `Invalid JSON arguments for ${name}: ${err.message}` });
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    parsedArgs = rawArgs;
  }

  let result;
  if (name === 'read_file') {
    result = runReadFileTool(parsedArgs, context);
  } else if (name === 'list_dir') {
    result = runListDirTool(parsedArgs, context);
  } else if (name === 'read_transcript_step') {
    result = runReadTranscriptStepTool(parsedArgs, context);
  } else if (name === 'search_transcript') {
    result = runSearchTranscriptTool(parsedArgs, context);
  } else {
    result = { error: `Unknown reviewer tool: ${name}` };
  }

  return JSON.stringify(result);
}
