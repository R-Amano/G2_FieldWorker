import type { LatLon } from './types';
import { calcDistanceMeters } from './map';

interface SpeedSample {
  lat: number;
  lon: number;
  timeMs: number;
}

let speedCanvas: HTMLCanvasElement | null = null;
let speedCtx: CanvasRenderingContext2D | null = null;

const samples: SpeedSample[] = [];
let smoothedKmh: number | null = null;
let lastValidAt = 0;

function getSpeedContext(): CanvasRenderingContext2D | null {
  if (!speedCanvas) {
    speedCanvas = document.createElement('canvas');
    speedCanvas.width = 176;
    speedCanvas.height = 76;
    speedCtx = speedCanvas.getContext('2d');
  }
  return speedCtx;
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<number[]> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return [];
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}

function parseSdkSpeedKmh(loc: unknown): number | null {
  if (!loc || typeof loc !== 'object') return null;
  const obj = loc as {
    speed?: unknown;
    coords?: { speed?: unknown };
  };
  const raw = obj.speed ?? obj.coords?.speed;
  const mps = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof mps !== 'number' || Number.isNaN(mps) || mps < 0) return null;
  return mps * 3.6;
}

function calcInstantCoordSpeedKmh(pos: LatLon, nowMs: number): number | null {
  const prev = samples[samples.length - 1];
  if (prev && prev.lat === pos.lat && prev.lon === pos.lon && nowMs - prev.timeMs < 300) {
    return null;
  }

  samples.push({ lat: pos.lat, lon: pos.lon, timeMs: nowMs });
  while (samples.length > 3) {
    samples.shift();
  }
  if (samples.length < 2) return null;

  const base = samples[0];
  const dtSec = (nowMs - base.timeMs) / 1000;
  if (dtSec < 0.35 || dtSec > 6) return null;

  const distM = calcDistanceMeters(base.lat, base.lon, pos.lat, pos.lon);
  // 静止時の微小揺れのみカット（約1.2m未満）
  if (distM < 1.2) return 0;

  const kmh = (distM / dtSec) * 3.6;
  return kmh <= 300 ? kmh : null;
}

export function resolveAgileSpeedText(loc: unknown, pos: LatLon | null): string {
  const nowMs = Date.now();
  const sdkKmh = parseSdkSpeedKmh(loc);
  const coordKmh = pos ? calcInstantCoordSpeedKmh(pos, nowMs) : null;

  let rawKmh: number | null = null;
  if (sdkKmh !== null && sdkKmh >= 1.5) {
    rawKmh = sdkKmh;
  } else if (coordKmh !== null && coordKmh >= 1.5) {
    // SDK側が0のまま遅延している場合でも座標移動があれば即反映
    rawKmh = coordKmh;
  } else if (sdkKmh !== null) {
    rawKmh = sdkKmh < 1.2 ? 0 : sdkKmh;
  } else if (coordKmh !== null) {
    rawKmh = coordKmh < 1.2 ? 0 : coordKmh;
  }

  if (rawKmh === null) {
    if (smoothedKmh !== null && nowMs - lastValidAt < 2000) {
      return `${Math.round(smoothedKmh)} km/h`;
    }
    return '-- km/h';
  }

  // 停止時は即0に落とし、移動時は最新値へ素早く追従（重み0.65）
  if (rawKmh === 0) {
    smoothedKmh = 0;
  } else if (smoothedKmh === null || smoothedKmh === 0) {
    smoothedKmh = rawKmh;
  } else {
    smoothedKmh = smoothedKmh * 0.35 + rawKmh * 0.65;
  }

  lastValidAt = nowMs;
  return `${Math.round(smoothedKmh)} km/h`;
}

export async function renderSpeedPngBytes(speedText: string): Promise<number[]> {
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