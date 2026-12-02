import { calcDistanceMeters, type LatLon } from './map';

interface SpeedSample {
  lat: number;
  lon: number;
  timeMs: number;
}

const SPEED_COOLDOWN_MS = 100;
const SPEED_POLL_MS = 25;
const SPEED_WIDTH = 150;
const SPEED_HEIGHT = 80;
const SPEED_PADDING_X = 12;

const STOP_SPEED_KMH = 1.5;
const MIN_STOP_DIST_METERS = 0.5;
const STALE_TIMEOUT_MS = 800;

let speedCanvas: HTMLCanvasElement | null = null;
let speedCtx: CanvasRenderingContext2D | null = null;

const samples: SpeedSample[] = [];
let lastLoc: unknown = null;
let lastPos: LatLon | null = null;
let lastMoveAt = 0;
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
  if (prev && nowMs - prev.timeMs < 50) return null;

  samples.push({ lat: pos.lat, lon: pos.lon, timeMs: nowMs });
  if (samples.length > 2) samples.shift();
  if (samples.length < 2) return null;

  const dtSec = (samples[1].timeMs - samples[0].timeMs) / 1000;
  if (dtSec < 0.1 || dtSec > 4) return null;

  const distM = calcDistanceMeters(samples[0].lat, samples[0].lon, samples[1].lat, samples[1].lon);
  if (distM < MIN_STOP_DIST_METERS) return 0;

  lastMoveAt = nowMs;
  const kmh = (distM / dtSec) * 3.6;
  return kmh <= 300 ? kmh : null;
}

export function getLastSpeedKmh(): number | null {
  if (lastSpeedKmh !== null && Date.now() - lastValidAt > STALE_TIMEOUT_MS) {
    return 0;
  }
  return lastSpeedKmh;
}

export function resolveAgileSpeedText(loc?: unknown, pos: LatLon | null = null): string {
  const nowMs = Date.now();
  if (loc !== undefined) lastLoc = loc;
  if (pos !== null) {
    if (!lastPos || calcDistanceMeters(lastPos.lat, lastPos.lon, pos.lat, pos.lon) >= MIN_STOP_DIST_METERS) {
      lastMoveAt = nowMs;
    }
    lastPos = pos;
  }

  const activeLoc = loc !== undefined ? loc : lastLoc;
  const activePos = pos !== null ? pos : lastPos;

  const sdkKmh = parseSdkSpeedKmh(activeLoc);
  if (sdkKmh !== null) {
    if (sdkKmh < STOP_SPEED_KMH) return resetToZero(nowMs);
    lastSpeedKmh = sdkKmh;
    lastValidAt = nowMs;
    return String(Math.round(sdkKmh));
  }

  const coordKmh = activePos ? calcInstantCoordSpeedKmh(activePos, nowMs) : null;
  if (coordKmh === 0) return resetToZero(nowMs);

  if (lastMoveAt > 0 && nowMs - lastMoveAt > STALE_TIMEOUT_MS) {
    return resetToZero(nowMs);
  }

  if (coordKmh !== null) {
    if (coordKmh < STOP_SPEED_KMH) return resetToZero(nowMs);
    lastSpeedKmh = coordKmh;
    lastValidAt = nowMs;
    return String(Math.round(coordKmh));
  }

  if (lastSpeedKmh !== null && nowMs - lastValidAt > STALE_TIMEOUT_MS) {
    return resetToZero(nowMs);
  }

  return lastSpeedKmh !== null && nowMs - lastValidAt < 600
    ? String(Math.round(lastSpeedKmh))
    : '--';
}

export async function renderSpeedPngBytes(speedText: string): Promise<number[]> {
  const ctx = getSpeedContext();
  if (!ctx || !speedCanvas) return [];

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, SPEED_WIDTH, SPEED_HEIGHT);

  const text = speedText.trim();
  const maxWidth = SPEED_WIDTH - SPEED_PADDING_X * 2;

  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = "bold 58px 'Helvetica Neue', Arial, sans-serif";
  ctx.fillText(text, SPEED_PADDING_X, SPEED_HEIGHT / 2 + 2, maxWidth);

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