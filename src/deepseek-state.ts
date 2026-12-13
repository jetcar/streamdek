import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { deepseekDirectory } from './platform.js';
import type { ThreadRecord } from './types.js';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function nonEmpty(value: unknown): string | undefined {
  const text = value == null ? '' : String(value).trim();
  return text || undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  if (value == null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function folderName(cwd: string | undefined): string | undefined {
  const clean = cwd?.replace(/[\\/]+$/, '');
  const folder = clean?.split(/[\\/]/).at(-1);
  return folder && !/^[A-Za-z]:$/.test(folder) ? folder : undefined;
}

interface ProjCacheDoc {
  record?: {
    identity?: {
      createdAt?: number;
      cwd?: string;
    };
    rows?: {
      workingDirectory?: { val?: string };
      title?: { val?: string };
      titleInput?: { val?: { first?: { text?: string } } };
      turnBoundary?: { val?: { openTurnStartSeq?: number | null; lastTurn?: number } };
      approvalState?: { val?: { turnOpen?: boolean } };
      sessionStats?: { val?: { turns?: number; openStep?: unknown } };
      turnOutline?: { val?: { turns?: Array<{ prompt?: string; response?: string }> } };
      userQuestions?: { val?: { questions?: { active?: unknown[] } } };
      goal?: { val?: { failure?: unknown } };
      timeContext?: { val?: { lastMessageTime?: number } };
      sessionListMetadata?: { val?: { blank?: boolean; lastPromptAt?: number } };
    };
  };
}

export function parseDeepSeekProjCache(
  content: string,
  id: string,
  fallbackUpdatedAt: number,
): ThreadRecord | undefined {
  let doc: ProjCacheDoc;
  try {
    doc = JSON.parse(content) as ProjCacheDoc;
  } catch {
    return undefined;
  }

  const rows = doc.record?.rows;
  const identity = doc.record?.identity;
  if (!rows && !identity) return undefined;

  const activeQuestions = rows?.userQuestions?.val?.questions?.active;
  const hasQuestions = Array.isArray(activeQuestions) && activeQuestions.length > 0;
  const openTurn = rows?.turnBoundary?.val?.openTurnStartSeq != null
    || rows?.approvalState?.val?.turnOpen === true
    || rows?.sessionStats?.val?.openStep != null;
  const outlineTurns = Array.isArray(rows?.turnOutline?.val?.turns) ? rows.turnOutline.val.turns : [];
  const turnsCount = Math.max(
    Number(rows?.turnBoundary?.val?.lastTurn ?? 0),
    Number(rows?.sessionStats?.val?.turns ?? 0),
    outlineTurns.length,
  );
  const blank = rows?.sessionListMetadata?.val?.blank === true;
  if (blank && turnsCount === 0 && !openTurn && !hasQuestions) return undefined;

  let turnStatus: string | undefined;
  if (hasQuestions || openTurn) {
    turnStatus = 'inProgress';
  } else if (rows?.goal?.val?.failure != null) {
    turnStatus = 'failed';
  } else if (turnsCount > 0) {
    turnStatus = 'completed';
  }

  const cwd = nonEmpty(rows?.workingDirectory?.val) ?? nonEmpty(identity?.cwd);
  const folder = folderName(cwd);
  const titleText = nonEmpty(rows?.title?.val);
  const firstPrompt = nonEmpty(rows?.titleInput?.val?.first?.text);
  const lastTurn = outlineTurns.at(-1);
  const subtitle = titleText ?? nonEmpty(lastTurn?.response) ?? firstPrompt;

  const updatedAt = numberOrUndefined(rows?.timeContext?.val?.lastMessageTime)
    ?? numberOrUndefined(rows?.sessionListMetadata?.val?.lastPromptAt)
    ?? numberOrUndefined(identity?.createdAt)
    ?? fallbackUpdatedAt;

  return {
    id,
    title: folder ?? titleText ?? id,
    subtitle: folder ? subtitle : subtitle !== titleText ? subtitle : firstPrompt,
    updatedAt,
    turnStatus,
    hasQuestions,
    provider: 'deepseek',
  };
}

export function decompressZstdFrames(buffer: Buffer): string {
  const offsets: number[] = [];
  let pos = 0;
  while ((pos = buffer.indexOf(ZSTD_MAGIC, pos)) !== -1) {
    offsets.push(pos);
    pos += ZSTD_MAGIC.length;
  }
  if (offsets.length === 0) return '';
  const chunks: string[] = [];
  for (let index = 0; index < offsets.length; index += 1) {
    const slice = buffer.subarray(offsets[index], offsets[index + 1] ?? buffer.length);
    try {
      chunks.push(zstdDecompressSync(slice).toString('utf8'));
    } catch {
      // Skip partial or corrupt trailing frames while the app is writing.
    }
  }
  return chunks.join('\n');
}

interface DshEvent {
  type?: string;
  id?: string;
  cwd?: string;
  time?: number;
  createdAt?: number;
  data?: {
    title?: string;
    name?: string;
    reason?: { kind?: string };
    content?: Array<{ type?: string; text?: string }>;
    message?: { content?: Array<{ type?: string; text?: string }> };
  };
}

export function parseDeepSeekSessionLog(
  content: string,
  fallbackId: string,
  fallbackUpdatedAt: number,
): ThreadRecord | undefined {
  let id = fallbackId;
  let cwd: string | undefined;
  let titleText: string | undefined;
  let firstPrompt: string | undefined;
  let turnStatus: string | undefined;
  let hasQuestions = false;
  let lastTime = 0;
  let sawConversation = false;

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: DshEvent;
    try {
      event = JSON.parse(line) as DshEvent;
    } catch {
      continue;
    }

    if (typeof event.time === 'number' && event.time > lastTime) lastTime = event.time;
    if (event.type === 'session') {
      if (nonEmpty(event.id)) id = nonEmpty(event.id)!;
      if (nonEmpty(event.cwd)) cwd = nonEmpty(event.cwd);
      if (typeof event.createdAt === 'number' && event.createdAt > lastTime) lastTime = event.createdAt;
      continue;
    }
    if (event.type === 'session/title') {
      titleText = nonEmpty(event.data?.title) ?? titleText;
      continue;
    }
    if (event.type === 'user/message') {
      sawConversation = true;
      turnStatus = 'inProgress';
      hasQuestions = false;
      const text = event.data?.content?.filter((b) => b.type === 'text').map((b) => b.text).join(' ');
      firstPrompt ??= nonEmpty(text);
      continue;
    }
    if (event.type === 'turn/start') {
      sawConversation = true;
      turnStatus = 'inProgress';
      hasQuestions = false;
      continue;
    }
    if (event.type === 'tool/call') {
      const toolName = (nonEmpty(event.data?.name) ?? '').toLowerCase();
      if (toolName.includes('question') || toolName.includes('ask_user')) {
        turnStatus = 'inProgress';
        hasQuestions = true;
      }
      continue;
    }
    if (event.type === 'tool/result') {
      hasQuestions = false;
      continue;
    }
    if (event.type === 'turn/end') {
      sawConversation = true;
      hasQuestions = false;
      const kind = (nonEmpty(event.data?.reason?.kind) ?? '').toLowerCase();
      if (kind === 'failed' || kind === 'error') turnStatus = 'failed';
      else if (kind === 'interrupted' || kind === 'cancelled' || kind === 'aborted') turnStatus = 'interrupted';
      else turnStatus = 'completed';
    }
  }

  if (!sawConversation) return undefined;
  const folder = folderName(cwd);
  return {
    id,
    title: folder ?? titleText ?? id,
    subtitle: folder ? (titleText ?? firstPrompt) : firstPrompt,
    updatedAt: lastTime || fallbackUpdatedAt,
    turnStatus,
    hasQuestions,
    provider: 'deepseek',
  };
}

function archivedSessionIds(root: string): Set<string> {
  const workspacePath = join(root, 'storages', 'workspace.json');
  if (!existsSync(workspacePath)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(workspacePath, 'utf8')) as {
      global?: { archivedSessionIds?: unknown };
    };
    const ids = parsed.global?.archivedSessionIds;
    return new Set(Array.isArray(ids) ? ids.filter((item): item is string => typeof item === 'string') : []);
  } catch {
    return new Set();
  }
}

