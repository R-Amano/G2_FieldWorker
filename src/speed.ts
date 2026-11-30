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
let lastLoc: unknown = null;
let lastPos: LatLon | null = null;
let lastValidAt = 0;
let lastSpeedKmh: number | null = null;

function getSpeedContext(): CanvasRenderingContext2D | null {
  if (!speedCanvas) {
    speedCanvas = document.createElement('canvas');
    speedCanvas.width = 176;
    speedCanvas.height = 76;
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
  return ' 0 km/h';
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
      ? ` ${Math.round(lastSpeedKmh)} km/h`
      : ' -- km/h';
  }

  lastSpeedKmh = speedKmh;
  lastValidAt = nowMs;
  return ` ${Math.round(speedKmh)} km/h`;
}

export async function renderSpeedPngBytes(speedText: string): Promise<number[]> {
  const ctx = getSpeedContext();
  if (!ctx || !speedCanvas) return [];

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, 176, 76);

  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  const match = speedText.match(/^(\d+|--)\s*(km\/h)$/);
  if (match) {
    ctx.font = 'bold 42px monospace';
    ctx.fillText(match[1], 4, 40);

    const w = ctx.measureText(match[1]).width;
    ctx.font = 'bold 16px monospace';
    ctx.fillText('km/h', 8 + w, 46);
  } else {
    ctx.font = 'bold 26px monospace';
    ctx.fillText(speedText, 4, 39);
  }

  return canvasToPngBytes(speedCanvas);
}