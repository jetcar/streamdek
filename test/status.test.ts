import { describe, expect, it } from 'vitest';
import {
  aggregateCodexTaskTrees,
  buildCards,
  relativeTime,
  stabilizeActiveCards,
  threadStatus,
} from '../src/status.js';
import type { CodexSnapshot, ThreadRecord } from '../src/types.js';

const NOW = Date.UTC(2026, 9, 22, 12, 0, 0);

function thread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: 'thread-1',
    title: 'Task one',
    updatedAt: NOW,
    turnStatus: 'completed',
    ...overrides,
  };
}

describe('threadStatus', () => {
  it('distinguishes questions from other in-progress work', () => {
    expect(threadStatus(thread({ turnStatus: 'inProgress', hasQuestions: true }))).toBe('asking');
    expect(threadStatus(thread({ turnStatus: 'inProgress', hasQuestions: false }))).toBe('thinking');
  });

  it('maps terminal states', () => {
    expect(threadStatus(thread({ turnStatus: 'failed' }))).toBe('error');
    expect(threadStatus(thread({ turnStatus: 'completed' }))).toBe('done');
    expect(threadStatus(thread({ turnStatus: undefined }))).toBe('idle');
  });
});

describe('buildCards', () => {
  it('folds nested subagents into their user task and uses their active status', () => {
    const snapshot: CodexSnapshot = {
      threads: [
        thread({ id: 'root', title: 'streamdek', turnStatus: 'completed', updatedAt: NOW - 2_000 }),
        thread({
          id: 'worker',
          parentId: 'root',
          threadSource: 'subagent',
          turnStatus: 'inProgress',
          updatedAt: NOW - 1_000,
        }),
        thread({
          id: 'reviewer',
          parentId: 'worker',
          threadSource: 'subagent',
          turnStatus: 'inProgress',
          hasQuestions: true,
          updatedAt: NOW,
        }),
      ],
      automations: [],
    };

    const cards = buildCards(snapshot, { now: NOW });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: 'codex:root',
      title: 'streamdek',
      status: 'asking',
      timestamp: NOW,
      target: { kind: 'url', value: 'codex://threads/root' },
    });
  });

  it('uses the root result after background work finishes', () => {
    const aggregated = aggregateCodexTaskTrees([
      thread({ id: 'root', turnStatus: 'completed' }),
      thread({ id: 'worker', parentId: 'root', threadSource: 'subagent', turnStatus: 'failed' }),
    ]);

    expect(aggregated).toHaveLength(1);
    expect(threadStatus(aggregated[0])).toBe('done');
  });

  it('hides internal sessions whose parent is unavailable', () => {
    const snapshot: CodexSnapshot = {
      threads: [
        thread({ id: 'user-task', threadSource: 'user' }),
        thread({ id: 'orphan', parentId: 'missing', threadSource: 'subagent', turnStatus: 'inProgress' }),
        thread({ id: 'guardian', threadSource: 'guardian_review', turnStatus: 'inProgress' }),
      ],
      automations: [],
    };

    expect(buildCards(snapshot, { now: NOW }).map((card) => card.id)).toEqual(['codex:user-task']);
  });

  it('hides stale threads but retains active automations', () => {
    const snapshot: CodexSnapshot = {
      threads: [thread({ updatedAt: NOW - 25 * 60 * 60 * 1_000 })],
      automations: [{
        id: 'nightly',
        name: 'Nightly task',
        status: 'ACTIVE',
        nextRunAt: NOW + 60_000,
        targetThreadId: 'target-1',
      }],
    };
    const cards = buildCards(snapshot, { now: NOW });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ id: 'automation:nightly', status: 'scheduled' });
    expect(cards[0].target).toEqual({ kind: 'url', value: 'codex://threads/target-1' });
  });

  it('orders sessions by latest activity instead of status', () => {
    const snapshot: CodexSnapshot = {
      threads: [
        thread({ id: 'older-error', turnStatus: 'failed', updatedAt: NOW - 60_000 }),
        thread({ id: 'newest-done', turnStatus: 'completed', updatedAt: NOW }),
        thread({ id: 'oldest-thinking', turnStatus: 'inProgress', updatedAt: NOW - 120_000 }),
      ],
      automations: [],
    };
    expect(buildCards(snapshot, { now: NOW }).map((card) => card.id)).toEqual([
      'codex:newest-done', 'codex:older-error', 'codex:oldest-thinking',
    ]);
  });

  it('reserves the last buttons for active automations', () => {
    const snapshot: CodexSnapshot = {
      threads: [
        thread({ id: 'newest', updatedAt: NOW }),
        thread({ id: 'middle', updatedAt: NOW - 1_000 }),
        thread({ id: 'oldest', updatedAt: NOW - 2_000 }),
      ],
      automations: [{ id: 'auto', name: 'Auto', status: 'ACTIVE', nextRunAt: NOW + 60_000 }],
    };
    expect(buildCards(snapshot, { now: NOW, limit: 3 }).map((card) => card.id)).toEqual([
      'codex:newest', 'codex:middle', 'automation:auto',
    ]);
  });

  it('reserves a button for an available update without displacing automations', () => {
    const snapshot: CodexSnapshot = {
      threads: [
        thread({ id: 'newest', updatedAt: NOW }),
        thread({ id: 'older', updatedAt: NOW - 1_000 }),
      ],
      automations: [{ id: 'auto', name: 'Auto', status: 'ACTIVE', nextRunAt: NOW + 60_000 }],
    };
    const cards = buildCards(snapshot, {
      now: NOW,
      limit: 3,
      update: { version: '1.7.0', url: 'https://github.com/jetcar/streamdek/releases/tag/v1.7.0' },
    });

    expect(cards.map((card) => card.id)).toEqual(['codex:newest', 'update:1.7.0', 'automation:auto']);
    expect(cards[1]).toMatchObject({
      status: 'update',
      subtitle: 'Open installer',
      source: 'update',
    });
  });

  it('limits cards to the available keys', () => {
    const snapshot: CodexSnapshot = {
      threads: Array.from({ length: 20 }, (_, index) => thread({ id: String(index) })),
      automations: [],
    };
    expect(buildCards(snapshot, { now: NOW, limit: 15 })).toHaveLength(15);
  });

  it('creates resumable Claude Code cards', () => {
    const snapshot: CodexSnapshot = {
      threads: [thread({ id: 'claude-1', provider: 'claude', turnStatus: 'inProgress' })],
      automations: [],
    };
    expect(buildCards(snapshot, { now: NOW })[0]).toMatchObject({
      id: 'claude:claude-1',
      source: 'claude',
      status: 'thinking',
      target: { kind: 'claude-session', sessionId: 'claude-1' },
    });
  });

  it('creates cards with deep links for Antigravity, DeepSeek Harness, and OpenCode', () => {
    const snapshot: CodexSnapshot = {
      threads: [
        thread({ id: 'conv-1', provider: 'antigravity', turnStatus: 'inProgress', updatedAt: NOW }),
        thread({ id: 'dsh-1', provider: 'deepseek', turnStatus: 'inProgress', hasQuestions: true, updatedAt: NOW - 1_000 }),
        thread({ id: 'ses_1', provider: 'opencode', turnStatus: 'completed', updatedAt: NOW - 2_000 }),
      ],
      automations: [],
    };
    const cards = buildCards(snapshot, { now: NOW });
    expect(cards).toMatchObject([
      {
        id: 'antigravity:conv-1',
        source: 'antigravity',
        status: 'thinking',
        target: { kind: 'url', value: 'antigravity://conversation/conv-1' },
      },
      {
        id: 'deepseek:dsh-1',
        source: 'deepseek',
        status: 'asking',
        target: { kind: 'url', value: 'dsh://session/dsh-1' },
      },
      {
        id: 'opencode:ses_1',
        source: 'opencode',
        status: 'done',
        target: { kind: 'url', value: 'opencode://session/ses_1' },
      },
    ]);
  });

  it('carries the latest response into session cards', () => {
    const snapshot: CodexSnapshot = {
      threads: [thread({ subtitle: 'Tests pass and the release is ready.' })],
      automations: [],
    };
    expect(buildCards(snapshot, { now: NOW })[0].subtitle).toBe('Tests pass and the release is ready.');
  });

  it('groups Claude routine runs under the latest session', () => {
    const snapshot: CodexSnapshot = {
      threads: [
        thread({
          id: 'routine-old',
          title: 'nightly-build',
          provider: 'claude',
          routineName: 'nightly-build',
          turnStatus: 'failed',
          updatedAt: NOW - 60_000,
        }),
        thread({
          id: 'routine-latest',
          title: 'nightly-build',
          provider: 'claude',
          routineName: 'nightly-build',
          turnStatus: 'inProgress',
          updatedAt: NOW,
        }),
        thread({ id: 'ordinary', title: 'app', provider: 'claude', updatedAt: NOW - 1_000 }),
      ],
      automations: [],
    };

    const cards = buildCards(snapshot, { now: NOW });
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({
      id: 'claude-routine:nightly-build',
      title: 'nightly-build',
      status: 'thinking',
      target: { kind: 'claude-session', sessionId: 'routine-latest' },
    });
  });
});

