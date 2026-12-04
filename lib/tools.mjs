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
  } else {
    result = { error: `Unknown reviewer tool: ${name}` };
  }

  return JSON.stringify(result);
}
