import type { BridgeStorageLike } from './map';

function readLocal(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeLocal(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 制限時は無視
  }
}

export async function readStorage(bridge: BridgeStorageLike, key: string): Promise<string> {
  try {
    if (typeof bridge.getLocalStorage === 'function') {
      const val = await bridge.getLocalStorage(key);
      if (typeof val === 'string') {
        writeLocal(key, val);
        return val;
      }
    }
  } catch {
    // フォールバックへ
  }
  return readLocal(key);
}

export async function writeStorage(
  bridge: BridgeStorageLike,
  key: string,
  value: string
): Promise<boolean> {
  writeLocal(key, value);
  try {
    if (typeof bridge.setLocalStorage === 'function') {
      await bridge.setLocalStorage(key, value);
      return true;
    }
  } catch {
    // フォールバックへ
  }
  return readLocal(key) === value;
}