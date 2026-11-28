import {
  waitForEvenAppBridge,
  CreateStartUpPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  ImageContainerProperty,
  ImageRawDataUpdate,
  AppLocationAccuracy,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk';

interface LatLon {
  lat: number;
  lon: number;
}

interface RoadWay {
  highway: string;
  points: LatLon[];
}

interface RoadCacheCell {
  key: string;
  lat: number;
  lon: number;
  roads: RoadWay[];
  byteSize: number;
  updatedAt: number;
}

interface BridgeStorageLike {
  getLocalStorage?: (key: string) => Promise<string | null | undefined>;
  setLocalStorage?: (key: string, value: string) => Promise<unknown>;
}

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const memoryCache = new Map<string, RoadCacheCell>();
const inflightCells = new Set<string>();

let totalCacheBytes = 0;
let currentMemo = '';
let currentSpeedText = '-- km/h';
let lastSentSpeedText = '';
let lastExitDialogAt = 0;
let initStarted = false;

let mapStatusText = 'WAIT GPS';
let lastMapRenderTime = 0;
let lastMapLat: number | null = null;
let lastMapLon: number | null = null;
let lastRenderedKey = '';
let isRenderingMap = false;

let speedCanvas: HTMLCanvasElement | null = null;
let speedCtx: CanvasRenderingContext2D | null = null;
let mapCanvas: HTMLCanvasElement | null = null;
let mapCtx: CanvasRenderingContext2D | null = null;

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

async function readStorage(bridge: BridgeStorageLike, key: string): Promise<string> {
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

async function writeStorage(bridge: BridgeStorageLike, key: string, value: string): Promise<boolean> {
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

function formatReiwa(date: Date): string {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  if (year < 2019 || (year === 2019 && month < 5)) return `${year}年`;
  const reiwa = year - 2018;
  return reiwa === 1 ? '令和元年' : `令和 ${reiwa} 年`;
}

function getDateText(now = new Date()): string {
  const days = ['日', '月', '火', '水', '木', '金', '土'];
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${formatReiwa(now)} ${y}/${m}/${d} (${days[now.getDay()]})`;
}

function getTimeText(now = new Date()): string {
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function formatSpeedKmh(speedMps: unknown): string {
  const num = typeof speedMps === 'string' ? Number(speedMps) : speedMps;
  if (typeof num !== 'number' || Number.isNaN(num) || num < 0) return '-- km/h';
  return `${Math.round(num * 3.6)} km/h`;
}

function extractLatLon(loc: unknown): LatLon | null {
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

function calcDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const r1 = (lat1 * Math.PI) / 180;
  const r2 = (lat2 * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(r1) * Math.cos(r2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getCellKey(lat: number, lon: number): string {
  return `${Math.floor(lat / 0.01)}_${Math.floor(lon / 0.01)}`;
}

function getCellCenter(lat: number, lon: number): LatLon {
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

async function persistMapCache(bridge: BridgeStorageLike): Promise<void> {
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

async function hydrateMapCache(bridge: BridgeStorageLike): Promise<void> {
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
      const size = estimateRoadsBytes(cell.roads);
      if (totalCacheBytes + size > 209715200) break;
      memoryCache.set(cell.key, {
        key: cell.key,
        lat: cell.lat,
        lon: cell.lon,
        roads: cell.roads,
        byteSize: size,
        updatedAt: typeof cell.updatedAt === 'number' ? cell.updatedAt : Date.now(),
      });
      totalCacheBytes += size;
    }
  } catch {
    // 破損データは無視
  }
}

function putMemoryCell(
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

function collectCachedRoadsAround(lat: number, lon: number): {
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

function getSpeedContext(): CanvasRenderingContext2D | null {
  if (!speedCanvas) {
    speedCanvas = document.createElement('canvas');
    speedCanvas.width = 176;
    speedCanvas.height = 76;
    speedCtx = speedCanvas.getContext('2d');
  }
  return speedCtx;
}

function getMapContext(): CanvasRenderingContext2D | null {
  if (!mapCanvas) {
    mapCanvas = document.createElement('canvas');
    mapCanvas.width = 100;
    mapCanvas.height = 100;
    mapCtx = mapCanvas.getContext('2d');
  }
  return mapCtx;
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<number[]> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return [];
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}

async function renderSpeedPngBytes(speedText: string): Promise<number[]> {
  const ctx = getSpeedContext();
  if (!ctx || !speedCanvas) return [];

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, 176, 76);

  const match = speedText.match(/^(\d+|--)\s*(km\/h)$/);
  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  if (match) {
    const [, val, unit] = match;
    ctx.font = 'bold 42px monospace';
    ctx.fillText(val, 4, 40);

    const w = ctx.measureText(val).width;
    ctx.font = 'bold 16px monospace';
    ctx.fillText(unit, 8 + w, 46);
  } else {
    ctx.font = 'bold 26px monospace';
    ctx.fillText(speedText, 4, 39);
  }

  return canvasToPngBytes(speedCanvas);
}

function parseOverpassRoads(json: unknown): RoadWay[] {
  const roads: RoadWay[] = [];
  const data = json as {
    elements?: Array<{
      type?: unknown;
      geometry?: Array<{ lat?: unknown; lon?: unknown }>;
      tags?: { highway?: unknown };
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
        roads.push({
          highway: String(el.tags?.highway ?? 'residential'),
          points,
        });
      }
    }
  }
  return roads;
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchNearbyRoads(lat: number, lon: number): Promise<RoadWay[] | null> {
  const query = `[out:json][timeout:6];way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)$"](around:600,${lat},${lon});out geom;`;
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

async function renderRoadLinesPngBytes(
  lat: number | null,
  lon: number | null,
  roads: RoadWay[]
): Promise<number[]> {
  const ctx = getMapContext();
  if (!ctx || !mapCanvas) return [];

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, 100, 100);

  if (lat !== null && lon !== null && roads.length > 0) {
    const lonScale = 111320 * Math.cos((lat * Math.PI) / 180) * (50 / 160);
    const latScale = 111320 * (50 / 160);

    ctx.strokeStyle = '#FFFFFF';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (const road of roads) {
      const pts = road.points.map((pt) => ({
        x: 50 + (pt.lon - lon) * lonScale,
        y: 50 + (lat - pt.lat) * latScale,
      }));
      if (!pts.some((p) => p.x >= -40 && p.x <= 140 && p.y >= -40 && p.y <= 140)) continue;

      ctx.lineWidth =
        road.highway === 'motorway' || road.highway === 'trunk' || road.highway === 'primary'
          ? 3
          : road.highway === 'secondary' || road.highway === 'tertiary'
            ? 2
            : 1.3;

      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        if (i === 0) ctx.moveTo(pts[i].x, pts[i].y);
        else ctx.lineTo(pts[i].x, pts[i].y);
      }
      ctx.stroke();
    }
  } else if (mapStatusText) {
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '10px monospace';
    ctx.fillText(mapStatusText, 6, 14);
  }

  ctx.fillStyle = '#000000';
  ctx.beginPath();
  ctx.arc(50, 50, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(50, 50, 3, 0, Math.PI * 2);
  ctx.fill();

  return canvasToPngBytes(mapCanvas);
}

function buildMapRenderKey(lat: number, lon: number, roadCount: number): string {
  return `${Math.round(lat * 100000)}:${Math.round(lon * 100000)}:${roadCount}:${mapStatusText}`;
}

function isDoubleTapEvent(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const ev = event as {
    textEvent?: { eventType?: unknown };
    sysEvent?: { eventType?: unknown };
  };
  const t = ev.textEvent?.eventType;
  const s = ev.sysEvent?.eventType;
  return (
    t === OsEventTypeList.DOUBLE_CLICK_EVENT ||
    s === OsEventTypeList.DOUBLE_CLICK_EVENT ||
    t === 3 ||
    s === 3
  );
}

async function main() {
  if (initStarted) return;
  initStarted = true;

  const bridge = await waitForEvenAppBridge();
  const storageBridge = bridge as unknown as BridgeStorageLike;

  currentMemo = await readStorage(storageBridge, 'even-g2-memo');
  await hydrateMapCache(storageBridge);

  const inputEl = document.getElementById('memo-input') as HTMLTextAreaElement | null;
  const sendBtn = document.getElementById('memo-send') as HTMLButtonElement | null;
  if (inputEl) inputEl.value = currentMemo;

  sendBtn?.addEventListener('click', () => {
    if (!inputEl) return;
    currentMemo = inputEl.value;
    void writeStorage(storageBridge, 'even-g2-memo', currentMemo);
    void bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: 3,
        containerName: 'memo-container',
        content: currentMemo,
      })
    );
  });

  const now0 = new Date();
  await bridge.createStartUpPageContainer(
    new CreateStartUpPageContainer({
      containerTotalNum: 5,
      textObject: [
        new TextContainerProperty({
          xPosition: 0,
          yPosition: 24,
          width: 360,
          height: 52,
          containerID: 1,
          containerName: 'date-container',
          content: getDateText(now0),
          isEventCapture: 0,
        }),
        new TextContainerProperty({
          xPosition: 496,
          yPosition: 24,
          width: 180,
          height: 52,
          containerID: 2,
          containerName: 'time-container',
          content: getTimeText(now0),
          isEventCapture: 0,
        }),
        new TextContainerProperty({
          xPosition: 0,
          yPosition: 58,
          width: 576,
          height: 112,
          containerID: 3,
          containerName: 'memo-container',
          content: currentMemo,
          isEventCapture: 1,
        }),
      ],
      imageObject: [
        new ImageContainerProperty({
          xPosition: 0,
          yPosition: 235,
          width: 176,
          height: 76,
          containerID: 4,
          containerName: 'speed-container',
        }),
        new ImageContainerProperty({
          xPosition: 476,
          yPosition: 188,
          width: 100,
          height: 100,
          containerID: 5,
          containerName: 'map-container',
        }),
      ],
    })
  );

  const pushSpeedPng = async (speedText: string) => {
    if (speedText === lastSentSpeedText) return;
    const pngBytes = await renderSpeedPngBytes(speedText);
    if (pngBytes.length === 0) return;
    try {
      await bridge.updateImageRawData(
        new ImageRawDataUpdate({
          containerID: 4,
          containerName: 'speed-container',
          imageData: pngBytes,
        })
      );
      lastSentSpeedText = speedText;
    } catch (err) {
      console.warn('[Speed] Image update failed:', err);
    }
  };

  const pushMapPng = async (pngBytes: number[]) => {
    if (pngBytes.length === 0) return;
    try {
      await bridge.updateImageRawData(
        new ImageRawDataUpdate({
          containerID: 5,
          containerName: 'map-container',
          imageData: pngBytes,
        })
      );
    } catch (err) {
      console.warn('[Map] Image update failed:', err);
    }
  };

  await pushSpeedPng(currentSpeedText);
  await pushMapPng(await renderRoadLinesPngBytes(null, null, []));

  const prefetchMissingCells = async (
    lat: number,
    lon: number,
    missingCells: Array<{ key: string; center: LatLon }>
  ) => {
    const currentKey = getCellKey(lat, lon);
    const ordered = [...missingCells].sort((a, b) =>
      a.key === currentKey ? -1 : b.key === currentKey ? 1 : 0
    );
    const target = ordered.find((c) => !inflightCells.has(c.key));
    if (!target) return;

    inflightCells.add(target.key);
    try {
      const fetched = await fetchNearbyRoads(target.center.lat, target.center.lon);
      if (fetched !== null && fetched.length > 0) {
        putMemoryCell(storageBridge, target.key, target.center.lat, target.center.lon, fetched);
        const updated = collectCachedRoadsAround(lat, lon);
        mapStatusText = updated.roads.length > 0 ? '' : '0 ROADS';
        const afterKey = buildMapRenderKey(lat, lon, updated.roads.length);
        if (afterKey !== lastRenderedKey) {
          await pushMapPng(await renderRoadLinesPngBytes(lat, lon, updated.roads));
          lastRenderedKey = afterKey;
        }
      } else if (fetched !== null && fetched.length === 0 && memoryCache.size === 0) {
        mapStatusText = '0 ROADS';
      } else if (fetched === null && memoryCache.size === 0) {
        mapStatusText = 'API ERR';
      }
    } finally {
      inflightCells.delete(target.key);
    }
  };

  const maybeUpdateMap = async (lat: number, lon: number) => {
    if (isRenderingMap) return;
    const now = Date.now();
    const isFirst = lastMapLat === null || lastMapLon === null;
    const movedEnough = !isFirst && calcDistanceMeters(lastMapLat!, lastMapLon!, lat, lon) >= 5;
    const timeEnough = now - lastMapRenderTime >= 1000;

    if (!isFirst && (!movedEnough || !timeEnough)) return;

    isRenderingMap = true;
    try {
      const { roads, missingCells } = collectCachedRoadsAround(lat, lon);
      mapStatusText = roads.length > 0 ? '' : missingCells.length > 0 ? 'LOADING...' : '0 ROADS';

      const key = buildMapRenderKey(lat, lon, roads.length);
      if (key !== lastRenderedKey) {
        await pushMapPng(await renderRoadLinesPngBytes(lat, lon, roads));
        lastRenderedKey = key;
      }

      lastMapLat = lat;
      lastMapLon = lon;
      lastMapRenderTime = Date.now();

      if (missingCells.length > 0) {
        void prefetchMissingCells(lat, lon, missingCells);
      }
    } finally {
      isRenderingMap = false;
    }
  };

  const rearmLocationStream = () => {
    void bridge.startAppLocationUpdates({ accuracy: AppLocationAccuracy.High });
  };

  bridge.onAppLocationChanged((loc) => {
    currentSpeedText = formatSpeedKmh(loc?.speed);
    void pushSpeedPng(currentSpeedText);

    const pos = extractLatLon(loc);
    if (pos) void maybeUpdateMap(pos.lat, pos.lon);
  });

  const clockInterval = setInterval(() => {
    const now = new Date();
    void bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: 1,
        containerName: 'date-container',
        content: getDateText(now),
      })
    );
    void bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: 2,
        containerName: 'time-container',
        content: getTimeText(now),
      })
    );
  }, 1000);

  const handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      void writeStorage(storageBridge, 'even-g2-memo', currentMemo);
      void persistMapCache(storageBridge);
      rearmLocationStream();
    }
  };

  const cleanupOnUnload = () => {
    void writeStorage(storageBridge, 'even-g2-memo', currentMemo);
    void persistMapCache(storageBridge);
    clearInterval(clockInterval);
    void bridge.stopAppLocationUpdates?.();
  };

  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pageshow', rearmLocationStream);
  window.addEventListener('pagehide', cleanupOnUnload, { once: true });
  window.addEventListener('beforeunload', cleanupOnUnload, { once: true });

  bridge.onEvenHubEvent((event) => {
    if (isDoubleTapEvent(event)) {
      const now = Date.now();
      if (now - lastExitDialogAt < 800) return;
      lastExitDialogAt = now;
      void writeStorage(storageBridge, 'even-g2-memo', currentMemo);
      void persistMapCache(storageBridge);
      void bridge.shutDownPageContainer?.(1).catch((err: unknown) => {
        console.warn('[Exit] shutDownPageContainer(1) failed:', err);
      });
    }
  });

  rearmLocationStream();
}

void main();