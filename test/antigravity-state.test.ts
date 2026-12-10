import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AntigravityStateReader,
  mapAntigravityStatus,
  parseAntigravityTime,
  workspaceFolderFromUris,
} from '../src/antigravity-state.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'streamdek-agy-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('antigravity helpers', () => {
  it('parses RFC 3339 timestamps with space separator and fractional seconds', () => {
    const ms = parseAntigravityTime('2026-12-10 14:44:37.2205626+00:00');
    expect(ms).toBe(Date.parse('2026-12-10T14:44:37.220Z'));
  });

  it('extracts decoded folder names from workspace URIs', () => {
    expect(workspaceFolderFromUris('["file:///e%3A/repo/board%20game%20service"]')).toBe('board game service');
    expect(workspaceFolderFromUris('[]')).toBeUndefined();
  });

  it('maps cascade statuses to shared turn states', () => {
    expect(mapAntigravityStatus({ status: 'CASCADE_RUN_STATUS_RUNNING', step_count: 5 })).toEqual({
      turnStatus: 'inProgress',
      hasQuestions: false,
    });
    expect(mapAntigravityStatus({ status: 'CASCADE_RUN_STATUS_WAITING_FOR_USER', step_count: 5 })).toEqual({
      turnStatus: 'inProgress',
      hasQuestions: true,
    });
    expect(mapAntigravityStatus({ status: 'CASCADE_RUN_STATUS_IDLE', step_count: 10 })).toEqual({
      turnStatus: 'completed',
      hasQuestions: false,
    });
    expect(mapAntigravityStatus({ status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 1, step_count: 10 })).toEqual({
      turnStatus: 'inProgress',
      hasQuestions: false,
    });
    expect(mapAntigravityStatus({ status: 'CASCADE_RUN_STATUS_ERROR', step_count: 2 })).toEqual({
      turnStatus: 'failed',
      hasQuestions: false,
    });
  });
});

describe('AntigravityStateReader', () => {
  it('returns an empty list when the database does not exist', () => {
    const reader = new AntigravityStateReader(createTempDir());
    expect(reader.read()).toEqual([]);
  });

  it('reads conversations and folds active subagents into their parent', () => {
    const dir = createTempDir();
    const db = new DatabaseSync(join(dir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0,
        not_fully_idle numeric NOT NULL DEFAULT false,
        killed numeric NOT NULL DEFAULT false
      );
    `);
    db.prepare(`
      INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'conv-root',
      'Add providers',
      'Add providers',
      12,
      '2026-12-10 14:00:00+00:00',
      '["file:///e%3A/repo/streamdek"]',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      0,
      0,
      0,
    );
    db.prepare(`
      INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'conv-child',
      '',
      '',
      3,
      '2026-12-10 14:05:00+00:00',
      '["file:///e%3A/repo/streamdek"]',
      'CASCADE_RUN_STATUS_RUNNING',
      'conv-root',
      1,
      1,
      0,
    );
    db.close();

    const records = new AntigravityStateReader(dir).read();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: 'conv-root',
      title: 'streamdek',
      subtitle: 'Add providers',
      turnStatus: 'inProgress',
      hasQuestions: false,
      provider: 'antigravity',
      updatedAt: Date.parse('2026-12-10T14:05:00Z'),
    });
  });
});
