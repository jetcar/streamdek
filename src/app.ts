import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AntigravityStateReader } from './antigravity-state.js';
import { CodexStateReader } from './codex-state.js';
import { ClaudeStateReader } from './claude-state.js';
import { DeepSeekStateReader } from './deepseek-state.js';
import { DeckController } from './deck.js';
import { OpenCodeStateReader } from './opencode-state.js';
import { approveDeckTarget, openDeckTarget, requestDeviceApproval, runtimeDirectory } from './platform.js';
import { buildCards, stabilizeActiveCards } from './status.js';
import { withTimeout } from './timeout.js';
import type { DeckCard } from './types.js';
import { installedVersion, UpdateChecker } from './update.js';
import { WifiServer } from './wifi.js';

const runtimeRoot = runtimeDirectory();
const logPath = join(runtimeRoot, 'streamdek.log');
const pidPath = join(runtimeRoot, 'streamdek.pid');
const pollMs = Number(process.env.STREAMDEK_POLL_MS ?? 2_000);
const staleHours = Number(process.env.STREAMDEK_STALE_HOURS ?? 24);
const wifiPort = Number(process.env.STREAMDEK_WIFI_PORT ?? 8_910);
const tickTimeoutMs = Number(process.env.STREAMDEK_TICK_TIMEOUT_MS ?? 30_000);

mkdirSync(runtimeRoot, { recursive: true });

function log(message: string, error?: unknown): void {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : error == null ? '' : String(error);
  const line = `${new Date().toISOString()} ${message}${detail ? ` — ${detail}` : ''}\n`;
  if (!process.versions.electron && process.stdout?.writable) process.stdout.write(line);
  appendFileSync(logPath, line);
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

if (existsSync(pidPath)) {
  const existingPid = Number(readFileSync(pidPath, 'utf8').trim());
  if (Number.isInteger(existingPid) && existingPid !== process.pid && processExists(existingPid)) {
    log(`Already running as process ${existingPid}`);
    process.exit(0);
  }
}
writeFileSync(pidPath, String(process.pid));

const reader = new CodexStateReader();
const claudeReader = new ClaudeStateReader();
const antigravityReader = new AntigravityStateReader();
const deepseekReader = new DeepSeekStateReader();
const opencodeReader = new OpenCodeStateReader();
const controller = new DeckController(log);
const updates = new UpdateChecker(installedVersion());
const wifi = new WifiServer({
  tokenPath: join(runtimeRoot, 'wifi-token'),
  port: wifiPort,
  log,
  openCard: (card) => openDeckTarget(card.target, log),
  approveCard: (card) => approveDeckTarget(card.target, log),
  requestApproval: (deviceName, approvalUrl) => {
    log(`Device approval requested by ${deviceName}`);
    requestDeviceApproval(deviceName, approvalUrl, log);
  },
});
let stopping = false;
let lastError = '';
let lastErrorAt = 0;
let wifiCards: DeckCard[] = [];
let updateCheck: Promise<void> | undefined;
let loggedUpdateVersion = '';

function logThrottled(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  const key = `${message}:${detail}`;
  const now = Date.now();
  if (key !== lastError || now - lastErrorAt > 60_000) {
    log(message, error);
    lastError = key;
    lastErrorAt = now;
  }
}

function refreshUpdateOffer(): void {
  if (updateCheck) return;
  updateCheck = updates.check()
    .then((available) => {
      if (available && available.version !== loggedUpdateVersion) {
        loggedUpdateVersion = available.version;
        log(`Update ${available.version} is available`);
      }
    })
    .catch((error) => logThrottled('Update check failed', error))
    .finally(() => {
      updateCheck = undefined;
    });
}

async function tick(): Promise<void> {
  refreshUpdateOffer();
  let deckAvailable = controller.connected;
  try {
    if (!deckAvailable) deckAvailable = await controller.connect();
    if (!deckAvailable) {
      logThrottled('Waiting for a Stream Deck', 'No supported device found');
    }
  } catch (error) {
    logThrottled('Stream Deck connection failed', error);
  }

  try {
    const updatedAfter = Date.now() - staleHours * 60 * 60 * 1_000;
    const readSafe = <T>(name: string, fn: () => T, fallback: T): T => {
      try {
        return fn();
      } catch (error) {
        logThrottled(`${name} read failed`, error);
        return fallback;
      }
    };
    const snapshot = readSafe('Codex', () => reader.read(), { threads: [], automations: [] });
    snapshot.threads.push(
      ...readSafe('Claude', () => claudeReader.read(updatedAfter), []),
      ...readSafe('Antigravity', () => antigravityReader.read(updatedAfter), []),
      ...readSafe('DeepSeek Harness', () => deepseekReader.read(updatedAfter), []),
      ...readSafe('OpenCode', () => opencodeReader.read(updatedAfter), []),
    );
    const cardOptions = { staleAfterMs: staleHours * 60 * 60 * 1_000, update: updates.available };
    const deckCards = buildCards(snapshot, { ...cardOptions, limit: 15 });
    wifiCards = stabilizeActiveCards(wifiCards, buildCards(snapshot, { ...cardOptions, limit: 100 }));
    wifi.publish(wifiCards);
    if (deckAvailable) await controller.display(deckCards);
    if (deckAvailable) lastError = '';
  } catch (error) {
    logThrottled('Refresh failed', error);
    if (!controller.connected) await controller.close();
  }
}

async function loop(): Promise<void> {
  while (!stopping) {
    try {
      await withTimeout(tick(), tickTimeoutMs, `Status refresh exceeded ${tickTimeoutMs} ms`);
    } catch (error) {
      log('Status refresh stalled; restarting Streamdek', error);
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await Promise.all([controller.close(), wifi.close()]);
  try {
    if (readFileSync(pidPath, 'utf8').trim() === String(process.pid)) rmSync(pidPath);
  } catch {
    // The runtime directory may already have been removed during uninstall.
  }
}

process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
process.once('exit', () => {
  try {
    if (readFileSync(pidPath, 'utf8').trim() === String(process.pid)) rmSync(pidPath);
  } catch {
    // Nothing to clean up.
  }
});

async function start(): Promise<void> {
  log(`Streamdek started as process ${process.pid}`);
  await wifi.start();
  await loop();
}

void start().catch((error) => {
  log('Streamdek stopped unexpectedly', error);
  process.exitCode = 1;
});
