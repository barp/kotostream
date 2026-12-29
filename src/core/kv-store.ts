/**
 * Cross-runtime key-value storage abstraction.
 * - Chrome extension: uses `chrome.storage.local`
 * - Desktop (Tauri WebView) / browser: uses `window.localStorage`
 * - Headless Node / Vitest without storage: returns fallback safely
 */

export function hasChromeStorage(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    Boolean(chrome.runtime?.id) &&
    Boolean(chrome.storage?.local)
  );
}

function hasLocalStorage(): boolean {
  try {
    return typeof window !== 'undefined' && Boolean(window.localStorage);
  } catch {
    return false;
  }
}

export async function kvGet<T>(key: string, fallback: T): Promise<T> {
  if (hasChromeStorage()) {
    try {
      const result = await chrome.storage.local.get(key);
      return (result[key] as T) ?? fallback;
    } catch {
      return fallback;
    }
  }
  if (hasLocalStorage()) {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw === null) return fallback;
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

export async function kvSet(items: Record<string, unknown>): Promise<void> {
  if (hasChromeStorage()) {
    try {
      await chrome.storage.local.set(items);
    } catch {
      // Ignore extension context invalidation
    }
    return;
  }
  if (hasLocalStorage()) {
    try {
      for (const [key, value] of Object.entries(items)) {
        if (value === undefined) {
          window.localStorage.removeItem(key);
        } else {
          window.localStorage.setItem(key, JSON.stringify(value));
        }
      }
    } catch {
      // Ignore storage quota or private-mode errors
    }
  }
}

export async function kvRemove(keys: string | string[]): Promise<void> {
  const list = Array.isArray(keys) ? keys : [keys];
  if (hasChromeStorage()) {
    try {
      if (chrome.storage.local.remove) {
        await chrome.storage.local.remove(list);
      }
    } catch {
      // Ignore extension context invalidation
    }
    return;
  }
  if (hasLocalStorage()) {
    try {
      for (const key of list) {
        window.localStorage.removeItem(key);
      }
    } catch {
      // Ignore storage errors
    }
  }
}
