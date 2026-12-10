export type SpeedCacheStats = { count: number; bytes: number }

const WIDTH = 100
const HEIGHT = 50
const MAX_SPEED_KMH = 130

const canvas = document.createElement('canvas')
canvas.width = WIDTH
canvas.height = HEIGHT
const ctx = canvas.getContext('2d')!
ctx.fillStyle = '#888888'
ctx.font = 'bold 56px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
ctx.textAlign = 'right'
ctx.textBaseline = 'middle'

const cache = new Map<number, number[]>()
const listeners = new Set<(stats: SpeedCacheStats) => void>()
let errorPng: number[] | null = null

function emitStats(): void {
  let bytes = 0
  for (const arr of cache.values()) bytes += arr.length
  const stats = { count: cache.size, bytes }
  for (const fn of listeners) fn(stats)
}

function drawSpeed(text: string): Promise<number[]> {
  ctx.clearRect(0, 0, WIDTH, HEIGHT)
  ctx.fillText(text, WIDTH - 2, HEIGHT / 2)

  return new Promise((resolve) => {
    canvas.toBlob(async (b) => {
      resolve(Array.from(new Uint8Array(await b!.arrayBuffer())))
    }, 'image/png')
  })
}

async function preload(): Promise<void> {
  errorPng ??= await drawSpeed('E')
  for (let i = 0; i <= MAX_SPEED_KMH; i++) {
    if (!cache.has(i)) {
      cache.set(i, await drawSpeed(String(i)))
      emitStats()
    }
  }
}

export const speedCache = {
  width: WIDTH,
  height: HEIGHT,
  onStatsChange(fn: (stats: SpeedCacheStats) => void): () => void {
    listeners.add(fn)
    emitStats()
    return () => listeners.delete(fn)
  },
  clear(): void {
    cache.clear()
    emitStats()
    void preload()
  },
  preload,
  getImageData(speedKmh: number | null): number[] | null {
    if (speedKmh === null) return errorPng
    return cache.get(speedKmh) ?? errorPng
  },
}

export const clearSpeedCache = (): void => speedCache.clear()