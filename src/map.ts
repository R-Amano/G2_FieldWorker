import { readStorage, writeStorage } from './storage';

export interface LatLon {
  lat: number;
  lon: number;
}

export interface RoadWay {
  highway: string;
  kind?: 'road' | 'railway';
  points: LatLon[];
}

export interface RoadCacheCell {
  key: string;
  lat: number;
  lon: number;
  roads: RoadWay[];
  byteSize: number;
  updatedAt: number;
}

export interface BridgeStorageLike {
  getLocalStorage?: (key: string) => Promise<string | null | undefined>;
  setLocalStorage?: (key: string, value: string) => Promise<unknown>;
}

export interface MemoryCacheStats {
  cells: number;
  bytes: number;
}

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const MAP_CACHE_STORAGE_KEY = 'even-g2-road-cache-v1';
const MAX_MEMORY_CACHE_BYTES = 209715200;
const MAX_PERSIST_CACHE_BYTES = 8388608;
const MAP_COOLDOWN_SLOW_MS = 1000;
const MAP_COOLDOWN_FAST_MS = 500;
const MAP_POLL_MS = 250;
const MIN_MOVE_METERS = 2;
const FETCH_TIMEOUT_MS = 4000;
const MEMORY_CACHE_STATS_INTERVAL_MS = 10_000;

const MAP_SIZE = 100;
const PLAYER_X = 50;
const PLAYER_Y = 50;
const VIEW_MARGIN = 60;

const memoryCache = new Map<string, RoadCacheCell>();
let totalCacheBytes = 0;
let memoryCacheStatsTimer: ReturnType<typeof setInterval> | null = null;

let mapCanvas: HTMLCanvasElement | null = null;
let mapCtx: CanvasRenderingContext2D | null = null;

function utf8Bytes(str: string): number {
  return new TextEncoder().encode(str).length;
}

function round5(val: number): number {
  return Math.round(val * 100000) / 100000;
}

function removeLocal(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // 制限時は無視
  }
}

function estimateRoadsBytes(roads: RoadWay[]): number {
  let points = 0;
  for (const r of roads) points += r.points.length;
  return roads.length * 48 + points * 24 + 128;
}

