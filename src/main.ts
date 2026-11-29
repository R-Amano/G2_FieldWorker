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
import type { BridgeStorageLike, LatLon } from './types';
import {
  collectCachedRoadsAround,
  getCellKey,
  getMemoryCacheSize,
  hydrateMapCache,
  persistMapCache,
  putMemoryCell,
  readStorage,
  writeStorage,
} from './storage';
import { renderSpeedPngBytes, resolveAgileSpeedText } from './speed';
import {
  buildMapRenderKey,
  calcDistanceMeters,
  extractLatLon,
  fetchNearbyRoads,
  renderRoadLinesPngBytes,
} from './map';

const SPEED_COOLDOWN_MS = 100;
const MAP_COOLDOWN_MS = 500;
const inflightCells = new Set<string>();

let currentMemo = '';
let lastSentSpeedText = '';
let lastSpeedSentAt = 0;
let speedDrawing = false;
let pendingSpeedText: string | null = null;
let lastExitDialogAt = 0;
let initStarted = false;

let mapStatusText = 'WAIT GPS';
let lastMapRenderTime = 0;
let lastMapLat: number | null = null;
let lastMapLon: number | null = null;
let lastRenderedKey = '';
let mapComputing = false;
let pendingMapPos: LatLon | null = null;
let mapSending = false;
let pendingMapPng: number[] | null = null;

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

  const persistAll = () => {
    void writeStorage(storageBridge, 'even-g2-memo', currentMemo);
    void persistMapCache(storageBridge);
  };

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
          yPosition: 230,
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

  let speedRetryTimer: ReturnType<typeof setTimeout> | null = null;

  const pushSpeedPng = async (speedText: string, force = false) => {
    if (!force && speedText === lastSentSpeedText && !speedDrawing) return;

    const now = Date.now();
    const remaining = SPEED_COOLDOWN_MS - (now - lastSpeedSentAt);
    if (!force && remaining > 0) {
      pendingSpeedText = speedText;
      if (speedRetryTimer === null) {
        speedRetryTimer = setTimeout(() => {
          speedRetryTimer = null;
          const next = pendingSpeedText;
          pendingSpeedText = null;
          if (next) void pushSpeedPng(next, false);
        }, remaining);
      }
      return;
    }

    if (speedDrawing) {
      pendingSpeedText = speedText;
      return;
    }

    if (speedRetryTimer !== null) {
      clearTimeout(speedRetryTimer);
      speedRetryTimer = null;
    }

    speedDrawing = true;
    lastSentSpeedText = speedText;
    lastSpeedSentAt = Date.now();
    try {
      const pngBytes = await renderSpeedPngBytes(speedText);
      if (pngBytes.length > 0) {
        await bridge.updateImageRawData(
          new ImageRawDataUpdate({
            containerID: 4,
            containerName: 'speed-container',
            imageData: pngBytes,
          })
        );
      }
    } catch (err) {
      console.warn('[Speed] Image update failed:', err);
    } finally {
      speedDrawing = false;
      const next = pendingSpeedText;
      pendingSpeedText = null;
      if (next && next !== lastSentSpeedText) {
        void pushSpeedPng(next, false);
      }
    }
  };

  const pushMapPng = async (pngBytes: number[]) => {
    if (pngBytes.length === 0) return;

    if (mapSending) {
      pendingMapPng = pngBytes;
      return;
    }

    mapSending = true;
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
    } finally {
      mapSending = false;
      const next = pendingMapPng;
      pendingMapPng = null;
      if (next) {
        void pushMapPng(next);
      }
    }
  };

  await pushSpeedPng('-- km/h', true);
  await pushMapPng(await renderRoadLinesPngBytes(null, null, [], mapStatusText));

  const prefetchMissingCells = async (
    lat: number,
    lon: number,
    missingCells: Array<{ key: string; center: LatLon }>
  ) => {
    const currentKey = getCellKey(lat, lon);
    const target = [...missingCells]
      .sort((a, b) => (a.key === currentKey ? -1 : b.key === currentKey ? 1 : 0))
      .find((c) => !inflightCells.has(c.key));
    if (!target) return;

    inflightCells.add(target.key);
    try {
      const fetched = await fetchNearbyRoads(target.center.lat, target.center.lon);
      if (fetched !== null && fetched.length > 0) {
        putMemoryCell(storageBridge, target.key, target.center.lat, target.center.lon, fetched);
        const updated = collectCachedRoadsAround(lat, lon);
        mapStatusText = updated.roads.length > 0 ? '' : '0 ROADS';
        const afterKey = buildMapRenderKey(lat, lon, updated.roads.length, mapStatusText);
        if (afterKey !== lastRenderedKey) {
          lastRenderedKey = afterKey;
          void pushMapPng(await renderRoadLinesPngBytes(lat, lon, updated.roads, mapStatusText));
        }
      } else if (fetched !== null && fetched.length === 0 && getMemoryCacheSize() === 0) {
        mapStatusText = '0 ROADS';
      } else if (fetched === null && getMemoryCacheSize() === 0) {
        mapStatusText = 'API ERR';
      }
    } finally {
      inflightCells.delete(target.key);
    }
  };

  const maybeUpdateMap = async (lat: number, lon: number) => {
    if (mapComputing) {
      pendingMapPos = { lat, lon };
      return;
    }

    const now = Date.now();
    const isFirst = lastMapLat === null || lastMapLon === null;
    if (!isFirst && (calcDistanceMeters(lastMapLat!, lastMapLon!, lat, lon) < 2 || now - lastMapRenderTime < MAP_COOLDOWN_MS)) {
      return;
    }

    mapComputing = true;
    try {
      const { roads, missingCells } = collectCachedRoadsAround(lat, lon);
      mapStatusText = roads.length > 0 ? '' : missingCells.length > 0 ? 'LOADING...' : '0 ROADS';

      const key = buildMapRenderKey(lat, lon, roads.length, mapStatusText);
      if (key !== lastRenderedKey) {
        lastRenderedKey = key;
        void pushMapPng(await renderRoadLinesPngBytes(lat, lon, roads, mapStatusText));
      }

      lastMapLat = lat;
      lastMapLon = lon;
      lastMapRenderTime = Date.now();

      if (missingCells.length > 0) void prefetchMissingCells(lat, lon, missingCells);
    } finally {
      mapComputing = false;
      const nextPos = pendingMapPos;
      pendingMapPos = null;
      if (nextPos) {
        void maybeUpdateMap(nextPos.lat, nextPos.lon);
      }
    }
  };

  const rearmLocationStream = () => {
    void bridge.startAppLocationUpdates({ accuracy: AppLocationAccuracy.High });
  };

  const handleLocationInput = (loc: unknown) => {
    const pos = extractLatLon(loc);
    void pushSpeedPng(resolveAgileSpeedText(loc, pos));
    if (pos) void maybeUpdateMap(pos.lat, pos.lon);
  };

  bridge.onAppLocationChanged(handleLocationInput);

  let geoWatchId: number | null = null;
  if ('geolocation' in navigator) {
    geoWatchId = navigator.geolocation.watchPosition(
      handleLocationInput,
      () => { },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 5000 }
    );
  }

  const speedPollInterval = setInterval(() => {
    void pushSpeedPng(resolveAgileSpeedText());
  }, 16);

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
      persistAll();
      rearmLocationStream();
    }
  };

  const cleanupOnUnload = () => {
    persistAll();
    if (speedRetryTimer !== null) {
      clearTimeout(speedRetryTimer);
      speedRetryTimer = null;
    }
    clearInterval(speedPollInterval);
    clearInterval(clockInterval);
    if (geoWatchId !== null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(geoWatchId);
      geoWatchId = null;
    }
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
      persistAll();
      void bridge.shutDownPageContainer?.(1).catch((err: unknown) => {
        console.warn('[Exit] shutDownPageContainer(1) failed:', err);
      });
    }
  });

  rearmLocationStream();
}

void main();