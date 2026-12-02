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
import { readStorage, writeStorage } from './storage';
import { createSpeedController, getLastSpeedKmh } from './speed';
import {
  createMapController,
  extractLatLon,
  hydrateMapCache,
  persistMapCache,
  type BridgeStorageLike,
} from './map';

let currentMemo = '';
let lastExitDialogAt = 0;
let initStarted = false;
let mapSending = false;
let pendingMapPng: number[] | null = null;
let glassesBatteryPercent: number | null = null;
let lastSentDateText = '';
let dateUpdating = false;

function getDateText(now = new Date(), batteryPercent: number | null = glassesBatteryPercent): string {
  const days = ['日', '月', '火', '水', '木', '金', '土'];
  const base = `${now.getMonth() + 1}月${now.getDate()}日(${days[now.getDay()]})`;
  if (batteryPercent === null || !Number.isFinite(batteryPercent)) return base;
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
    if (typeof c === 'number' && Number.isFinite(c) && c >= 0 && c <= 100) return c;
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
      ],
      imageObject: [
        new ImageContainerProperty({
          xPosition: 10,
          yPosition: 175,
          width: 150,
          height: 100,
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

  const speedController = createSpeedController(async (pngBytes) => {
    await bridge.updateImageRawData(
      new ImageRawDataUpdate({
        containerID: 4,
        containerName: 'speed-container',
        imageData: pngBytes,
      })
    );
  });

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

  const mapController = createMapController(storageBridge, pushMapPng, getLastSpeedKmh);

  await speedController.start();
  await mapController.start();

  clearBtn?.addEventListener('click', () => {
    if (!clearBtn) return;
    clearBtn.disabled = true;
    void (async () => {
      try {
        await mapController.reset();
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

  const rearmLocation = () => {
    void bridge.startAppLocationUpdates({
      accuracy: AppLocationAccuracy.High,
      intervalMs: 500,
      distanceFilter: 2,
    });
  };

  const handleLocationInput = (loc: unknown) => {
    const pos = extractLatLon(loc);
    speedController.onLocationInput(loc, pos);
    mapController.setSpeedKmh(getLastSpeedKmh());
    mapController.onPositionInput(pos);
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
    speedController.stop();
    mapController.stop();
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