describe('stabilizeActiveCards', () => {
  it('keeps active sessions on their previous buttons while other cards reorder', () => {
    const previous = buildCards({
      threads: [
        thread({ id: 'active-a', turnStatus: 'inProgress', updatedAt: NOW - 1_000 }),
        thread({ id: 'active-b', turnStatus: 'inProgress', updatedAt: NOW - 2_000 }),
        thread({ id: 'done', updatedAt: NOW - 3_000 }),
      ],
      automations: [],
    }, { now: NOW });
    const next = buildCards({
      threads: [
        thread({ id: 'active-b', turnStatus: 'inProgress', updatedAt: NOW }),
        thread({ id: 'done', updatedAt: NOW - 500 }),
        thread({ id: 'active-a', turnStatus: 'inProgress', updatedAt: NOW - 4_000 }),
      ],
      automations: [],
    }, { now: NOW });

    expect(stabilizeActiveCards(previous, next).map((card) => card.id)).toEqual([
      'codex:active-a',
      'codex:active-b',
      'codex:done',
    ]);
  });
});

describe('relativeTime', () => {
  it('formats past and future times compactly', () => {
    expect(relativeTime(NOW - 5 * 60_000, NOW)).toBe('5m');
    expect(relativeTime(NOW + 2 * 3_600_000, NOW)).toBe('+2h');
  });
});
