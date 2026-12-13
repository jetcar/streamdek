export type CardStatus = 'asking' | 'thinking' | 'error' | 'scheduled' | 'update' | 'done' | 'idle';

export type Provider = 'codex' | 'claude' | 'antigravity' | 'deepseek' | 'opencode';

export interface ThreadRecord {
  id: string;
  parentId?: string;
  threadSource?: string;
  title: string;
  subtitle?: string;
  updatedAt: number;
  turnStatus?: string;
  hasQuestions?: boolean;
  provider?: Provider;
  routineName?: string;
}

export interface AutomationRecord {
  id: string;
  name: string;
  status: string;
  nextRunAt?: number;
  lastRunAt?: number;
  kind?: string;
  targetThreadId?: string;
  latestRunStatus?: string;
}

export type DeckTarget =
  | { kind: 'url'; value: string }
  | { kind: 'claude-session'; sessionId: string };

export type CardSource = 'thread' | 'automation' | 'claude' | 'antigravity' | 'deepseek' | 'opencode' | 'update';

export interface DeckCard {
  id: string;
  title: string;
  subtitle?: string;
  status: CardStatus;
  timestamp: number;
  target: DeckTarget;
  source: CardSource;
}

export interface CodexSnapshot {
  threads: ThreadRecord[];
  automations: AutomationRecord[];
}
