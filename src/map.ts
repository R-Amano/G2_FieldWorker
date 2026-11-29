import type { LatLon, RoadWay } from './types';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

let mapCanvas: HTMLCanvasElement | null = null;
let mapCtx: CanvasRenderingContext2D | null = null;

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

export async function fetchNearbyRoads(lat: number, lon: number): Promise<RoadWay[] | null> {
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

export async function renderRoadLinesPngBytes(
  lat: number | null,
  lon: number | null,
  roads: RoadWay[],
  statusText: string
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
  } else if (statusText) {
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '10px monospace';
    ctx.fillText(statusText, 6, 14);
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

export function buildMapRenderKey(
  lat: number,
  lon: number,
  roadCount: number,
  statusText: string
): string {
  return `${Math.round(lat * 100000)}:${Math.round(lon * 100000)}:${roadCount}:${statusText}`;
}