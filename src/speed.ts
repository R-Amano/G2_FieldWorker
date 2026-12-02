import type { LatLon } from './types';
import { calcDistanceMeters } from './map';

interface SpeedSample {
  lat: number;
  lon: number;
  timeMs: number;
}

const SPEED_COOLDOWN_MS = 100;
const SPEED_POLL_MS = 25;
const SPEED_WIDTH = 150;
const SPEED_HEIGHT = 80;

let speedCanvas: HTMLCanvasElement | null = null;
let speedCtx: CanvasRenderingContext2D | null = null;

const samples: SpeedSample[] = [];
let lastLoc: unknown = null;
let lastPos: LatLon | null = null;
let lastValidAt = 0;
let lastSpeedKmh: number | null = null;

function getSpeedContext(): CanvasRenderingContext2D | null {
  if (!speedCanvas) {
    speedCanvas = document.createElement('canvas');
    speedCanvas.width = SPEED_WIDTH;
    speedCanvas.height = SPEED_HEIGHT;
    speedCtx = speedCanvas.getContext('2d', { willReadFrequently: false });
  }
  return speedCtx;
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<number[]> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return [];
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}

function resetToZero(nowMs: number): string {
  samples.length = 0;
  lastSpeedKmh = 0;
  lastValidAt = nowMs;
  return '0';
}

function parseSdkSpeedKmh(loc: unknown): number | null {
  if (!loc || typeof loc !== 'object') return null;
  const obj = loc as { speed?: unknown; coords?: { speed?: unknown } };
  const raw = obj.speed ?? obj.coords?.speed;
  if (raw === null || raw === undefined || raw === '') return null;
  const mps = typeof raw === 'string' ? Number(raw) : raw;
  return typeof mps === 'number' && !Number.isNaN(mps) && mps >= 0 ? mps * 3.6 : null;
}

function calcInstantCoordSpeedKmh(pos: LatLon, nowMs: number): number | null {
  const prev = samples[samples.length - 1];
  if (prev && nowMs - prev.timeMs < 15) return null;

  samples.push({ lat: pos.lat, lon: pos.lon, timeMs: nowMs });
  if (samples.length > 2) samples.shift();
  if (samples.length < 2) return null;

  const dtSec = (samples[1].timeMs - samples[0].timeMs) / 1000;
  if (dtSec < 0.04 || dtSec > 4) return null;

  const distM = calcDistanceMeters(samples[0].lat, samples[0].lon, samples[1].lat, samples[1].lon);
  if (distM < 0.15) return 0;

  const kmh = (distM / dtSec) * 3.6;
  return kmh <= 300 ? kmh : null;
}

export function resolveAgileSpeedText(loc?: unknown, pos: LatLon | null = null): string {
  const nowMs = Date.now();
  if (loc !== undefined) lastLoc = loc;
  if (pos !== null) lastPos = pos;

  const activeLoc = loc !== undefined ? loc : lastLoc;
  const activePos = pos !== null ? pos : lastPos;

  const sdkKmh = parseSdkSpeedKmh(activeLoc);
  if (sdkKmh !== null && sdkKmh < 0.4) return resetToZero(nowMs);

  const coordKmh = activePos ? calcInstantCoordSpeedKmh(activePos, nowMs) : null;
  if (coordKmh === 0 && sdkKmh === null) return resetToZero(nowMs);

  const speedKmh =
    sdkKmh !== null && coordKmh !== null
      ? Math.max(sdkKmh, coordKmh)
      : (sdkKmh ?? coordKmh);

  if (speedKmh === null) {
    if (lastSpeedKmh !== null && nowMs - lastValidAt > 1200) {
      return resetToZero(nowMs);
    }
    return lastSpeedKmh !== null && nowMs - lastValidAt < 600
      ? String(Math.round(lastSpeedKmh))
      : '--';
  }

  lastSpeedKmh = speedKmh;
  lastValidAt = nowMs;
  return String(Math.round(speedKmh));
}

export async function renderSpeedPngBytes(speedText: string): Promise<number[]> {
  const ctx = getSpeedContext();
  if (!ctx || !speedCanvas) return [];

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, SPEED_WIDTH, SPEED_HEIGHT);

  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = 'bold 58px sans-serif';
  ctx.fillText(speedText.trim(), 4, SPEED_HEIGHT / 2 + 2);

  return canvasToPngBytes(speedCanvas);
}

export interface SpeedController {
  onLocationInput: (loc: unknown, pos: LatLon | null) => void;
  start: () => Promise<void>;
  stop: () => void;
}

export function createSpeedController(
  sendPngBytes: (pngBytes: number[]) => Promise<void>
): SpeedController {
  let lastSentSpeedText = '';
  let lastSpeedSentAt = 0;
  let speedUpdating = false;
  let pendingSpeedText: string | null = null;
  let speedRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pollInterval: ReturnType<typeof setInterval> | null = null;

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
      const pngBytes = await renderSpeedPngBytes(speedText);
      if (pngBytes.length > 0) {
        await sendPngBytes(pngBytes);
      }
    } catch (err) {
      console.warn('[Speed] Image update failed:', err);
    } finally {
      speedUpdating = false;
      const next = pendingSpeedText;
      pendingSpeedText = null;
      if (next && next !== lastSentSpeedText) {
        void pushSpeedText(next, false);
      }
    }
  };

  return {
    onLocationInput(loc: unknown, pos: LatLon | null) {
      void pushSpeedText(resolveAgileSpeedText(loc, pos));
    },
    async start() {
      await pushSpeedText('--', true);
      if (pollInterval === null) {
        pollInterval = setInterval(() => {
          void pushSpeedText(resolveAgileSpeedText());
        }, SPEED_POLL_MS);
      }
    },
    stop() {
      if (speedRetryTimer !== null) {
        clearTimeout(speedRetryTimer);
        speedRetryTimer = null;
      }
      if (pollInterval !== null) {
        clearInterval(pollInterval);
        pollInterval = null;
      }
    },
  };
}