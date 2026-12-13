import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { opencodeDirectory } from './platform.js';
import type { ThreadRecord } from './types.js';

interface SqlRow {
  [key: string]: unknown;
}

function nonEmpty(value: unknown): string | undefined {
  const text = value == null ? '' : String(value).trim();
  return text || undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  if (value == null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function folderName(directory: unknown): string | undefined {
  const clean = nonEmpty(directory)?.replace(/[\\/]+$/, '');
  const folder = clean?.split(/[\\/]/).at(-1);
  return folder && !/^[A-Za-z]:$/.test(folder) ? folder : undefined;
}

export function mapOpencodeStatus(row: {
  time_busy?: unknown;
  time_idle?: unknown;
  idle_outcome?: unknown;
  hasActiveQuestion?: boolean;
}): Pick<ThreadRecord, 'turnStatus' | 'hasQuestions'> {
  if (row.hasActiveQuestion) {
    return { turnStatus: 'inProgress', hasQuestions: true };
  }
  const timeBusy = numberOrUndefined(row.time_busy);
  const timeIdle = numberOrUndefined(row.time_idle);
  if (timeBusy != null && (timeIdle == null || timeBusy > timeIdle)) {
    return { turnStatus: 'inProgress', hasQuestions: false };
  }
  const outcome = (nonEmpty(row.idle_outcome) ?? '').toLowerCase();
  if (outcome === 'failed' || outcome === 'error') {
    return { turnStatus: 'failed', hasQuestions: false };
  }
  if (outcome === 'succeeded') {
    return { turnStatus: 'completed', hasQuestions: false };
  }
  if (outcome === 'interrupted' || outcome === 'cancelled' || outcome === 'aborted') {
    return { turnStatus: 'interrupted', hasQuestions: false };
  }
  return { turnStatus: undefined, hasQuestions: false };
}

function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as SqlRow | undefined;
  return row != null;
}

function activeQuestionSessions(db: DatabaseSync): Set<string> {
  if (!hasTable(db, 'session_part')) return new Set();
  const rows = db.prepare(`
    SELECT DISTINCT session_id
    FROM session_part
    WHERE type = 'tool'
      AND json_extract(data, '$.name') = 'question'
      AND json_extract(data, '$.state.status') IN ('pending', 'running')
  `).all() as SqlRow[];
  return new Set(rows.map((row) => String(row.session_id)));
}

function readSessions(dbPath: string, updatedAfter: number): ThreadRecord[] {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
  try {
    if (!hasTable(db, 'session_v2')) return [];
    const askingIds = activeQuestionSessions(db);
    const rows = db.prepare(`
      SELECT id, parent_id, directory, title, time_updated, time_idle, time_busy, idle_outcome
      FROM session_v2
      WHERE time_archived IS NULL
      ORDER BY time_updated DESC
      LIMIT 200
    `).all() as SqlRow[];

    const byId = new Map<string, { id: string; parentId?: string; record: ThreadRecord }>();
    for (const row of rows) {
      const id = nonEmpty(row.id);
      if (!id) continue;
      const folder = folderName(row.directory);
      const sessionTitle = nonEmpty(row.title);
      const updatedAt = Math.max(
        numberOrUndefined(row.time_updated) ?? 0,
        numberOrUndefined(row.time_idle) ?? 0,
        numberOrUndefined(row.time_busy) ?? 0,
      );
      const { turnStatus, hasQuestions } = mapOpencodeStatus({
        time_busy: row.time_busy,
        time_idle: row.time_idle,
        idle_outcome: row.idle_outcome,
        hasActiveQuestion: askingIds.has(id),
      });
      byId.set(id, {
        id,
        parentId: nonEmpty(row.parent_id),
        record: {
          id,
          title: folder ?? sessionTitle ?? 'Untitled task',
          subtitle: folder ? sessionTitle : undefined,
          updatedAt,
          turnStatus,
          hasQuestions,
          provider: 'opencode',
        },
      });
    }

    const groups = new Map<string, ThreadRecord[]>();
    const roots: ThreadRecord[] = [];

    for (const entry of byId.values()) {
      if (!entry.parentId) {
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
      if (current.id !== entry.id && !current.parentId) {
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

export class OpenCodeStateReader {
  readonly dbPath: string;

  constructor(root = opencodeDirectory()) {
    this.dbPath = join(root, 'opencode.db');
  }

  read(updatedAfter = 0): ThreadRecord[] {
    return readSessions(this.dbPath, updatedAfter);
  }
}
