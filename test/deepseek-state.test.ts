import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DeepSeekStateReader,
  decompressZstdFrames,
  parseDeepSeekProjCache,
  parseDeepSeekSessionLog,
} from '../src/deepseek-state.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'streamdek-dsh-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseDeepSeekProjCache', () => {
  it('parses completed session metadata and timestamps', () => {
    const record = parseDeepSeekProjCache(JSON.stringify({
      version: 7,
      record: {
        identity: { createdAt: 1_700_000_000_000, cwd: 'E:\\repo\\streamdek' },
        rows: {
          workingDirectory: { val: 'E:\\repo\\streamdek' },
          title: { val: 'Add provider readers' },
          turnBoundary: { val: { openTurnStartSeq: null, lastTurn: 2 } },
          approvalState: { val: { turnOpen: false } },
          userQuestions: { val: { questions: { active: [] } } },
          timeContext: { val: { lastMessageTime: 1_700_000_050_000 } },
          sessionListMetadata: { val: { blank: false, lastPromptAt: 1_700_000_040_000 } },
        },
      },
    }), 'session-1', 1_700_000_099_000);

    expect(record).toMatchObject({
      id: 'session-1',
      title: 'streamdek',
      subtitle: 'Add provider readers',
      updatedAt: 1_700_000_050_000,
      turnStatus: 'completed',
      hasQuestions: false,
      provider: 'deepseek',
    });
  });

  it('detects active questions and open turns, and skips blank sessions', () => {
    const asking = parseDeepSeekProjCache(JSON.stringify({
      record: {
        identity: { cwd: '/repo/app' },
        rows: {
          turnBoundary: { val: { openTurnStartSeq: 4, lastTurn: 1 } },
          userQuestions: { val: { questions: { active: [{ id: 'q1' }] } } },
          timeContext: { val: { lastMessageTime: 1_700_000_010_000 } },
        },
      },
    }), 'session-2', 0);
    expect(asking).toMatchObject({ turnStatus: 'inProgress', hasQuestions: true });

    const blank = parseDeepSeekProjCache(JSON.stringify({
      record: {
        identity: { cwd: '/repo/app' },
        rows: {
          turnBoundary: { val: { openTurnStartSeq: null, lastTurn: 0 } },
          sessionListMetadata: { val: { blank: true } },
        },
      },
    }), 'session-blank', 0);
    expect(blank).toBeUndefined();
  });
});

describe('DeepSeek zstd session logs', () => {
  it('decompresses concatenated zstd frames and parses turn state', () => {
    const frame1 = zstdCompressSync(Buffer.from(JSON.stringify({
      type: 'session',
      id: 'session-zstd',
      cwd: 'E:\\repo\\game',
      createdAt: 1_700_000_000_000,
    }) + '\n'));
    const frame2 = zstdCompressSync(Buffer.from([
      JSON.stringify({ type: 'session/title', time: 1_700_000_001_000, data: { title: 'Physics fix' } }),
      JSON.stringify({ type: 'turn/start', time: 1_700_000_002_000 }),
      JSON.stringify({ type: 'user/message', time: 1_700_000_002_000, data: { content: [{ type: 'text', text: 'Fix jump' }] } }),
    ].join('\n') + '\n'));

    const text = decompressZstdFrames(Buffer.concat([frame1, frame2]));
    const record = parseDeepSeekSessionLog(text, 'fallback', 0);
    expect(record).toMatchObject({
      id: 'session-zstd',
      title: 'game',
      subtitle: 'Physics fix',
      turnStatus: 'inProgress',
      hasQuestions: false,
      updatedAt: 1_700_000_002_000,
      provider: 'deepseek',
    });
  });

  it('skips archived sessions and reads fallback zstd files', () => {
    const dir = createTempDir();
    mkdirSync(join(dir, 'storages', 'session_projcache', 'sessions'), { recursive: true });
    mkdirSync(join(dir, 'sessions', '--E-repo--', 'session-live'), { recursive: true });

    writeFileSync(join(dir, 'storages', 'workspace.json'), JSON.stringify({
      global: { archivedSessionIds: ['session-archived'] },
    }));
    writeFileSync(join(dir, 'storages', 'session_projcache', 'sessions', 'session-archived.json'), JSON.stringify({
      record: {
        identity: { cwd: 'E:\\repo\\old' },
        rows: {
          turnBoundary: { val: { lastTurn: 1 } },
          timeContext: { val: { lastMessageTime: Date.now() } },
        },
      },
    }));
    writeFileSync(
      join(dir, 'sessions', '--E-repo--', 'session-live', 'session.v4.jsonl.zstd'),
      zstdCompressSync(Buffer.from([
        JSON.stringify({ type: 'session', id: 'session-live', cwd: 'E:\\repo\\live' }),
        JSON.stringify({ type: 'user/message', time: 1_700_000_100_000, data: { content: [{ type: 'text', text: 'Hello' }] } }),
        JSON.stringify({ type: 'turn/end', time: 1_700_000_105_000, data: { reason: { kind: 'completed' } } }),
      ].join('\n'))),
    );

    const records = new DeepSeekStateReader(dir).read();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: 'session-live',
      title: 'live',
      subtitle: 'Hello',
      turnStatus: 'completed',
      provider: 'deepseek',
    });
  });
});
