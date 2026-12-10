import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { antigravityDirectory } from './platform.js';
import type { ThreadRecord } from './types.js';

interface SqlRow {
  [key: string]: unknown;
}

function nonEmpty(value: unknown): string | undefined {
  const text = value == null ? '' : String(value).trim();
  return text || undefined;
}

export function parseAntigravityTime(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1_000;
  }
  const text = nonEmpty(value);
  if (!text) return 0;
  const normalized = text.includes('T') ? text : text.replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function workspaceFolderFromUris(rawUris: unknown): string | undefined {
  const text = nonEmpty(rawUris);
  if (!text) return undefined;
  let uris: unknown;
  try {
    uris = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(uris)) return undefined;
  for (const item of uris) {
    const uri = nonEmpty(item);
    if (!uri) continue;
    let pathText = uri;
    try {
      const parsed = new URL(uri);
      pathText = decodeURIComponent(parsed.pathname);
    } catch {
      // Fall back to treating the entry as a plain path.
    }
    const trimmed = pathText.replace(/[\\/]+$/, '');
    const folder = trimmed.split(/[\\/]/).at(-1);
    if (folder && !/^[A-Za-z]:$/.test(folder)) return folder;
  }
  return undefined;
}

export function mapAntigravityStatus(row: {
  status?: unknown;
  not_fully_idle?: unknown;
  killed?: unknown;
  step_count?: unknown;
}): Pick<ThreadRecord, 'turnStatus' | 'hasQuestions'> {
  const status = (nonEmpty(row.status) ?? '').toUpperCase();
  const notFullyIdle = Boolean(Number(row.not_fully_idle ?? 0));
  const killed = Boolean(Number(row.killed ?? 0));
  const stepCount = Number(row.step_count ?? 0);

  if (status.includes('WAITING') || status.includes('ASKING')) {
    return { turnStatus: 'inProgress', hasQuestions: true };
  }
  if (status.includes('RUNNING') || status.includes('QUEUED')) {
    return { turnStatus: 'inProgress', hasQuestions: false };
  }
  if (status.includes('ERROR') || status.includes('FAIL')) {
    return { turnStatus: 'failed', hasQuestions: false };
  }
  if (killed || status.includes('CANCEL')) {
    return { turnStatus: 'interrupted', hasQuestions: false };
  }
  if (notFullyIdle) {
    return { turnStatus: 'inProgress', hasQuestions: false };
  }
  if (status.includes('IDLE') && stepCount > 0) {
    return { turnStatus: 'completed', hasQuestions: false };
  }
  return { turnStatus: undefined, hasQuestions: false };
}

function readConversations(dbPath: string, updatedAfter: number): ThreadRecord[] {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
  try {
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time,
             workspace_uris, status, parent_conversation_id, nesting_depth,
             not_fully_idle, killed
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
      LIMIT 200
    `).all() as SqlRow[];

    const byId = new Map<string, {
      id: string;
      parentId?: string;
      nestingDepth: number;
      record: ThreadRecord;
    }>();

    for (const row of rows) {
      const id = nonEmpty(row.conversation_id);
      if (!id) continue;
      const folder = workspaceFolderFromUris(row.workspace_uris);
      const summary = nonEmpty(row.title) ?? nonEmpty(row.preview);
      const updatedAt = parseAntigravityTime(row.last_modified_time);
      const { turnStatus, hasQuestions } = mapAntigravityStatus(row);
      byId.set(id, {
        id,
        parentId: nonEmpty(row.parent_conversation_id),
        nestingDepth: Number(row.nesting_depth ?? 0),
        record: {
          id,
          title: folder ?? summary ?? 'Untitled task',
          subtitle: folder ? summary : nonEmpty(row.preview) !== summary ? nonEmpty(row.preview) : undefined,
          updatedAt,
          turnStatus,
          hasQuestions,
          provider: 'antigravity',
        },
      });
    }

    const groups = new Map<string, ThreadRecord[]>();
    const roots: ThreadRecord[] = [];

    for (const entry of byId.values()) {
      if (!entry.parentId && entry.nestingDepth === 0) {
        roots.push(entry.record);
        if (!groups.has(entry.id)) groups.set(entry.id, [entry.record]);
        continue;
      }

      let current = entry;
      const visited = new Set([entry.id]);
      while (current.parentId) {
        const parent = byId.get(current.parentId);
        if (!parent || visited.has(parent.id)) break;
        visited.add(parent.id);
        current = parent;
      }
      if (current.id !== entry.id && !current.parentId && current.nestingDepth === 0) {
        const members = groups.get(current.id) ?? [current.record];
        members.push(entry.record);
        groups.set(current.id, members);
      }
    }

    return roots
      .map((root) => {
        const members = groups.get(root.id);
        if (!members || members.length === 1) return root;
        const asking = members.some((m) => m.turnStatus === 'inProgress' && m.hasQuestions);
        const running = members.some((m) => m.turnStatus === 'inProgress');
        const updatedAt = Math.max(...members.map((m) => m.updatedAt));
        if (asking) return { ...root, turnStatus: 'inProgress', hasQuestions: true, updatedAt };
        if (running) return { ...root, turnStatus: 'inProgress', hasQuestions: false, updatedAt };
        return { ...root, updatedAt };
      })
      .filter((record) => record.updatedAt >= updatedAfter);
  } finally {
    db.close();
  }
}

export class AntigravityStateReader {
  readonly dbPath: string;

  constructor(root = antigravityDirectory()) {
    this.dbPath = join(root, 'conversation_summaries.db');
  }

  read(updatedAfter = 0): ThreadRecord[] {
    return readConversations(this.dbPath, updatedAfter);
  }
}
