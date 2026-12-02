import type { BridgeStorageLike } from './map';

export const PERSIST_CACHE_KEY = 'even-g2-road-cache-v1';
const CACHE_STATS_INTERVAL_MS = 10_000;

let activeBridge: BridgeStorageLike | undefined;
let cacheStatsTimer: ReturnType<typeof setInterval> | null = null;
let autoStarted = false;

function readLocal(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeLocal(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 制限時は無視
  }
}

export function setPersistCacheBridge(bridge?: BridgeStorageLike): void {
  activeBridge = bridge;
  void updatePersistCacheDisplay('persist-cache-usage', activeBridge);
}

export async function readStorage(bridge: BridgeStorageLike, key: string): Promise<string> {
  if (!activeBridge && bridge) activeBridge = bridge;
  try {
    if (typeof bridge.getLocalStorage === 'function') {
      const val = await bridge.getLocalStorage(key);
      if (typeof val === 'string') {
        writeLocal(key, val);
        return val;
      }
    }
  } catch {
    // フォールバックへ
  }
  return readLocal(key);
}

export async function writeStorage(
  bridge: BridgeStorageLike,
  key: string,
  value: string
): Promise<boolean> {
  if (!activeBridge && bridge) activeBridge = bridge;
  writeLocal(key, value);
  let ok = false;
  try {
    if (typeof bridge.setLocalStorage === 'function') {
      await bridge.setLocalStorage(key, value);
      ok = true;
    }
  } catch {
    // フォールバックへ
  }
  if (!ok) {
    ok = readLocal(key) === value;
  }
  if (key === PERSIST_CACHE_KEY) {
    void updatePersistCacheDisplay('persist-cache-usage', bridge);
  }
  return ok;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export async function getPersistCacheUsage(
  bridge?: BridgeStorageLike
): Promise<{ bytes: number; cells: number }> {
  const targetBridge = bridge ?? activeBridge;
  let raw = '';
  if (targetBridge && typeof targetBridge.getLocalStorage === 'function') {
    try {
      const val = await targetBridge.getLocalStorage(PERSIST_CACHE_KEY);
      if (typeof val === 'string') {
        raw = val;
        writeLocal(PERSIST_CACHE_KEY, val);
      }
    } catch {
      // フォールバックへ
    }
  }
  if (!raw) {
    raw = readLocal(PERSIST_CACHE_KEY);
  }
  if (!raw) {
    return { bytes: 0, cells: 0 };
  }

  const bytes = new TextEncoder().encode(raw).length;
  let cells = 0;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      cells = parsed.length;
    }
  } catch {
    cells = 0;
  }

  return { bytes, cells };
}

export async function updatePersistCacheDisplay(
  elementId = 'persist-cache-usage',
  bridge?: BridgeStorageLike
): Promise<void> {
  const el = document.getElementById(elementId);
  if (!el) return;

  const { bytes, cells } = await getPersistCacheUsage(bridge);
  el.textContent = `永続キャッシュ: ${formatBytes(bytes)}（${cells} セル）`;
}

export function startPersistCacheDisplayLoop(
  elementId = 'persist-cache-usage',
  bridge?: BridgeStorageLike,
  intervalMs = CACHE_STATS_INTERVAL_MS
): () => void {
  if (bridge) {
    activeBridge = bridge;
  }
  if (cacheStatsTimer !== null) {
    clearInterval(cacheStatsTimer);
    cacheStatsTimer = null;
  }

  void updatePersistCacheDisplay(elementId, activeBridge);
  cacheStatsTimer = setInterval(() => {
    void updatePersistCacheDisplay(elementId, activeBridge);
  }, intervalMs);

  return () => {
    if (cacheStatsTimer !== null) {
      clearInterval(cacheStatsTimer);
      cacheStatsTimer = null;
    }
  };
}

if (typeof window !== 'undefined' && !autoStarted) {
  autoStarted = true;
  const startAuto = () => {
    startPersistCacheDisplayLoop('persist-cache-usage', activeBridge, CACHE_STATS_INTERVAL_MS);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startAuto, { once: true });
  } else {
    startAuto();
  }
}