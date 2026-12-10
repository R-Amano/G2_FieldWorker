import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'

const KEY = 'even_hud_memo'
const EVENT = 'even_hud_memo_change'
let bridge: EvenAppBridge | null = null
let current = ''

const emit = (text: string): void => {
  current = text
  window.dispatchEvent(new CustomEvent(EVENT, { detail: text }))
}

export const initMemoStorage = async (b: EvenAppBridge): Promise<string> => {
  bridge = b
  current = (await bridge.getLocalStorage(KEY)) ?? ''
  return current
}

export const getMemo = (): string => current

export const setMemo = (text: string): void => {
  emit(text)
  void bridge?.setLocalStorage(KEY, text)
}

export const onMemoChange = (cb: (text: string) => void): void => {
  window.addEventListener(EVENT, (e) => cb((e as CustomEvent<string>).detail))
}