function evictMemoryCache(incomingBytes: number): void {
  while (totalCacheBytes + incomingBytes > MAX_MEMORY_CACHE_BYTES && memoryCache.size > 0) {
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

function formatMemoryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function getMemoryCacheStats(): MemoryCacheStats {
  return {
    cells: memoryCache.size,
    bytes: totalCacheBytes,
  };
}

export function updateMemoryCacheDisplay(elementId = 'memory-cache-usage'): void {
  const el = document.getElementById(elementId);
  if (!el) return;
  const { cells, bytes } = getMemoryCacheStats();
  el.textContent = `メモリキャッシュ: ${formatMemoryBytes(bytes)}（${cells} セル）`;
}

export function startMemoryCacheDisplayLoop(
  elementId = 'memory-cache-usage',
  intervalMs = MEMORY_CACHE_STATS_INTERVAL_MS
): () => void {
  if (memoryCacheStatsTimer !== null) {
    clearInterval(memoryCacheStatsTimer);
    memoryCacheStatsTimer = null;
  }

  updateMemoryCacheDisplay(elementId);
  memoryCacheStatsTimer = setInterval(() => {
    updateMemoryCacheDisplay(elementId);
  }, intervalMs);

  return () => {
    if (memoryCacheStatsTimer !== null) {
      clearInterval(memoryCacheStatsTimer);
      memoryCacheStatsTimer = null;
    }
  };
}

export async function clearMapCache(bridge: BridgeStorageLike): Promise<void> {
  memoryCache.clear();
  totalCacheBytes = 0;
  updateMemoryCacheDisplay();
  removeLocal(MAP_CACHE_STORAGE_KEY);
  try {
    if (typeof bridge.setLocalStorage === 'function') {
      await bridge.setLocalStorage(MAP_CACHE_STORAGE_KEY, '');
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
    if (usedBytes + size > MAX_PERSIST_CACHE_BYTES) break;
    kept.push(compact);
    usedBytes += size;
  }

  while (kept.length > 0) {
    const payload = JSON.stringify(kept);
    if (utf8Bytes(payload) > MAX_PERSIST_CACHE_BYTES) {
      kept.pop();
      continue;
    }
    if (await writeStorage(bridge, MAP_CACHE_STORAGE_KEY, payload)) return;
    kept.pop();
  }

  removeLocal(MAP_CACHE_STORAGE_KEY);
}

export async function hydrateMapCache(bridge: BridgeStorageLike): Promise<void> {
  const raw = await readStorage(bridge, MAP_CACHE_STORAGE_KEY);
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
      if (totalCacheBytes + size > MAX_MEMORY_CACHE_BYTES) break;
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
    updateMemoryCacheDisplay();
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
  if (byteSize > MAX_MEMORY_CACHE_BYTES) return;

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
  updateMemoryCacheDisplay();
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

function getMapContext(): CanvasRenderingContext2D | null {
  if (!mapCanvas) {
    mapCanvas = document.createElement('canvas');
    mapCanvas.width = MAP_SIZE;
    mapCanvas.height = MAP_SIZE;
    mapCtx = mapCanvas.getContext('2d');
  }
  return mapCtx;
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<number[]> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return [];
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}

export function extractLatLon(loc: unknown): LatLon | null {
  if (!loc || typeof loc !== 'object') return null;
  const obj = loc as {
    latitude?: unknown;
    lat?: unknown;
    longitude?: unknown;
    lon?: unknown;
    lng?: unknown;
    coords?: { latitude?: unknown; longitude?: unknown };
  };
  const lat = Number(obj.latitude ?? obj.lat ?? obj.coords?.latitude);
  const lon = Number(obj.longitude ?? obj.lon ?? obj.lng ?? obj.coords?.longitude);
  if (!Number.isNaN(lat) && !Number.isNaN(lon) && (lat !== 0 || lon !== 0)) {
    return { lat, lon };
  }
  return null;
}

export function calcDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const r1 = (lat1 * Math.PI) / 180;
  const r2 = (lat2 * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(r1) * Math.cos(r2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parseOverpassRoads(json: unknown): RoadWay[] {
  const roads: RoadWay[] = [];
  const data = json as {
    elements?: Array<{
      type?: unknown;
      geometry?: Array<{ lat?: unknown; lon?: unknown }>;
      tags?: { highway?: unknown; railway?: unknown };
    }>;
  };
  for (const el of data?.elements ?? []) {
    if (el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length >= 2) {
      const points: LatLon[] = [];
      for (const g of el.geometry) {
        if (typeof g.lat === 'number' && typeof g.lon === 'number') {
          points.push({ lat: g.lat, lon: g.lon });
        }
      }
      if (points.length >= 2) {
        if (el.tags?.railway) {
          roads.push({
            highway: String(el.tags.railway),
            kind: 'railway',
            points,
          });
        } else {
          roads.push({
            highway: String(el.tags?.highway ?? 'residential'),
            kind: 'road',
            points,
          });
        }
      }
    }
  }
  return roads;
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchNearbyRoads(lat: number, lon: number): Promise<RoadWay[] | null> {
  const query = `[out:json][timeout:6];(way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)$"](around:600,${lat},${lon});way["railway"~"^(rail|subway|light_rail|tram)$"](around:600,${lat},${lon}););out geom;`;
  const encoded = encodeURIComponent(query);

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetchWithTimeout(`${endpoint}?data=${encoded}`, { method: 'GET' });
      if (res.ok) return parseOverpassRoads(await res.json());
    } catch {
      // POSTへフォールバック
    }

    try {
      const res = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: `data=${encoded}`,
      });
      if (res.ok) return parseOverpassRoads(await res.json());
    } catch {
      // 次のエンドポイントへ
    }
  }

  return null;
}

function buildRoadSignature(road: RoadWay): string {
  const first = road.points[0];
  const last = road.points[road.points.length - 1];
  const fKey = `${Math.round(first.lat * 1e5)},${Math.round(first.lon * 1e5)}`;
  const lKey = `${Math.round(last.lat * 1e5)},${Math.round(last.lon * 1e5)}`;
  const forward = `${road.kind}|${road.highway}|${road.points.length}|${fKey}|${lKey}`;
  const reverse = `${road.kind}|${road.highway}|${road.points.length}|${lKey}|${fKey}`;
  return forward < reverse ? forward : reverse;
}

function dedupeRoads(roads: RoadWay[]): RoadWay[] {
  const seen = new Set<string>();
  const unique: RoadWay[] = [];
  for (const road of roads) {
    if (road.points.length < 2) continue;
    const sig = buildRoadSignature(road);
    if (seen.has(sig)) continue;
    seen.add(sig);
    unique.push(road);
  }
  return unique;
}

export async function renderRoadLinesPngBytes(
  lat: number | null,
  lon: number | null,
  roads: RoadWay[],
  statusText: string
): Promise<number[]> {
  const ctx = getMapContext();
  if (!ctx || !mapCanvas) return [];

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, MAP_SIZE, MAP_SIZE);
  ctx.clip();

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, MAP_SIZE, MAP_SIZE);

  if (lat !== null && lon !== null && roads.length > 0) {
    const uniqueRoads = dedupeRoads(roads);
    const viewRadiusMeters = 100;
    const halfSize = MAP_SIZE / 2;
    const lonScale = 111320 * Math.cos((lat * Math.PI) / 180) * (halfSize / viewRadiusMeters);
    const latScale = 111320 * (halfSize / viewRadiusMeters);

    ctx.strokeStyle = '#FFFFFF';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (const road of uniqueRoads) {
      const pts: Array<{ x: number; y: number }> = [];
      let anyNearViewport = false;

      for (const pt of road.points) {
        const x = PLAYER_X + (pt.lon - lon) * lonScale;
        const y = PLAYER_Y + (lat - pt.lat) * latScale;
        pts.push({ x, y });
        if (
          x >= -VIEW_MARGIN &&
          x <= MAP_SIZE + VIEW_MARGIN &&
          y >= -VIEW_MARGIN &&
          y <= MAP_SIZE + VIEW_MARGIN
        ) {
          anyNearViewport = true;
        }
      }

      if (!anyNearViewport || pts.length < 2) continue;

      if (road.kind === 'railway') {
        ctx.save();
        ctx.globalAlpha = 0.3;
        ctx.lineWidth = 0.3;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x, pts[i].y);
        }
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.setLineDash([]);
        ctx.lineWidth =
          road.highway === 'motorway' || road.highway === 'trunk' || road.highway === 'primary'
            ? 3
            : road.highway === 'secondary' || road.highway === 'tertiary'
              ? 2
              : 1.3;

        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x, pts[i].y);
        }
        ctx.stroke();
      }
    }
  }

  if (statusText) {
    ctx.save();
    ctx.font = '10px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const textWidth = Math.ceil(ctx.measureText(statusText).width);
    ctx.fillStyle = '#000000';
    ctx.fillRect(6, 6, textWidth + 6, 13);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(statusText, 9, 8);
    ctx.restore();
  }

  ctx.setLineDash([]);
  ctx.fillStyle = '#000000';
  ctx.beginPath();
  ctx.arc(PLAYER_X, PLAYER_Y, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(PLAYER_X, PLAYER_Y, 3, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();

  return canvasToPngBytes(mapCanvas);
}

export function buildMapRenderKey(
  lat: number,
  lon: number,
  roadCount: number,
  statusText: string
): string {
  return `${Math.round(lat * 100000)}:${Math.round(lon * 100000)}:${roadCount}:${statusText}`;
}

export interface MapController {
  onPositionInput: (pos: LatLon | null) => void;
  setSpeedKmh: (speedKmh: number | null) => void;
  reset: () => Promise<void>;
  start: () => Promise<void>;
  stop: () => void;
}

export function createMapController(
  bridge: BridgeStorageLike,
  sendPngBytes: (pngBytes: number[]) => Promise<void>,
  getSpeedKmh?: () => number | null
): MapController {
  const inflightCells = new Set<string>();
  let statusText = 'WAIT GPS';
  let lastRenderTime = 0;
  let lastLat: number | null = null;
  let lastLon: number | null = null;
  let latestPos: LatLon | null = null;
  let currentSpeedKmh: number | null = null;
  let lastRenderedKey = '';
  let computing = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let pollInterval: ReturnType<typeof setInterval> | null = null;

  const resolveEffectiveSpeedKmh = (): number | null => {
    if (typeof getSpeedKmh === 'function') {
      const polled = getSpeedKmh();
      if (polled !== null) return polled;
    }
    return currentSpeedKmh;
  };

  const getCooldownMs = (): number => {
    const spd = resolveEffectiveSpeedKmh();
    return spd !== null && spd >= 20 ? MAP_COOLDOWN_FAST_MS : MAP_COOLDOWN_SLOW_MS;
  };

  const renderFromCache = async (lat: number, lon: number) => {
    const updated = collectCachedRoadsAround(lat, lon);
    if (inflightCells.size > 0) {
      statusText = 'C';
    } else if (updated.roads.length > 0) {
      statusText = '';
    }
    const afterKey = buildMapRenderKey(lat, lon, updated.roads.length, statusText);
    if (afterKey !== lastRenderedKey) {
      lastRenderedKey = afterKey;
      const bytes = await renderRoadLinesPngBytes(lat, lon, updated.roads, statusText);
      if (bytes.length > 0) await sendPngBytes(bytes);
    }
  };

  const fetchAndStoreCell = async (
    cell: { key: string; center: LatLon }
  ): Promise<'stored' | 'empty' | 'error'> => {
    if (inflightCells.has(cell.key)) return 'empty';
    inflightCells.add(cell.key);
    try {
      const fetched = await fetchNearbyRoads(cell.center.lat, cell.center.lon);
      if (fetched !== null && fetched.length > 0) {
        putMemoryCell(bridge, cell.key, cell.center.lat, cell.center.lon, fetched);
        return 'stored';
      }
      return fetched === null ? 'error' : 'empty';
    } finally {
      inflightCells.delete(cell.key);
    }
  };

  const prefetchMissingCells = async (
    lat: number,
    lon: number,
    missingCells: Array<{ key: string; center: LatLon }>
  ) => {
    const currentKey = getCellKey(lat, lon);
    const currentCell = missingCells.find((c) => c.key === currentKey);
    const neighborCells = missingCells.filter((c) => c.key !== currentKey);

    let sawError = false;
    statusText = 'C';
    await renderFromCache(lat, lon);

    try {
      if (currentCell) {
        const res = await fetchAndStoreCell(currentCell);
        if (res === 'error') sawError = true;
        if (res === 'stored') {
          await renderFromCache(lat, lon);
        }
      }

      for (const cell of neighborCells) {
        const res = await fetchAndStoreCell(cell);
        if (res === 'error') sawError = true;
        if (res === 'stored') {
          await renderFromCache(lat, lon);
        }
      }
    } finally {
      const activePos = latestPos ?? { lat, lon };
      const { roads } = collectCachedRoadsAround(activePos.lat, activePos.lon);
      if (inflightCells.size > 0) {
        statusText = 'C';
      } else if (roads.length > 0) {
        statusText = '';
      } else if (sawError && getMemoryCacheSize() === 0) {
        statusText = 'API ERR';
      } else {
        statusText = '0 ROADS';
      }
      await renderFromCache(activePos.lat, activePos.lon);
    }
  };

  const maybeUpdate = async (force = false) => {
    if (!latestPos || computing) return;

    const { lat, lon } = latestPos;
    const now = Date.now();
    const isFirst = lastLat === null || lastLon === null;
    const movedEnough = isFirst || calcDistanceMeters(lastLat!, lastLon!, lat, lon) >= MIN_MOVE_METERS;
    if (!force && !movedEnough) return;

    const cooldownMs = getCooldownMs();
    const remaining = cooldownMs - (now - lastRenderTime);
    if (!force && remaining > 0) {
      if (retryTimer === null) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void maybeUpdate(false);
        }, remaining);
      }
      return;
    }

    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }

    computing = true;
    try {
      const { roads, missingCells } = collectCachedRoadsAround(lat, lon);
      if (inflightCells.size > 0 || missingCells.length > 0) {
        statusText = 'C';
      } else {
        statusText = roads.length > 0 ? '' : '0 ROADS';
      }

      const key = buildMapRenderKey(lat, lon, roads.length, statusText);
      if (key !== lastRenderedKey) {
        lastRenderedKey = key;
        const bytes = await renderRoadLinesPngBytes(lat, lon, roads, statusText);
        if (bytes.length > 0) await sendPngBytes(bytes);
      }

      lastLat = lat;
      lastLon = lon;
      lastRenderTime = Date.now();

      if (missingCells.length > 0) void prefetchMissingCells(lat, lon, missingCells);
    } finally {
      computing = false;
    }
  };

  return {
    onPositionInput(pos: LatLon | null) {
      if (!pos) return;
      latestPos = pos;
      void maybeUpdate(false);
    },
    setSpeedKmh(speedKmh: number | null) {
      currentSpeedKmh = speedKmh;
      void maybeUpdate(false);
    },
    async reset() {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      await clearMapCache(bridge);
      inflightCells.clear();
      lastLat = null;
      lastLon = null;
      latestPos = null;
      currentSpeedKmh = null;
      lastRenderTime = 0;
      statusText = 'WAIT GPS';
      lastRenderedKey = `empty:${statusText}`;
      const bytes = await renderRoadLinesPngBytes(null, null, [], statusText);
      if (bytes.length > 0) await sendPngBytes(bytes);
    },
    async start() {
      startMemoryCacheDisplayLoop();
      const bytes = await renderRoadLinesPngBytes(null, null, [], statusText);
      if (bytes.length > 0) await sendPngBytes(bytes);
      if (pollInterval === null) {
        pollInterval = setInterval(() => {
          void maybeUpdate(false);
        }, MAP_POLL_MS);
      }
    },
    stop() {
      if (memoryCacheStatsTimer !== null) {
        clearInterval(memoryCacheStatsTimer);
        memoryCacheStatsTimer = null;
      }
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (pollInterval !== null) {
        clearInterval(pollInterval);
        pollInterval = null;
      }
    },
  };
}