function zstdSessionFiles(root: string): Map<string, string> {
  const sessionsRoot = join(root, 'sessions');
  const found = new Map<string, string>();
  if (!existsSync(sessionsRoot)) return found;
  for (const workspace of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = join(sessionsRoot, workspace.name);
    for (const session of readdirSync(workspaceDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const candidate = join(workspaceDir, session.name, 'session.v4.jsonl.zstd');
      if (existsSync(candidate)) found.set(session.name, candidate);
    }
  }
  return found;
}

export class DeepSeekStateReader {
  private readonly cache = new Map<string, { signature: string; record?: ThreadRecord }>();

  constructor(readonly root = deepseekDirectory()) {}

  read(updatedAfter = 0): ThreadRecord[] {
    if (!existsSync(this.root)) return [];
    const archived = archivedSessionIds(this.root);
    const records = new Map<string, { mtimeMs: number; record: ThreadRecord }>();

    const projDir = join(this.root, 'storages', 'session_projcache', 'sessions');
    if (existsSync(projDir)) {
      for (const entry of readdirSync(projDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const id = basename(entry.name, '.json');
        if (archived.has(id)) continue;
        const path = join(projDir, entry.name);
        const stat = statSync(path);
        const signature = `${stat.size}:${stat.mtimeMs}`;
        const cached = this.cache.get(path);
        let record: ThreadRecord | undefined;
        if (cached?.signature === signature) {
          record = cached.record;
        } else {
          record = parseDeepSeekProjCache(readFileSync(path, 'utf8'), id, stat.mtimeMs);
          this.cache.set(path, { signature, record });
        }
        if (record) records.set(id, { mtimeMs: stat.mtimeMs, record });
      }
    }

    for (const [id, path] of zstdSessionFiles(this.root)) {
      if (archived.has(id)) continue;
      const stat = statSync(path);
      const existing = records.get(id);
      if (existing && stat.mtimeMs <= existing.mtimeMs + 1_000) continue;
      if (stat.mtimeMs < updatedAfter) continue;
      const signature = `${stat.size}:${stat.mtimeMs}`;
      const cached = this.cache.get(path);
      let record: ThreadRecord | undefined;
      if (cached?.signature === signature) {
        record = cached.record;
      } else {
        const text = decompressZstdFrames(readFileSync(path));
        record = parseDeepSeekSessionLog(text, id, stat.mtimeMs);
        this.cache.set(path, { signature, record });
      }
      if (record) records.set(id, { mtimeMs: stat.mtimeMs, record });
    }

    return [...records.values()]
      .map((item) => item.record)
      .filter((record) => record.updatedAt >= updatedAfter);
  }
}
