import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentToolDefinition, AgentToolContext, JsonObject } from './types.js';
import { toolArgBoolean, toolArgNumber, toolArgString, truncateText } from './types.js';

const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 51_200;
const MAX_LINE_LENGTH = 2000;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

function resolveInWorkspace(workspace: string, rawPath: string): string {
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, rawPath || '.');
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径超出 Agent 工作目录（${root}）：${rawPath}`);
  }
  return resolved;
}

function displayPath(workspace: string, absolute: string): string {
  return path.relative(path.resolve(workspace), absolute) || '.';
}

function walkFiles(root: string, maxFiles = 20_000): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
        if (out.length >= maxFiles) break;
      }
    }
  }
  return out;
}

function matchesPattern(relative: string, pattern: string): boolean {
  if (pattern.includes('/')) return path.matchesGlob(relative.split(path.sep).join('/'), pattern);
  return path.matchesGlob(path.basename(relative), pattern);
}

function readTool(workspace: string): AgentToolDefinition {
  return {
    name: 'read',
    description:
      'Read a UTF-8 text file and return line-numbered content. Paths are resolved inside the agent workspace.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to read, resolved inside the agent workspace.' },
        offset: { type: 'number', description: '1-based first line to return. Defaults to 1.' },
        limit: { type: 'number', description: 'Maximum number of lines to return. Defaults to 2000.' },
      },
      required: ['file_path'],
    },
    source: 'dsh-sdk',
    async execute(args: JsonObject): Promise<string> {
      const filePath = toolArgString(args, 'file_path')!;
      const absolute = resolveInWorkspace(workspace, filePath);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(absolute);
      } catch {
        throw new Error(`cannot read "${filePath}": not found`);
      }
      if (!stat.isFile()) throw new Error(`cannot read "${filePath}": not a regular file`);
      const content = fs.readFileSync(absolute, 'utf8');
      const lines = content.split(/\r?\n/);
      const offset = Math.max(1, Math.floor(toolArgNumber(args, 'offset', 1) ?? 1));
      const limit = Math.min(MAX_READ_LINES, Math.max(1, Math.floor(toolArgNumber(args, 'limit', MAX_READ_LINES) ?? MAX_READ_LINES)));
      if (offset > lines.length) throw new Error(`offset ${offset} is out of range for "${filePath}" (${lines.length} lines)`);
      const selected: string[] = [];
      let bytes = 0;
      let lastLine = offset - 1;
      for (let i = offset - 1; i < lines.length && selected.length < limit; i += 1) {
        let line = lines[i];
        if (line.length > MAX_LINE_LENGTH) line = `${line.slice(0, MAX_LINE_LENGTH)}... (line truncated to ${MAX_LINE_LENGTH} chars)`;
        const rendered = `${i + 1}: ${line}`;
        if (bytes + Buffer.byteLength(rendered, 'utf8') + 1 > MAX_READ_BYTES) break;
        selected.push(rendered);
        bytes += Buffer.byteLength(rendered, 'utf8') + 1;
        lastLine = i + 1;
      }
      const footer = lastLine < lines.length
        ? `(Showing lines ${offset}-${lastLine} of ${lines.length}. Use offset=${lastLine + 1} to continue.)`
        : `(End of file - total ${lines.length} lines)`;
      return `<path>${absolute}</path>\n<type>file</type>\n<content>\n${selected.join('\n')}\n\n${footer}\n</content>`;
    },
  };
}

function writeTool(workspace: string): AgentToolDefinition {
  return {
    name: 'write',
    description:
      'Create or fully replace a UTF-8 text file inside the agent workspace. Read an existing file before overwriting it.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to write, resolved inside the agent workspace. Provide file_path before content.' },
        content: { type: 'string', description: 'Full UTF-8 text content to write.' },
      },
      required: ['file_path', 'content'],
    },
    source: 'dsh-sdk',
    async execute(args: JsonObject): Promise<string> {
      const filePath = toolArgString(args, 'file_path')!;
      const content = toolArgString(args, 'content')!;
      const absolute = resolveInWorkspace(workspace, filePath);
      const existed = fs.existsSync(absolute);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content, 'utf8');
      return `<path>${absolute}</path>\n<type>file</type>\n<content>\n${existed ? 'Updated file' : 'Created file'}\n</content>`;
    },
  };
}

function editTool(workspace: string): AgentToolDefinition {
  return {
    name: 'edit',
    description: 'Edit an existing UTF-8 text file by replacing literal text inside the agent workspace.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to edit, resolved inside the agent workspace. Provide file_path before old_string and new_string.' },
        old_string: { type: 'string', description: 'Literal text to replace.' },
        new_string: { type: 'string', description: 'Literal replacement text. Use an empty string to delete the match.' },
        replace_all: { type: 'boolean', description: 'Replace all matches. Defaults to false; when false, old_string must appear exactly once.' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
    source: 'dsh-sdk',
    async execute(args: JsonObject): Promise<string> {
      const filePath = toolArgString(args, 'file_path')!;
      const oldString = toolArgString(args, 'old_string')!;
      const newString = toolArgString(args, 'new_string')!;
      if (!oldString) throw new Error('old_string must be a non-empty string');
      if (oldString === newString) throw new Error('old_string and new_string must differ');
      const absolute = resolveInWorkspace(workspace, filePath);
      let content: string;
      try {
        content = fs.readFileSync(absolute, 'utf8');
      } catch {
        throw new Error(`cannot edit "${filePath}": not found`);
      }
      const count = content.split(oldString).length - 1;
      if (count === 0) throw new Error(`old_string not found in "${filePath}"`);
      const replaceAll = toolArgBoolean(args, 'replace_all', false);
      if (!replaceAll && count > 1) throw new Error(`old_string appears ${count} times in "${filePath}"; provide more context or set replace_all=true`);
      const updated = replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, () => newString);
      fs.writeFileSync(absolute, updated, 'utf8');
      return replaceAll
        ? `The file ${absolute} has been updated. All occurrences were successfully replaced.`
        : `The file ${absolute} has been updated successfully.`;
    },
  };
}

function globTool(workspace: string): AgentToolDefinition {
  return {
    name: 'glob',
    description:
      'Find files, not directories, whose paths match a glob pattern inside the agent workspace. Returns up to 100 paths in modification-time order.',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description:
            'Glob pattern to match file paths against (e.g. "**/*.ts", "src/**/*.test.js"). A pattern with no "/" matches the basename at any depth.',
        },
        path: { type: 'string', description: 'Directory to search in. Defaults to the agent workspace; relative paths resolve against it.' },
      },
      required: ['pattern'],
    },
    source: 'dsh-sdk',
    async execute(args: JsonObject): Promise<string> {
      const pattern = toolArgString(args, 'pattern')!;
      const rawPath = toolArgString(args, 'path', false) || '.';
      const root = resolveInWorkspace(workspace, rawPath);
      const files = walkFiles(root);
      const matched: Array<{ file: string; relative: string; mtime: number }> = [];
      for (const file of files) {
        const relative = displayPath(workspace, file);
        if (!matchesPattern(relative, pattern)) continue;
        let mtime = 0;
        try {
          mtime = fs.statSync(file).mtimeMs;
        } catch {
          // 忽略运行期间被删除的文件
        }
        matched.push({ file, relative, mtime });
      }
      matched.sort((a, b) => b.mtime - a.mtime || a.relative.localeCompare(b.relative));
      const shown = matched.slice(0, 100);
      if (shown.length === 0) return '(no matches)';
      const lines = shown.map((item) => item.relative);
      if (matched.length > shown.length) lines.push(`(Showing 100 of ${matched.length} matches)`);
      return truncateText(lines.join('\n'), 20_000);
    },
  };
}

function grepTool(workspace: string): AgentToolDefinition {
  return {
    name: 'grep',
    description: 'Search UTF-8 file contents with a regular expression inside the agent workspace. Returns matching lines with line numbers.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression to search for.' },
        path: { type: 'string', description: 'File or directory to search. Defaults to the agent workspace.' },
        include: { type: 'string', description: 'One glob filter for which files to search (e.g. "*.ts", "*.{js,jsx}").' },
      },
      required: ['pattern'],
    },
    source: 'dsh-sdk',
    async execute(args: JsonObject): Promise<string> {
      const pattern = toolArgString(args, 'pattern')!;
      let regex: RegExp;
      try {
        regex = new RegExp(pattern);
      } catch (error) {
        throw new Error(`无效正则表达式：${(error as Error).message}`);
      }
      const rawPath = toolArgString(args, 'path', false) || '.';
      const include = toolArgString(args, 'include', false);
      const target = resolveInWorkspace(workspace, rawPath);
      let files: string[];
      if (!fs.existsSync(target)) throw new Error(`cannot search "${rawPath}": not found`);
      if (fs.statSync(target).isFile()) files = [target];
      else files = walkFiles(target);
      const matches: string[] = [];
      const maxMatches = 120;
      for (const file of files) {
        if (matches.length >= maxMatches) break;
        const relative = displayPath(workspace, file);
        if (include && !matchesPattern(relative, include)) continue;
        let buffer: Buffer;
        try {
          if (fs.statSync(file).size > 1_048_576) continue;
          buffer = fs.readFileSync(file);
        } catch {
          continue;
        }
        if (buffer.subarray(0, 4096).includes(0)) continue;
        const lines = buffer.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
          if (!regex.test(lines[i])) continue;
          matches.push(`${relative}:${i + 1}:${truncateText(lines[i], 400)}`);
        }
      }
      if (matches.length === 0) return '(no matches)';
      return truncateText(matches.join('\n'), 30_000);
    },
  };
}

function bashTool(workspace: string): AgentToolDefinition {
  return {
    name: 'bash',
    description:
      'Execute a bash command (bash -c) inside the agent workspace and return stdout/stderr. Each call runs in a fresh shell; prefer workdir over cd. Before any delete or move, verify the resolved absolute path.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Clear, concise description of what this command does in active voice, 5-10 words.' },
        command: { type: 'string', description: 'The bash command to execute.' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default 15000, max 60000).' },
        workdir: { type: 'string', description: 'Working directory inside the agent workspace. Defaults to the workspace root.' },
      },
      required: ['description', 'command'],
    },
    source: 'dsh-sdk',
    async execute(args: JsonObject, _context: AgentToolContext): Promise<string> {
      const description = toolArgString(args, 'description')!;
      if (!description.trim()) throw new Error('description must be a non-empty string');
      const command = toolArgString(args, 'command')!;
      if (!command.trim()) throw new Error('command must be a non-empty string');
      const workdir = resolveInWorkspace(workspace, toolArgString(args, 'workdir', false) || '.');
      const timeout = Math.min(60_000, Math.max(100, Math.floor(toolArgNumber(args, 'timeoutMs', 15_000) ?? 15_000)));
      const result = await new Promise<{ stdout: string; stderr: string; error?: NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null }; code: number | null }>((resolve) => {
        execFile(
          'bash',
          ['-c', command],
          { cwd: workdir, timeout, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
          (error, stdout, stderr) => {
            const err = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null }) | null;
            resolve({
              stdout: String(stdout ?? ''),
              stderr: String(stderr ?? ''),
              error: err ?? undefined,
              code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
            });
          },
        );
      });
      let text = result.stdout;
      if (result.stderr) text += `${text ? '\n' : ''}[stderr]\n${result.stderr}`;
      if (result.error?.killed) text += `\n[timed out after ${timeout}ms]`;
      else if (result.error && typeof result.error.code !== 'number') text += `\n[error: ${result.error.message}]`;
      text += `\n[exit code: ${result.code ?? 'null'}]`;
      return truncateText(text || '(no output)', 60_000);
    },
  };
}

function webFetchTool(): AgentToolDefinition {
  return {
    name: 'web_fetch',
    description: 'Fetch the content of a specific HTTP(S) URL and return it decoded to text (bounded, HTML reduced to readable text).',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The HTTP(S) URL to fetch.' },
      },
      required: ['url'],
    },
    source: 'dsh-sdk',
    async execute(args: JsonObject): Promise<string> {
      const rawUrl = toolArgString(args, 'url')!;
      let url: URL;
      try {
        url = new URL(rawUrl);
      } catch {
        throw new Error(`无效 URL：${rawUrl}`);
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('web_fetch 只支持 http(s) URL');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const response = await fetch(url, {
          signal: controller.signal,
          redirect: 'follow',
          headers: { 'user-agent': 'wx-bridge-agent/0.1' },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
        const contentType = response.headers.get('content-type') || '';
        const raw = (await response.text()).slice(0, 400_000);
        if (!contentType.includes('html') && !/<[a-z][\s\S]*>/i.test(raw.slice(0, 2000))) {
          return truncateText(raw, 12_000);
        }
        const text = raw
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/\s+/g, ' ')
          .trim();
        return truncateText(text, 12_000);
      } catch (error) {
        if ((error as Error).name === 'AbortError') throw new Error('web_fetch 超时（15s）');
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** 参考 DSH SDK 的工具定义复刻：read / write / edit / glob / grep / bash / web_fetch。 */
export function createDshTools(workspace: string): AgentToolDefinition[] {
  return [
    readTool(workspace),
    writeTool(workspace),
    editTool(workspace),
    globTool(workspace),
    grepTool(workspace),
    bashTool(workspace),
    webFetchTool(),
  ];
}
