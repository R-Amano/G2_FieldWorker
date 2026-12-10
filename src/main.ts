//AI用 記述ルール
//注釈は消すな
//コードは冗長で周りくどい表現を使用しない、最短経路を意識
//使用する変数が1箇所ならハードコードする
//コードは項目ごとに整理して作成すること


/*システム基盤*/
import {
  waitForEvenAppBridge,
  AppLocationAccuracy,
  TextContainerProperty,
  ImageContainerProperty,
  ImageRawDataUpdate,
  CreateStartUpPageContainer,
  TextContainerUpgrade,
} from '@evenrealities/even_hub_sdk'
import { initMemoStorage, getMemo, onMemoChange } from './storage'
import { speedCache } from './spCache'
import './end'

const bridge = await waitForEvenAppBridge()
await initMemoStorage(bridge)

await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({
    containerTotalNum: 5,
    textObject: [
      new TextContainerProperty({
        xPosition: 0, yPosition: 0,
        width: 300, height: 32,
        containerID: 1, containerName: 'day_and_btr',
      }),
      new TextContainerProperty({
        xPosition: 480, yPosition: 0,
        width: 200, height: 32,
        containerID: 2, containerName: 'time',
      }),
      new TextContainerProperty({
        xPosition: 1, yPosition: 32,
        width: 574, height: 132,
        containerID: 3, containerName: 'memo',
        content: getMemo(),
        isEventCapture: 1,
      }),
    ],
    imageObject: [
      new ImageContainerProperty({
        xPosition: 0, yPosition: 170,
        width: speedCache.width, height: speedCache.height,
        containerID: 4, containerName: 'speed',
      }),
      new ImageContainerProperty({
        xPosition: 476, yPosition: 188,
        width: 100, height: 100,
        containerID: 5, containerName: 'map',
      }),
    ],
  }),
)

//---------------------------------

/*day*/
function ra_days(date = new Date()): string {
  return `${date.getMonth() + 1}月${date.getDate()}日 (${['日', '月', '火', '水', '木', '金', '土'][date.getDay()] ?? ''})`
}

/*time*/
setInterval(() => {
  void bridge.textContainerUpgrade(
    new TextContainerUpgrade({
      containerID: 2, containerName: 'time',
      content: new Date().toTimeString().slice(0, 8),
    }),
  )
}, 1000)

/*battery & time*/
bridge.onDeviceStatusChanged((status) => {
  const lv = status.batteryLevel
  if (lv === undefined) return
  void bridge.textContainerUpgrade(
    new TextContainerUpgrade({
      containerID: 1, containerName: 'day_and_btr',
      content: `${ra_days()}  ${lv}%`,
    }),
  )
})

/*memo*/
const syncMemo = (text = getMemo()) => {
  void bridge.textContainerUpgrade(
    new TextContainerUpgrade({
      containerID: 3, containerName: 'memo',
      content: text === '' ? ' ' : text,
    }),
  )
}
onMemoChange(syncMemo)


/*速度計*/
let latestSpeedKmh: number | null = null
let lastSentSpeedKmh: number | null | undefined = undefined
//速度取得
bridge.onAppLocationChanged((loc) => {
  const mps = loc.speed
  latestSpeedKmh =
    typeof mps === 'number' && !Number.isNaN(mps) && mps >= 0 ? Math.round(mps * 3.6) : null
})
//GPS取得頻度
await bridge.startAppLocationUpdates({
  accuracy: AppLocationAccuracy.High,
  intervalMs: 250,
  distanceFilter: 0,
})
//速度イメージ送信詰まり防止
let isSendingSpeed = false
async function sendLatestSpeedImage(): Promise<void> {
  if (isSendingSpeed) return
  if (latestSpeedKmh === lastSentSpeedKmh) return
  isSendingSpeed = true
  try {
    const ts = latestSpeedKmh
    const imageData = speedCache.getImageData(ts)
    if (!imageData) return
    await bridge.updateImageRawData(
      new ImageRawDataUpdate({ containerID: 4, containerName: 'speed', imageData }),
    )
    lastSentSpeedKmh = ts
  } finally {
    isSendingSpeed = false
  }
}
//速度イメージ送信頻度
void speedCache.preload().then(() => {
  void sendLatestSpeedImage()
  setInterval(() => {
    void sendLatestSpeedImage()
  }, 300)
})

