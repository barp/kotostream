import { afterEach, describe, expect, it } from 'vitest';
import { kvGet, kvRemove, kvSet } from '../src/core/kv-store';

const originalWindow = (globalThis as { window?: unknown }).window;
const originalChrome = (globalThis as { chrome?: unknown }).chrome;

afterEach(() => {
  (globalThis as { window?: unknown }).window = originalWindow;
  (globalThis as { chrome?: unknown }).chrome = originalChrome;
});

describe('cross-runtime kv-store fallback for Tauri desktop WebView', () => {
  it('persists JSON values to window.localStorage when chrome.storage is absent', async () => {
    const backing = new Map<string, string>();
    (globalThis as { chrome?: unknown }).chrome = undefined;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => backing.set(k, v),
        removeItem: (k: string) => backing.delete(k),
      },
    };

    expect(await kvGet('test_key', { ok: false })).toEqual({ ok: false });
    await kvSet({ test_key: { ok: true, title: '魔法使いの夜' } });
    expect(await kvGet('test_key', { ok: false })).toEqual({ ok: true, title: '魔法使いの夜' });

    await kvRemove('test_key');
    expect(await kvGet('test_key', { ok: false })).toEqual({ ok: false });
  });
});
