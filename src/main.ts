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
  clearMapCache,
  collectCachedRoadsAround,
  getCellKey,
  getMemoryCacheSize,
  hydrateMapCache,
  persistMapCache,
  putMemoryCell,
  readStorage,
  writeStorage,
} from './storage';
import { resolveAgileSpeedText } from './speed';
import {
  buildMapRenderKey,
  calcBearingDeg,
  calcDistanceMeters,
  extractLatLon,
  fetchNearbyRoads,
  renderRoadLinesPngBytes,
} from './map';

const SPEED_COOLDOWN_MS = 100;
const MAP_COOLDOWN_MS = 500;
const SPEED_POLL_MS = 25;
const HEADING_UPDATE_THRESHOLD_DEG = 5;
const MIN_BEARING_MOVE_METERS = 3;
const HEADING_SMOOTH_FACTOR = 0.45;
const inflightCells = new Set<string>();

let currentMemo = '';
let lastSentSpeedText = '';
let lastSpeedSentAt = 0;
let speedUpdating = false;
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

// 進行方向を計算するための直前座標と、目標方位角／表示用補間方位角
let lastBearingPos: LatLon | null = null;
let targetHeadingDeg = 0;
let confirmedHeadingDeg = 0;

// グラスのバッテリー残量（0〜100、未取得時は null）
let glassesBatteryPercent: number | null = null;
let lastSentDateText = '';
let dateUpdating = false;

function getDateText(now = new Date(), batteryPercent: number | null = glassesBatteryPercent): string {
  const days = ['日', '月', '火', '水', '木', '金', '土'];
  const base = `${now.getMonth() + 1}月${now.getDate()}日(${days[now.getDay()]})`;
  if (batteryPercent === null || !Number.isFinite(batteryPercent)) {
    return base;
  }
  const clamped = Math.max(0, Math.min(100, Math.round(batteryPercent)));
  return `${base}\u3000${clamped}%`;
}