/*地図*/
//Gemini用 注意事項
//地図の実装を行う。最上記にある注意に加え、地図より上は可能な限りいじらない
//Overpass APIは世界中の利用者が使用するので多重リクエスト等に細心の注意を払うこと
//速度計のように、バックグラウンドでの計算等は厳密に、表示だけ完全に送信を終えてから次のデータを取得して表示を送信すること
//今度から地図だけコード全文だしてくれればいい。なお、地図より上に記載が必要な時は都度伝えること。
//web viewのローカルストレージや位置情報は絶対使うな。even hub SDKのものを使うこと。

interface MapWay {
  type: 'way'
  tags?: { highway?: string; railway?: string }
  geometry?: Array<{ lat: number; lon: number }>
}

interface CellRef {
  latIdx: number
  lonIdx: number
  id: string
}

const MAJOR_HIGHWAYS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary'])
const ALLOWED_HIGHWAYS = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'unclassified', 'residential', 'living_street', 'service',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
])
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
]
const cellCache = new Map<string, MapWay[]>()
const checkedStorage = new Set<string>()

let mapLat: number | null = null
let mapLon: number | null = null
let prevMapLat: number | null = null
let prevMapLon: number | null = null
let mapHeading = 0
let mapStatus = 'G'
let isFetchingMap = false
let lastFetchMs = 0
let activeAbort: AbortController | null = null
let activeCellId: string | null = null
let latestMapBytes: number[] | null = null
let mapVersion = 0
let isSendingMap = false
let lastSentMapVersion = -1

function isVisibleWay(w: MapWay): boolean {
  if (w.tags?.railway) return true
  const h = w.tags?.highway
  return typeof h === 'string' && ALLOWED_HIGHWAYS.has(h)
}

function toCell(lat: number, lon: number): CellRef {
  const latIdx = Math.floor(lat / 0.01)
  const lonIdx = Math.floor(lon / 0.01)
  return { latIdx, lonIdx, id: `even_hud_map_${latIdx}_${lonIdx}` }
}

function getSurroundingCells(lat: number, lon: number): CellRef[] {
  const cur = toCell(lat, lon)
  const list: CellRef[] = [cur]
  for (let dLat = -1; dLat <= 1; dLat++) {
    for (let dLon = -1; dLon <= 1; dLon++) {
      if (dLat === 0 && dLon === 0) continue
      const latIdx = cur.latIdx + dLat
      const lonIdx = cur.lonIdx + dLon
      list.push({ latIdx, lonIdx, id: `even_hud_map_${latIdx}_${lonIdx}` })
    }
  }
  return list
}

