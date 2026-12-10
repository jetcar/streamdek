import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { mapOpencodeStatus, OpenCodeStateReader } from '../src/opencode-state.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'streamdek-opencode-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('mapOpencodeStatus', () => {
  it('maps busy, asking, succeeded, failed, interrupted, and idle states', () => {
    expect(mapOpencodeStatus({ hasActiveQuestion: true })).toEqual({ turnStatus: 'inProgress', hasQuestions: true });
    expect(mapOpencodeStatus({ time_busy: 200, time_idle: 100, idle_outcome: 'succeeded' })).toEqual({
      turnStatus: 'inProgress',
      hasQuestions: false,
    });
    expect(mapOpencodeStatus({ time_busy: 100, time_idle: 200, idle_outcome: 'succeeded' })).toEqual({
      turnStatus: 'completed',
      hasQuestions: false,
    });
    expect(mapOpencodeStatus({ time_idle: 200, idle_outcome: 'failed' })).toEqual({
      turnStatus: 'failed',
      hasQuestions: false,
    });
    expect(mapOpencodeStatus({ time_idle: 200, idle_outcome: 'interrupted' })).toEqual({
      turnStatus: 'interrupted',
      hasQuestions: false,
    });
    expect(mapOpencodeStatus({})).toEqual({ turnStatus: undefined, hasQuestions: false });
  });
});

describe('OpenCodeStateReader', () => {
  it('returns an empty list when opencode.db does not exist', () => {
    expect(new OpenCodeStateReader(createTempDir()).read()).toEqual([]);
  });

  it('reads sessions, ignores archived ones, detects active question tools, and folds children', () => {
    const dir = createTempDir();
    const db = new DatabaseSync(join(dir, 'opencode.db'));
    db.exec(`
      CREATE TABLE session_v2 (
        id text PRIMARY KEY,
        parent_id text,
        directory text NOT NULL,
        title text,
        time_updated integer NOT NULL,
        time_idle integer,
        time_busy integer,
        idle_outcome text,
        time_archived integer
      );
      CREATE TABLE session_part (
        message_id text NOT NULL,
        session_id text NOT NULL,
        ordinal integer NOT NULL,
        type text NOT NULL,
        data text NOT NULL
      );
    `);

    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ses_root',
      null,
      'E:/repo/passi',
      'Deploy service',
      1_700_000_000_000,
      1_700_000_000_000,
      1_699_999_990_000,
      'succeeded',
      null,
    );
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ses_child',
      'ses_root',
      'E:/repo/passi',
      'Subtask',
      1_700_000_050_000,
      null,
      1_700_000_050_000,
      null,
      null,
    );
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ses_archived',
      null,
      'E:/repo/old',
      'Archived',
      1_700_000_060_000,
      1_700_000_060_000,
      null,
      'succeeded',
      1_700_000_060_000,
    );
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)').run(
      'msg_1',
      'ses_child',
      0,
      'tool',
      JSON.stringify({ type: 'tool', name: 'question', state: { status: 'pending' } }),
    );
    db.close();

    const records = new OpenCodeStateReader(dir).read();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: 'ses_root',
      title: 'passi',
      subtitle: 'Deploy service',
      turnStatus: 'inProgress',
      hasQuestions: true,
      updatedAt: 1_700_000_050_000,
      provider: 'opencode',
    });
  });
});