function getTimeText(now = new Date()): string {
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function extractBatteryPercent(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const candidates: unknown[] = [
    obj.battery,
    obj.batteryLevel,
    obj.battery_level,
    (obj.deviceInfo as Record<string, unknown> | undefined)?.battery,
    (obj.status as Record<string, unknown> | undefined)?.battery,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c >= 0 && c <= 100) {
      return c;
    }
    if (typeof c === 'string' && c.trim() !== '') {
      const n = Number(c.replace('%', '').trim());
      if (Number.isFinite(n) && n >= 0 && n <= 100) return n;
    }
  }
  return null;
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

function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

// 符号付き最短角差（-180 〜 +180）
function signedAngleDiffDeg(fromDeg: number, toDeg: number): number {
  const diff = (normalizeDeg(toDeg) - normalizeDeg(fromDeg) + 540) % 360 - 180;
  return diff;
}

function stepSmoothHeading(currentDeg: number, goalDeg: number, factor: number): number {
  const delta = signedAngleDiffDeg(currentDeg, goalDeg);
  if (Math.abs(delta) < 1.5) return normalizeDeg(goalDeg);
  return normalizeDeg(currentDeg + delta * factor);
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
  const clearBtn = document.getElementById('cache-clear') as HTMLButtonElement | null;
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
  const initialDateText = getDateText(now0, glassesBatteryPercent);
  lastSentDateText = initialDateText;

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
          content: initialDateText,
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
        new TextContainerProperty({
          xPosition: 10,
          yPosition: 185,
          width: 100,
          height: 30,
          containerID: 4,
          containerName: 'speed-container',
          content: ' -- km/h',
          isEventCapture: 0,
          borderWidth: 1,
          borderColor: 15,
        }),
      ],
      imageObject: [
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

  const syncDateTextIfChanged = async (now = new Date(), force = false) => {
    const nextText = getDateText(now, glassesBatteryPercent);
    if (!force && (nextText === lastSentDateText || dateUpdating)) return;
    dateUpdating = true;
    lastSentDateText = nextText;
    try {
      await bridge.textContainerUpgrade(
        new TextContainerUpgrade({
          containerID: 1,
          containerName: 'date-container',
          content: nextText,
        })
      );
    } catch (err) {
      console.warn('[Date] Text update failed:', err);
    } finally {
      dateUpdating = false;
    }
  };

  const applyBatteryPercent = (pct: number | null) => {
    if (pct === null) return;
    const rounded = Math.max(0, Math.min(100, Math.round(pct)));
    if (rounded === glassesBatteryPercent) return;
    glassesBatteryPercent = rounded;
    void syncDateTextIfChanged(new Date(), false);
  };

  const bridgeAny = bridge as unknown as {
    getDeviceInfo?: () => Promise<unknown>;
    onDeviceStatusChanged?: (cb: (status: unknown) => void) => (() => void) | void;
  };

  if (typeof bridgeAny.getDeviceInfo === 'function') {
    void bridgeAny.getDeviceInfo()
      .then((info) => applyBatteryPercent(extractBatteryPercent(info)))
      .catch(() => { });
  }

  const unsubscribeDeviceStatus =
    typeof bridgeAny.onDeviceStatusChanged === 'function'
      ? bridgeAny.onDeviceStatusChanged((status) => {
        applyBatteryPercent(extractBatteryPercent(status));
      })
      : undefined;

  let speedRetryTimer: ReturnType<typeof setTimeout> | null = null;

  const pushSpeedText = async (speedText: string, force = false) => {
    if (!force && speedText === lastSentSpeedText && !speedUpdating) return;

    const now = Date.now();
    const remaining = SPEED_COOLDOWN_MS - (now - lastSpeedSentAt);
    if (!force && remaining > 0) {
      pendingSpeedText = speedText;
      if (speedRetryTimer === null) {
        speedRetryTimer = setTimeout(() => {
          speedRetryTimer = null;
          const next = pendingSpeedText;
          pendingSpeedText = null;
          if (next) void pushSpeedText(next, false);
        }, remaining);
      }
      return;
    }

    if (speedUpdating) {
      pendingSpeedText = speedText;
      return;
    }

    if (speedRetryTimer !== null) {
      clearTimeout(speedRetryTimer);
      speedRetryTimer = null;
    }

    speedUpdating = true;
    lastSentSpeedText = speedText;
    lastSpeedSentAt = Date.now();
    try {
      await bridge.textContainerUpgrade(
        new TextContainerUpgrade({
          containerID: 4,
          containerName: 'speed-container',
          content: speedText,
        })
      );
    } catch (err) {
      console.warn('[Speed] Text update failed:', err);
    } finally {
      speedUpdating = false;
      const next = pendingSpeedText;
      pendingSpeedText = null;
      if (next && next !== lastSentSpeedText) {
        void pushSpeedText(next, false);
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
      const status = await bridge.updateImageRawData(
        new ImageRawDataUpdate({
          containerID: 5,
          containerName: 'map-container',
          imageData: pngBytes,
        })
      );
      if (typeof status === 'string' && status !== 'success') {
        console.warn('[Map] Image update status:', status);
      }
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

  await pushSpeedText(' -- km/h', true);
  await pushMapPng(await renderRoadLinesPngBytes(null, null, [], mapStatusText, confirmedHeadingDeg));

  clearBtn?.addEventListener('click', () => {
    if (!clearBtn) return;
    clearBtn.disabled = true;
    void (async () => {
      try {
        await clearMapCache(storageBridge);
        inflightCells.clear();
        lastMapLat = null;
        lastMapLon = null;
        lastBearingPos = null;
        lastMapRenderTime = 0;
        lastRenderedKey = '';
        pendingMapPos = null;
        mapStatusText = 'WAIT GPS';
        await pushMapPng(
          await renderRoadLinesPngBytes(null, null, [], mapStatusText, confirmedHeadingDeg)
        );
        clearBtn.textContent = '地図キャッシュを削除しました';
      } catch (err) {
        console.warn('[Cache] Clear failed:', err);
        clearBtn.textContent = '削除に失敗しました';
      } finally {
        setTimeout(() => {
          clearBtn.textContent = '地図キャッシュを削除';
          clearBtn.disabled = false;
        }, 1500);
      }
    })();
  });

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
        const afterKey = buildMapRenderKey(
          lat,
          lon,
          updated.roads.length,
          mapStatusText,
          confirmedHeadingDeg
        );
        if (afterKey !== lastRenderedKey) {
          lastRenderedKey = afterKey;
          void pushMapPng(
            await renderRoadLinesPngBytes(lat, lon, updated.roads, mapStatusText, confirmedHeadingDeg)
          );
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

  const maybeUpdateMap = async (lat: number, lon: number, forceByHeading = false) => {
    if (mapComputing) {
      pendingMapPos = { lat, lon };
      return;
    }

    const now = Date.now();
    const isFirst = lastMapLat === null || lastMapLon === null;
    const movedEnough = isFirst || calcDistanceMeters(lastMapLat!, lastMapLon!, lat, lon) >= 2;
    const cooldownPassed = isFirst || now - lastMapRenderTime >= MAP_COOLDOWN_MS;

    if (!cooldownPassed || (!movedEnough && !forceByHeading)) {
      return;
    }

    mapComputing = true;
    try {
      const nextSmoothed = stepSmoothHeading(
        confirmedHeadingDeg,
        targetHeadingDeg,
        HEADING_SMOOTH_FACTOR
      );
      if (Math.abs(signedAngleDiffDeg(confirmedHeadingDeg, nextSmoothed)) >= 1) {
        confirmedHeadingDeg = nextSmoothed;
      }

      const { roads, missingCells } = collectCachedRoadsAround(lat, lon);
      mapStatusText = roads.length > 0 ? '' : missingCells.length > 0 ? 'LOADING...' : '0 ROADS';

      const key = buildMapRenderKey(
        lat,
        lon,
        roads.length,
        mapStatusText,
        confirmedHeadingDeg
      );
      if (key !== lastRenderedKey) {
        lastRenderedKey = key;
        void pushMapPng(
          await renderRoadLinesPngBytes(lat, lon, roads, mapStatusText, confirmedHeadingDeg)
        );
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
        void maybeUpdateMap(nextPos.lat, nextPos.lon, false);
      }
    }
  };

  const acceptConfirmedHeading = (nextDeg: number) => {
    const normalized = normalizeDeg(nextDeg);
    if (Math.abs(signedAngleDiffDeg(targetHeadingDeg, normalized)) >= HEADING_UPDATE_THRESHOLD_DEG) {
      targetHeadingDeg = normalized;
      if (lastMapLat !== null && lastMapLon !== null) {
        void maybeUpdateMap(lastMapLat, lastMapLon, true);
      }
    }
  };

  const rearmLocation = () => {
    void bridge.startAppLocationUpdates({
      accuracy: AppLocationAccuracy.High,
      intervalMs: 500,
      distanceFilter: 2,
    });
  };

  const handleLocationInput = (loc: unknown) => {
    const pos = extractLatLon(loc);
    void pushSpeedText(resolveAgileSpeedText(loc, pos));

    if (pos) {
      if (!lastBearingPos) {
        lastBearingPos = pos;
      } else {
        const movedMeters = calcDistanceMeters(
          lastBearingPos.lat,
          lastBearingPos.lon,
          pos.lat,
          pos.lon
        );
        if (movedMeters >= MIN_BEARING_MOVE_METERS) {
          const bearing = calcBearingDeg(
            lastBearingPos.lat,
            lastBearingPos.lon,
            pos.lat,
            pos.lon
          );
          lastBearingPos = pos;
          acceptConfirmedHeading(bearing);
        }
      }
      void maybeUpdateMap(pos.lat, pos.lon, false);
    }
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
    void pushSpeedText(resolveAgileSpeedText());
  }, SPEED_POLL_MS);

  const smoothHeadingInterval = setInterval(() => {
    if (lastMapLat === null || lastMapLon === null) return;
    if (Math.abs(signedAngleDiffDeg(confirmedHeadingDeg, targetHeadingDeg)) < 1.5) return;
    void maybeUpdateMap(lastMapLat, lastMapLon, true);
  }, MAP_COOLDOWN_MS);

  const clockInterval = setInterval(() => {
    const now = new Date();
    void bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: 2,
        containerName: 'time-container',
        content: getTimeText(now),
      })
    );
    void syncDateTextIfChanged(now, false);
  }, 1000);

  const handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      persistAll();
      rearmLocation();
      if (typeof bridgeAny.getDeviceInfo === 'function') {
        void bridgeAny.getDeviceInfo()
          .then((info) => applyBatteryPercent(extractBatteryPercent(info)))
          .catch(() => { });
      }
    }
  };

  const cleanupOnUnload = () => {
    persistAll();
    if (typeof unsubscribeDeviceStatus === 'function') {
      unsubscribeDeviceStatus();
    }
    if (speedRetryTimer !== null) {
      clearTimeout(speedRetryTimer);
      speedRetryTimer = null;
    }
    clearInterval(speedPollInterval);
    clearInterval(smoothHeadingInterval);
    clearInterval(clockInterval);
    if (geoWatchId !== null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(geoWatchId);
      geoWatchId = null;
    }
    void bridge.stopAppLocationUpdates?.();
  };

  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pageshow', rearmLocation);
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

  rearmLocation();
}

void main();