function dedupeWays(ways: MapWay[]): MapWay[] {
  const seen = new Set<string>()
  const out: MapWay[] = []
  for (const w of ways) {
    if (!isVisibleWay(w)) continue
    const g = w.geometry
    if (!g || g.length < 2) continue
    const f = g[0]!
    const l = g[g.length - 1]!
    const kind = w.tags?.railway ? `r:${w.tags.railway}` : `h:${w.tags?.highway ?? ''}`
    const a = `${Math.round(f.lat * 1e5)},${Math.round(f.lon * 1e5)}`
    const b = `${Math.round(l.lat * 1e5)},${Math.round(l.lon * 1e5)}`
    const key = `${kind}|${g.length}|${a < b ? `${a}>${b}` : `${b}>${a}`}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(w)
  }
  return out
}

async function loadCellFromStorage(cell: CellRef): Promise<boolean> {
  if (cellCache.has(cell.id)) return true
  if (checkedStorage.has(cell.id)) return false
  checkedStorage.add(cell.id)
  try {
    const raw = await bridge.getLocalStorage(cell.id)
    if (!raw) return false
    cellCache.set(cell.id, dedupeWays(JSON.parse(raw) as MapWay[]))
    return true
  } catch {
    return false
  }
}

async function saveCellToStorage(cell: CellRef, ways: MapWay[]): Promise<void> {
  const unique = dedupeWays(ways)
  cellCache.set(cell.id, unique)
  checkedStorage.add(cell.id)
  try {
    await bridge.setLocalStorage(cell.id, JSON.stringify(unique))
  } catch {
    //保存失敗時はメモリ上のセルのみ維持
  }
}

function metersPerDeg(lat: number): { mLat: number; mLon: number } {
  return { mLat: 111320, mLon: 111320 * Math.cos((lat * Math.PI) / 180) }
}

bridge.onAppLocationChanged((loc) => {
  const lat = typeof loc.latitude === 'number' && !Number.isNaN(loc.latitude) ? loc.latitude : null
  const lon = typeof loc.longitude === 'number' && !Number.isNaN(loc.longitude) ? loc.longitude : null
  if (lat === null || lon === null) return
  if (prevMapLat !== null && prevMapLon !== null) {
    const { mLat, mLon } = metersPerDeg(lat)
    const dx = (lon - prevMapLon) * mLon
    const dy = (lat - prevMapLat) * mLat
    if (Math.hypot(dx, dy) >= 2) {
      mapHeading = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360
      prevMapLat = lat
      prevMapLon = lon
    }
  } else {
    prevMapLat = lat
    prevMapLon = lon
  }
  mapLat = lat
  mapLon = lon
  if (mapStatus === 'G') mapStatus = ''

  const targets = getSurroundingCells(lat, lon)
  if (isFetchingMap && activeAbort && activeCellId && !targets.some((t) => t.id === activeCellId)) {
    activeAbort.abort()
  }
})

function buildMapBytes(lat: number | null, lon: number | null, heading: number, ways: MapWay[], status: string): number[] {
  const c = document.createElement('canvas')
  c.width = 100; c.height = 100
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 100, 100)

  if (lat !== null && lon !== null) {
    const rad = (heading * Math.PI) / 180
    const cos = Math.cos(rad), sin = Math.sin(rad)
    const { mLat, mLon } = metersPerDeg(lat)

    const drawWays = (list: MapWay[], style: string, width: number) => {
      ctx.strokeStyle = style; ctx.lineWidth = width
      for (const w of list) {
        if (!w.geometry || w.geometry.length < 2) continue
        ctx.beginPath()
        w.geometry.forEach((p, i) => {
          const dx = (p.lon - lon) * mLon, dy = (p.lat - lat) * mLat
          const rx = dx * cos - dy * sin, ry = dx * sin + dy * cos
          const px = 50 + rx * 0.3, py = 50 - ry * 0.3
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py)
        })
        ctx.stroke()
      }
    }

    drawWays(ways.filter((w) => w.tags?.railway), '#808080', 2)
    drawWays(ways.filter((w) => w.tags?.highway && !MAJOR_HIGHWAYS.has(w.tags.highway)), '#ffffff', 1.5)
    drawWays(ways.filter((w) => w.tags?.highway && MAJOR_HIGHWAYS.has(w.tags.highway)), '#ffffff', 3.5)
  }

  ctx.beginPath(); ctx.arc(50, 50, 3.5, 0, Math.PI * 2)
  ctx.strokeStyle = '#000000'; ctx.lineWidth = 2; ctx.stroke()
  ctx.fillStyle = '#ffffff'; ctx.fill()

  if (status) {
    ctx.font = 'bold 12px monospace'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'top'
    ctx.fillStyle = '#000000'
    ctx.fillRect(83, 3, 14, 15)
    ctx.fillStyle = '#ffffff'
    ctx.fillText(status, 96, 4)
  }

  const data = ctx.getImageData(0, 0, 100, 100).data
  const bytes: number[] = []
  for (let i = 0; i < data.length; i += 4) {
    const v = data[i] ?? 0
    bytes.push(v > 190 ? 5 : v > 64 ? 2 : 0)
  }
  return bytes
}

function collectWays(targets: CellRef[]): MapWay[] {
  const merged: MapWay[] = []
  for (const t of targets) {
    const list = cellCache.get(t.id)
    if (list) merged.push(...list)
  }
  return dedupeWays(merged)
}

async function flushMap(): Promise<void> {
  if (isSendingMap || !latestMapBytes || mapVersion === lastSentMapVersion) return
  isSendingMap = true
  try {
    const ver = mapVersion, bytes = latestMapBytes
    await bridge.updateImageRawData(new ImageRawDataUpdate({ containerID: 5, containerName: 'map', imageData: bytes }))
    lastSentMapVersion = ver
  } finally { isSendingMap = false }
}

function renderAndFlush(targets: CellRef[], force = false): void {
  if (!force && latestSpeedKmh === 0) return
  latestMapBytes = buildMapBytes(mapLat, mapLon, mapHeading, mapLat === null || mapLon === null ? [] : collectWays(targets), mapStatus)
  mapVersion++
  void flushMap()
}

async function fetchCellFromOverpass(cell: CellRef, signal: AbortSignal): Promise<MapWay[] | null> {
  const s = cell.latIdx * 0.01
  const w = cell.lonIdx * 0.01
  const b = `${s},${w},${s + 0.01},${w + 0.01}`
  const hFilter = Array.from(ALLOWED_HIGHWAYS).join('|')
  const q = `[out:json][timeout:10];(way["highway"~"^(${hFilter})$"]["footway"!~"."]["pedestrian"!~"."]["path"!~"."](${b});way["railway"](${b}););out geom;`
  const encoded = encodeURIComponent(q)

  for (const endpoint of OVERPASS_ENDPOINTS) {
    if (signal.aborted) return null
    try {
      const res = await fetch(`${endpoint}?data=${encoded}`, { signal })
      if (res.ok) return ((await res.json()) as { elements?: MapWay[] }).elements ?? []
    } catch {
      if (signal.aborted) return null
    }
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: `data=${encoded}`,
        signal,
      })
      if (res.ok) return ((await res.json()) as { elements?: MapWay[] }).elements ?? []
    } catch {
      if (signal.aborted) return null
    }
  }
  return null
}

async function updateMapBackground(): Promise<void> {
  if (isFetchingMap || isSendingMap) return
  if (mapLat === null || mapLon === null) {
    mapStatus = 'G'
    if (mapVersion === 0) renderAndFlush([], true)
    return
  }

  const targets = getSurroundingCells(mapLat, mapLon)
  let loaded = false
  for (const t of targets) {
    if (await loadCellFromStorage(t)) loaded = true
  }

  const nextCell = targets.find((t) => !cellCache.has(t.id))
  if (!nextCell) {
    const statusChanged = mapStatus === 'D'
    if (statusChanged) mapStatus = ''
    if (loaded || statusChanged) renderAndFlush(targets, statusChanged)
    return
  }

  if (Date.now() - lastFetchMs < 1000) {
    if (loaded) renderAndFlush(targets)
    return
  }

  isFetchingMap = true
  lastFetchMs = Date.now()
  activeCellId = nextCell.id
  activeAbort = new AbortController()
  const prevStatus = mapStatus
  mapStatus = 'D'
  if (prevStatus !== 'D') renderAndFlush(targets, true)
  try {
    const elements = await fetchCellFromOverpass(nextCell, activeAbort.signal)
    if (activeAbort.signal.aborted) return
    if (elements === null) {
      mapStatus = 'E'
      renderAndFlush(targets, true)
      return
    }
    await saveCellToStorage(nextCell, elements)
    const afterTargets = getSurroundingCells(mapLat, mapLon)
    mapStatus = afterTargets.some((t) => !cellCache.has(t.id)) ? 'D' : ''
    renderAndFlush(afterTargets, true)
  } finally {
    isFetchingMap = false
    activeAbort = null
    activeCellId = null
  }
}

setInterval(() => {
  if (latestSpeedKmh !== 0 && mapLat !== null && mapLon !== null && !isFetchingMap && !isSendingMap && cellCache.size > 0) {
    renderAndFlush(getSurroundingCells(mapLat, mapLon))
  }
  void updateMapBackground()
}, 1000)