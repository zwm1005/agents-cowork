import { useSyncExternalStore } from 'react'
import { Converter } from 'opencc-js/cn2t'
import { english } from './language-en'
export type Language = 'system' | 'zh-Hans' | 'zh-Hant' | 'en'
const key = 'acw-language'
function initial(): Language {
  if (typeof window === 'undefined') {
    return 'zh-Hans'
  }
  try {
    const saved = localStorage.getItem(key)
    if (saved === 'system' || saved === 'en' || saved === 'zh-Hant' || saved === 'zh-Hans') {
      return saved
    }
  } catch {
    /* 私密环境只保存本次选择。 */
  }
  return 'zh-Hans'
}
let selected = initial()
export function resolveLanguage(value: Language, system: string) {
  if (value !== 'system') {
    return value
  }
  if (/^zh[-_](?:hant|tw|hk|mo)\b/i.test(system)) {
    return 'zh-Hant'
  }
  return /^zh\b/i.test(system) ? 'zh-Hans' : 'en'
}
const current = () =>
  resolveLanguage(selected, typeof navigator !== 'undefined' ? navigator.language : 'zh')
let traditional: ((s: string) => string) | undefined
export function label(text: string, lang = current()) {
  if (!text || lang === 'zh-Hans') {
    return text
  }
  if (lang === 'zh-Hant') {
    traditional ??= Converter({ from: 'cn', to: 'tw' })
    return traditional(text)
  }
  const key = text.trim()
  if (!Object.hasOwn(english, key)) {
    return text
  }
  return text.replace(key, english[key])
}
const changes = new Set<() => void>()
export function subscribeLanguage(fn: () => void) {
  changes.add(fn)
  return () => {
    changes.delete(fn)
  }
}
function update() {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = current()
  }
  for (const fn of changes) {
    fn()
  }
}
export function chooseLanguage(value: Language) {
  selected = value
  try {
    localStorage.setItem(key, value)
  } catch {
    /* 仍在当前窗口生效。 */
  }
  update()
}
export function useLanguage() {
  useSyncExternalStore(
    subscribeLanguage,
    () => selected + current(),
    () => selected
  )
  return selected
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('languagechange', () => {
    if (selected === 'system') {
      update()
    }
  })
  update()
}
