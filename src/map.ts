import type { LatLon, RoadWay } from './types';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const PLAYER_X = 50;
const PLAYER_Y = 72;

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

export function calcBearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r1 = (lat1 * Math.PI) / 180;
  const r2 = (lat2 * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(r2);
  const x = Math.cos(r1) * Math.sin(r2) - Math.sin(r1) * Math.cos(r2) * Math.cos(dLon);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return ((deg % 360) + 360) % 360;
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
  const timer = setTimeout(() => controller.abort(), 8000);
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
  statusText: string,
  headingDeg = 0
): Promise<number[]> {
  const ctx = getMapContext();
  if (!ctx || !mapCanvas) return [];

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, 100, 100);

  const shouldRotate = Math.abs(headingDeg) > 0.01;
  const rotRad = (-headingDeg * Math.PI) / 180;
  const cos = shouldRotate ? Math.cos(rotRad) : 1;
  const sin = shouldRotate ? Math.sin(rotRad) : 0;

  if (lat !== null && lon !== null && roads.length > 0) {
    const uniqueRoads = dedupeRoads(roads);
    const viewRadiusMeters = 100;
    const lonScale = 111320 * Math.cos((lat * Math.PI) / 180) * (50 / viewRadiusMeters);
    const latScale = 111320 * (50 / viewRadiusMeters);

    ctx.strokeStyle = '#FFFFFF';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (const road of uniqueRoads) {
      const pts: Array<{ x: number; y: number }> = [];
      let anyNearViewport = false;

      for (const pt of road.points) {
        const rawX = PLAYER_X + (pt.lon - lon) * lonScale;
        const rawY = PLAYER_Y + (lat - pt.lat) * latScale;
        let x = rawX;
        let y = rawY;
        if (shouldRotate) {
          const dx = rawX - PLAYER_X;
          const dy = rawY - PLAYER_Y;
          x = PLAYER_X + dx * cos - dy * sin;
          y = PLAYER_Y + dx * sin + dy * cos;
        }
        pts.push({ x, y });
        if (x >= -40 && x <= 140 && y >= -40 && y <= 140) {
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
  } else if (statusText) {
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '10px monospace';
    ctx.fillText(statusText, 6, 14);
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

  return canvasToPngBytes(mapCanvas);
}

export function buildMapRenderKey(
  lat: number,
  lon: number,
  roadCount: number,
  statusText: string,
  headingDeg = 0
): string {
  const roundedHeading = Math.round(headingDeg / 2) * 2;
  return `${Math.round(lat * 100000)}:${Math.round(lon * 100000)}:${roadCount}:${statusText}:${roundedHeading}`;
}