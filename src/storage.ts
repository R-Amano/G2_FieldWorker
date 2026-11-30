import type { BridgeStorageLike, LatLon, RoadCacheCell, RoadWay } from './types';

const memoryCache = new Map<string, RoadCacheCell>();
let totalCacheBytes = 0;

function utf8Bytes(str: string): number {
  return new TextEncoder().encode(str).length;
}

function round5(val: number): number {
  return Math.round(val * 100000) / 100000;
}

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

function removeLocal(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // 制限時は無視
  }
}

export async function readStorage(bridge: BridgeStorageLike, key: string): Promise<string> {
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
  writeLocal(key, value);
  try {
    if (typeof bridge.setLocalStorage === 'function') {
      await bridge.setLocalStorage(key, value);
      return true;
    }
  } catch {
    // フォールバックへ
  }
  return readLocal(key) === value;
}

export async function clearMapCache(bridge: BridgeStorageLike): Promise<void> {
  memoryCache.clear();
  totalCacheBytes = 0;
  removeLocal('even-g2-road-cache-v1');
  try {
    if (typeof bridge.setLocalStorage === 'function') {
      await bridge.setLocalStorage('even-g2-road-cache-v1', '');
    }
  } catch {
    // 制限時は無視
  }
}

export function getCellKey(lat: number, lon: number): string {
  return `${Math.floor(lat / 0.01)}_${Math.floor(lon / 0.01)}`;
}

export function getCellCenter(lat: number, lon: number): LatLon {
  return {
    lat: (Math.floor(lat / 0.01) + 0.5) * 0.01,
    lon: (Math.floor(lon / 0.01) + 0.5) * 0.01,
  };
}

function estimateRoadsBytes(roads: RoadWay[]): number {
  let points = 0;
  for (const r of roads) points += r.points.length;
  return roads.length * 48 + points * 24 + 128;
}

function evictMemoryCache(incomingBytes: number): void {
  while (totalCacheBytes + incomingBytes > 209715200 && memoryCache.size > 0) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, v] of memoryCache.entries()) {
      if (v.updatedAt < oldestTime) {
        oldestTime = v.updatedAt;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    const removed = memoryCache.get(oldestKey);
    memoryCache.delete(oldestKey);
    if (removed) totalCacheBytes = Math.max(0, totalCacheBytes - removed.byteSize);
  }
}

export async function persistMapCache(bridge: BridgeStorageLike): Promise<void> {
  const candidates = Array.from(memoryCache.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  const kept: Array<{
    key: string;
    lat: number;
    lon: number;
    roads: RoadWay[];
    updatedAt: number;
  }> = [];
  let usedBytes = 0;

  for (const cell of candidates) {
    const compact = {
      key: cell.key,
      lat: round5(cell.lat),
      lon: round5(cell.lon),
      roads: cell.roads.map((r) => ({
        highway: r.highway,
        kind: r.kind,
        points: r.points.map((p) => ({ lat: round5(p.lat), lon: round5(p.lon) })),
      })),
      updatedAt: cell.updatedAt,
    };
    const size = utf8Bytes(JSON.stringify(compact));
    if (usedBytes + size > 4194304) break;
    kept.push(compact);
    usedBytes += size;
  }

  while (kept.length > 0) {
    const payload = JSON.stringify(kept);
    if (utf8Bytes(payload) > 4194304) {
      kept.pop();
      continue;
    }
    if (await writeStorage(bridge, 'even-g2-road-cache-v1', payload)) return;
    kept.pop();
  }

  removeLocal('even-g2-road-cache-v1');
}

export async function hydrateMapCache(bridge: BridgeStorageLike): Promise<void> {
  const raw = await readStorage(bridge, 'even-g2-road-cache-v1');
  if (!raw) return;

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;

    const sorted = [...parsed]
      .map((item) => item as RoadCacheCell)
      .filter((c) => c?.key && Array.isArray(c.roads) && c.roads.length > 0)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

    for (const cell of sorted) {
      if (memoryCache.has(cell.key)) continue;
      const normalizedRoads: RoadWay[] = cell.roads.map((r) => ({
        highway: r.highway,
        kind:
          r.kind === 'railway' ||
            ['rail', 'subway', 'light_rail', 'tram'].includes(String(r.highway))
            ? 'railway'
            : 'road',
        points: Array.isArray(r.points) ? r.points : [],
      }));
      const size = estimateRoadsBytes(normalizedRoads);
      if (totalCacheBytes + size > 209715200) break;
      memoryCache.set(cell.key, {
        key: cell.key,
        lat: cell.lat,
        lon: cell.lon,
        roads: normalizedRoads,
        byteSize: size,
        updatedAt: typeof cell.updatedAt === 'number' ? cell.updatedAt : Date.now(),
      });
      totalCacheBytes += size;
    }
  } catch {
    // 破損データは無視
  }
}

export function putMemoryCell(
  bridge: BridgeStorageLike,
  key: string,
  lat: number,
  lon: number,
  roads: RoadWay[]
): void {
  if (roads.length === 0) return;

  const existing = memoryCache.get(key);
  if (existing) totalCacheBytes = Math.max(0, totalCacheBytes - existing.byteSize);

  const byteSize = estimateRoadsBytes(roads);
  if (byteSize > 209715200) return;

  evictMemoryCache(byteSize);
  memoryCache.set(key, {
    key,
    lat,
    lon,
    roads,
    byteSize,
    updatedAt: Date.now(),
  });
  totalCacheBytes += byteSize;
  void persistMapCache(bridge);
}

export function collectCachedRoadsAround(lat: number, lon: number): {
  roads: RoadWay[];
  missingCells: Array<{ key: string; center: LatLon }>;
} {
  const seenRoads = new Set<RoadWay>();
  const roads: RoadWay[] = [];
  const missingCells: Array<{ key: string; center: LatLon }> = [];
  const seenMissing = new Set<string>();

  for (let dLat = -1; dLat <= 1; dLat++) {
    for (let dLon = -1; dLon <= 1; dLon++) {
      const sLat = lat + dLat * 0.01;
      const sLon = lon + dLon * 0.01;
      const key = getCellKey(sLat, sLon);
      const cell = memoryCache.get(key);
      if (cell) {
        cell.updatedAt = Date.now();
        for (const r of cell.roads) {
          if (!seenRoads.has(r)) {
            seenRoads.add(r);
            roads.push(r);
          }
        }
      } else if (!seenMissing.has(key)) {
        seenMissing.add(key);
        missingCells.push({ key, center: getCellCenter(sLat, sLon) });
      }
    }
  }

  return { roads, missingCells };
}

export function getMemoryCacheSize(): number {
  return memoryCache.size;
}