import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentToolDefinition, AgentToolContext, JsonObject } from './types.js';
import { toolArgBoolean, toolArgNumber, toolArgString, truncateText } from './types.js';

const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 51_200;
const MAX_LINE_LENGTH = 2000;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

function workspaceRoot(workspace: string): string {
  const root = path.resolve(workspace);
  try {
    return fs.realpathSync(root);
  } catch {
    return root;
  }
}

function resolveInWorkspace(workspace: string, rawPath: string): string {
  const root = workspaceRoot(workspace);
  const resolved = path.resolve(root, rawPath || '.');
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径超出 Agent 工作目录（${root}）：${rawPath}`);
  }
  // 不允许任何路径段经过符号链接，防止链接指向工作区外绕过词法校验。
  let cursor = root;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      if (fs.lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`路径不能经过符号链接：${rawPath}`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('路径不能经过符号链接')) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw new Error(`无法访问路径 "${rawPath}"：${(error as Error).message}`);
    }
  }
  return resolved;
}

function displayPath(workspace: string, absolute: string): string {
  return path.relative(workspaceRoot(workspace), absolute) || '.';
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
      'Read a UTF-8 text file inside the agent workspace and return numbered lines. Use offset and limit to page through long files.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File path inside the agent workspace (relative paths resolve from the workspace root).' },
        offset: { type: 'number', description: '1-based line to start reading. Defaults to 1.' },
        limit: { type: 'number', description: 'Maximum lines to return. Defaults to 2000.' },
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
      'Create or fully replace a UTF-8 text file inside the agent workspace. Read an existing file first; use edit for targeted changes.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File path inside the agent workspace.' },
        content: { type: 'string', description: 'Complete UTF-8 file content.' },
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
    description: 'Replace literal text in an existing UTF-8 file inside the agent workspace. By default old_string must match exactly once.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File path inside the agent workspace.' },
        old_string: { type: 'string', description: 'Exact text to replace.' },
        new_string: { type: 'string', description: 'Replacement text; use an empty string to delete the match.' },
        replace_all: { type: 'boolean', description: 'Replace every match instead of requiring exactly one. Defaults to false.' },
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

interface PatchHunk {
  header: string;
  oldLines: string[];
  newLines: string[];
}

interface PatchOperation {
  kind: 'add' | 'update' | 'delete';
  path: string;
  moveTo?: string;
  addLines?: string[];
  hunks?: PatchHunk[];
}

function parseApplyPatch(input: string): PatchOperation[] {
  const lines = input.replace(/\r\n/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') index += 1;
  if (lines[index] !== '*** Begin Patch') throw new Error('patch 必须以 *** Begin Patch 开头');
  index += 1;
  const operations: PatchOperation[] = [];
  let ended = false;
  while (index < lines.length) {
    const line = lines[index];
    if (line === '*** End Patch') {
      ended = true;
      index += 1;
      break;
    }
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    const add = /^\*\*\* Add File: (.+)$/.exec(line);
    const update = /^\*\*\* Update File: (.+)$/.exec(line);
    const remove = /^\*\*\* Delete File: (.+)$/.exec(line);
    if (add) {
      index += 1;
      const addLines: string[] = [];
      while (index < lines.length && !lines[index].startsWith('*** ')) {
        if (!lines[index].startsWith('+')) throw new Error(`Add File ${add[1].trim()} 的每一行都必须以 + 开头`);
        addLines.push(lines[index].slice(1));
        index += 1;
      }
      operations.push({ kind: 'add', path: add[1].trim(), addLines });
      continue;
    }
    if (remove) {
      operations.push({ kind: 'delete', path: remove[1].trim() });
      index += 1;
      continue;
    }
    if (update) {
      const op: PatchOperation = { kind: 'update', path: update[1].trim(), hunks: [] };
      index += 1;
      if (lines[index]?.startsWith('*** Move to: ')) {
        op.moveTo = lines[index].slice('*** Move to: '.length).trim();
        index += 1;
      }
      while (index < lines.length && !lines[index].startsWith('*** ')) {
        let header = '';
        if (lines[index].startsWith('@@')) {
          header = lines[index];
          index += 1;
        }
        const oldLines: string[] = [];
        const newLines: string[] = [];
        while (index < lines.length && !lines[index].startsWith('*** ') && !lines[index].startsWith('@@')) {
          const directive = lines[index];
          if (directive.startsWith(' ')) {
            oldLines.push(directive.slice(1));
            newLines.push(directive.slice(1));
          } else if (directive.startsWith('-')) {
            oldLines.push(directive.slice(1));
          } else if (directive.startsWith('+')) {
            newLines.push(directive.slice(1));
          } else if (directive === '') {
            index += 1;
            break;
          } else {
            throw new Error(`Update File ${op.path} 包含无法识别的行：${directive}`);
          }
          index += 1;
        }
        if (oldLines.length > 0 || newLines.length > 0 || header) {
          if (oldLines.length === 0) throw new Error(`Update File ${op.path} 的 hunk 至少需要一行上下文或 - 行`);
          op.hunks!.push({ header, oldLines, newLines });
        }
      }
      operations.push(op);
      continue;
    }
    throw new Error(`无法识别的 patch 行：${line}`);
  }
  if (!ended) throw new Error('patch 缺少 *** End Patch');
  if (lines.slice(index).some((line) => line.trim() !== '')) throw new Error('*** End Patch 之后不能有内容');
  if (operations.length === 0) throw new Error('patch 没有任何文件操作');
  return operations;
}

function applyHunks(filePath: string, original: string, hunks: PatchHunk[]): string {
  const hadTrailingNewline = original.endsWith('\n');
  const lines = original.split('\n');
  if (hadTrailingNewline) lines.pop();
  for (const hunk of hunks) {
    let matchIndex = -1;
    let matches = 0;
    for (let i = 0; i + hunk.oldLines.length <= lines.length; i += 1) {
      let equal = true;
      for (let j = 0; j < hunk.oldLines.length; j += 1) {
        if (lines[i + j] !== hunk.oldLines[j]) {
          equal = false;
          break;
        }
      }
      if (equal) {
        matches += 1;
        matchIndex = i;
      }
    }
    if (matches === 0) throw new Error(`patch hunk 不匹配 ${filePath}${hunk.header ? `（${hunk.header}）` : ''}`);
    if (matches > 1) throw new Error(`patch hunk 在 ${filePath} 中匹配到 ${matches} 处，请补充上下文`);
    lines.splice(matchIndex, hunk.oldLines.length, ...hunk.newLines);
  }
  const text = lines.join('\n');
  return hadTrailingNewline ? `${text}\n` : text;
}

function applyPatchTool(workspace: string): AgentToolDefinition {
  return {
    name: 'apply_patch',
    description:
      'Apply one patch that can add, update, move, or delete files inside the agent workspace. The patch is validated in memory and applied atomically.',
    parameters: {
      type: 'object',
      properties: {
        input: {
          type: 'string',
          description:
            'Patch wrapped by *** Begin Patch and *** End Patch. Use *** Add File:, *** Update File: (optionally followed by *** Move to:), or *** Delete File:. Prefix added lines with +, removed lines with -, and context lines with a space.',
        },
      },
      required: ['input'],
    },
    source: 'dsh-sdk',
    async execute(args: JsonObject): Promise<string> {
      const input = toolArgString(args, 'input')!;
      const operations = parseApplyPatch(input);
      const states = new Map<string, { exists: boolean; content: string }>();
      const touched = new Set<string>();
      const summary = new Map<string, string>();
      const load = (file: string) => {
        if (!states.has(file)) {
          if (fs.existsSync(file)) {
            if (!fs.statSync(file).isFile()) throw new Error(`不是普通文件：${displayPath(workspace, file)}`);
            states.set(file, { exists: true, content: fs.readFileSync(file, 'utf8') });
          } else {
            states.set(file, { exists: false, content: '' });
          }
        }
        return states.get(file)!;
      };
      const relative = (file: string) => displayPath(workspace, file);
      for (const op of operations) {
        const absolute = resolveInWorkspace(workspace, op.path);
        if (op.kind === 'add') {
          const current = load(absolute);
          if (current.exists) throw new Error(`Add File 目标已存在：${relative(absolute)}`);
          const addLines = op.addLines ?? [];
          states.set(absolute, { exists: true, content: addLines.length > 0 ? `${addLines.join('\n')}\n` : '' });
          touched.add(absolute);
          summary.set(relative(absolute), 'A');
        } else if (op.kind === 'delete') {
          const current = load(absolute);
          if (!current.exists) throw new Error(`Delete File 目标不存在：${relative(absolute)}`);
          states.set(absolute, { exists: false, content: '' });
          touched.add(absolute);
          summary.set(relative(absolute), 'D');
        } else {
          const current = load(absolute);
          if (!current.exists) throw new Error(`Update File 目标不存在：${relative(absolute)}`);
          const updated = applyHunks(relative(absolute), current.content, op.hunks ?? []);
          if (op.moveTo) {
            const destination = resolveInWorkspace(workspace, op.moveTo);
            const target = load(destination);
            if (target.exists) throw new Error(`Move to 目标已存在：${relative(destination)}`);
            states.set(destination, { exists: true, content: updated });
            states.set(absolute, { exists: false, content: '' });
            touched.add(destination);
            touched.add(absolute);
            summary.set(relative(absolute), 'D');
            summary.set(relative(destination), 'M');
          } else {
            states.set(absolute, { exists: true, content: updated });
            touched.add(absolute);
            summary.set(relative(absolute), 'M');
          }
        }
      }
      // 预检全部通过后才落盘
      for (const file of touched) {
        const state = states.get(file)!;
        if (state.exists) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, state.content, 'utf8');
        } else {
          try {
            fs.unlinkSync(file);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      }
      const lines = [...summary.entries()].map(([file, kind]) => `${kind} ${file}`);
      return `Success. Updated the following files:\n${lines.join('\n')}`;
    },
  };
}

function globTool(workspace: string): AgentToolDefinition {
  return {
    name: 'glob',
    description:
      'Find files inside the agent workspace whose paths match a glob pattern. Returns up to 100 paths, newest first.',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description:
            'Glob pattern such as **/*.ts or src/**/*.test.js. Patterns without / match the file name at any depth.',
        },
        path: { type: 'string', description: 'Directory to search, inside the agent workspace. Defaults to the workspace root.' },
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
    description: 'Search UTF-8 text files inside the agent workspace with a regular expression. Returns matching lines with file paths and line numbers.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression to search for.' },
        path: { type: 'string', description: 'File or directory to search. Defaults to the agent workspace.' },
        include: { type: 'string', description: 'Optional glob filter for file names, such as *.ts or *.{js,jsx}.' },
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
      'Run a bash command inside the agent workspace and return stdout, stderr, and the exit code. Prefer read and edit for file changes.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Short description of what the command does, in active voice.' },
        command: { type: 'string', description: 'Bash command to execute.' },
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
    description: 'Fetch an HTTP(S) URL and return decoded text. HTML is reduced to readable text and output is truncated if needed.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'HTTP or HTTPS URL to fetch.' },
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
    applyPatchTool(workspace),
    globTool(workspace),
    grepTool(workspace),
    bashTool(workspace),
    webFetchTool(),
  ];
}
