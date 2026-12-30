import {
  DEFAULT_SETTINGS,
  type AnkiSettings,
  type AppSettings,
  type DictionaryEntry,
  type ExtensionMessage,
  type MinedCard,
  type SavedSubtitleTrack,
  type VocabEntry,
  type WordStatus,
} from '../types';
import { api } from '../../convex/_generated/api';
import {
  bulkSyncCloudVocab,
  fetchCloudVocabMap,
  fetchCloudVocabStats,
  upsertCloudVocabEntry,
} from './cloud-vocab';
import {
  createCloudMinedCard,
  deleteCloudMinedCard,
  fetchCloudMinedCardCount,
  fetchCloudMinedCards,
  markCloudCardSentToAnki,
} from './cloud-cards';
import { getAuthenticatedConvexHttpClient, getStoredConvexAuth } from './convex-auth';
import { kvGet, kvRemove, kvSet } from './kv-store';
import {
  idbBulkPutVocab,
  idbGetAllVocab,
  idbPutVocabEntry,
  idbReplaceAllVocab,
} from './idb-store';

const STORAGE_KEYS = {
  SETTINGS: 'kotostream_settings',
  DICT_CACHE: 'kotostream_dict_cache',
  DICT_MATCHES_CACHE: 'kotostream_dict_matches_v2',
  SUBTITLE_LIBRARY: 'kotostream_subtitle_library',
} as const;

const MAX_DICT_CACHE_ENTRIES = 600;
const MAX_DICT_MATCHES_CACHE_KEYS = 400;
const MAX_CACHED_MATCHES_PER_WORD = 8;

async function storageGet<T>(key: string, fallback: T): Promise<T> {
  return kvGet(key, fallback);
}

async function storageSet(items: Record<string, unknown>): Promise<void> {
  await kvSet(items);
}

async function storageRemove(keys: string | string[]): Promise<void> {
  await kvRemove(keys);
}

export async function getSettings(): Promise<AppSettings> {
  const saved = await storageGet<Partial<AppSettings>>(STORAGE_KEYS.SETTINGS, {});
  const hasApiKey = Boolean(saved.stt?.apiKey?.trim());
  const legacyGoogleDefault =
    saved.anki?.translationModel === undefined &&
    saved.anki?.translationProvider === 'google_free' &&
    hasApiKey;

  return {
    enabled: saved.enabled ?? DEFAULT_SETTINGS.enabled,
    stt: {
      ...DEFAULT_SETTINGS.stt,
      ...(saved.stt ?? {}),
      provider: 'openrouter',
    },
    overlay: { ...DEFAULT_SETTINGS.overlay, ...(saved.overlay ?? {}) },
    anki: {
      ...DEFAULT_SETTINGS.anki,
      ...(saved.anki ?? {}),
      ...(legacyGoogleDefault ? { translationProvider: 'openrouter' as const } : {}),
      fieldMapping: {
        ...DEFAULT_SETTINGS.anki.fieldMapping,
        ...(saved.anki?.fieldMapping ?? {}),
      },
    },
    subtitles: {
      ...DEFAULT_SETTINGS.subtitles,
      ...(saved.subtitles ?? {}),
    },
  };
}

export function mergeAnkiSettings(
  base: AnkiSettings,
  patch: Partial<AnkiSettings>
): AnkiSettings {
  return {
    ...DEFAULT_SETTINGS.anki,
    ...base,
    ...patch,
    fieldMapping: {
      ...DEFAULT_SETTINGS.anki.fieldMapping,
      ...(base.fieldMapping ?? {}),
      ...(patch.fieldMapping ?? {}),
    },
  };
}

export async function saveSettings(
  settings: AppSettings,
  opts?: { skipCloudSync?: boolean }
): Promise<void> {
  await storageSet({ [STORAGE_KEYS.SETTINGS]: settings });

  // Mirror Anki settings to Convex Cloud when signed in so Chrome extension & VN client stay synced
  if (!opts?.skipCloudSync) {
    try {
      const client = await getAuthenticatedConvexHttpClient();
      if (client) {
        await client.mutation(api.account.saveAnkiSettings, {
          ankiSettingsJson: JSON.stringify(settings.anki),
        });
      }
    } catch {
      // Best-effort — local settings are already persisted
    }
  }
}

/**
 * Pulls cloud-synced Anki settings from Convex and merges them into local AppSettings.
 * Returns the updated AppSettings if cloud settings were present, or null otherwise.
 */
export async function syncCloudAnkiSettings(): Promise<AppSettings | null> {
  try {
    const client = await getAuthenticatedConvexHttpClient();
    if (!client) return null;
    const raw = await client.query(api.account.getAnkiSettings, {});
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AnkiSettings>;
    const current = await getSettings();
    const merged: AppSettings = {
      ...current,
      anki: mergeAnkiSettings(current.anki, parsed),
    };
    await saveSettings(merged, { skipCloudSync: true });
    return merged;
  } catch {
    return null;
  }
}

function hasChromeRuntimeMessaging(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    Boolean(chrome.runtime?.id) &&
    typeof chrome.runtime.sendMessage === 'function'
  );
}

export async function invalidateCloudVocabCache(): Promise<void> {
  if (!hasChromeRuntimeMessaging()) return;
  try {
    await chrome.runtime.sendMessage({ type: 'VOCAB_INVALIDATE_CACHE' } satisfies ExtensionMessage);
  } catch {
    // Ignore when background worker is unavailable
  }
}

function mergeAnkiTelemetry(entry: VocabEntry, localEntry?: VocabEntry): VocabEntry {
  if (!localEntry) return entry;
  const merged: VocabEntry = { ...entry };
  if (merged.ankiInterval === undefined && localEntry.ankiInterval !== undefined) {
    merged.ankiInterval = localEntry.ankiInterval;
  }
  if (merged.ankiLapses === undefined && localEntry.ankiLapses !== undefined) {
    merged.ankiLapses = localEntry.ankiLapses;
  }
  if (merged.isLeech === undefined && localEntry.isLeech !== undefined) {
    merged.isLeech = localEntry.isLeech;
  }
  if (merged.ankiSyncedAt === undefined && localEntry.ankiSyncedAt !== undefined) {
    merged.ankiSyncedAt = localEntry.ankiSyncedAt;
  }
  return merged;
}

function computeVocabStats(vocabMap: Record<string, VocabEntry>): {
  known: number;
  learning: number;
  ignored: number;
  total: number;
} {
  let known = 0;
  let learning = 0;
  let ignored = 0;
  for (const entry of Object.values(vocabMap)) {
    if (entry.status === 'known') known++;
    else if (entry.status === 'learning') learning++;
    else if (entry.status === 'ignored') ignored++;
  }
  return { known, learning, ignored, total: known + learning + ignored };
}

function applyBulkEntriesToLocalMap(
  entries: BulkVocabEntry[],
  localMap: Record<string, VocabEntry>
): { added: number; updated: number; toSave: VocabEntry[] } {
  const now = Date.now();
  let added = 0;
  let updated = 0;
  const pendingByWord = new Map<string, VocabEntry>();

  for (const raw of entries) {
    const word = raw.word.trim();
    if (!word || raw.status === 'unknown') continue;
    const existing = pendingByWord.get(word) ?? localMap[word];
    const incomingReading = typeof raw.reading === 'string' ? raw.reading.trim() : '';
    const readingChanged = !existing?.reading && incomingReading.length > 0;
    const statusChanged = !existing || existing.status !== raw.status;

    if (!existing) {
      added++;
    } else if (statusChanged || readingChanged) {
      updated++;
    }
    if (!statusChanged && !readingChanged) continue;

    const nextEntry: VocabEntry = mergeAnkiTelemetry(
      {
        word,
        reading: existing?.reading || incomingReading,
        meaning: existing?.meaning ?? '',
        status: raw.status,
        encounters: existing?.encounters ?? 1,
        firstSeenAt: existing?.firstSeenAt ?? now,
        updatedAt: now,
      },
      existing
    );
    pendingByWord.set(word, nextEntry);
  }

  return { added, updated, toSave: Array.from(pendingByWord.values()) };
}

/**
 * Local-first vocabulary reader:
 * - When signed in, fetches from Convex Cloud (via background worker cache), merges local Anki
 *   telemetry fields (`ankiInterval`, `ankiLapses`, `isLeech`, `ankiSyncedAt`), and mirrors into
 *   IndexedDB as an offline cache.
 * - When signed out or offline, reads directly from local IndexedDB (`idb-store.ts`).
 */
export async function getVocabMap(forceRefresh = false): Promise<Record<string, VocabEntry>> {
  const localMap = await idbGetAllVocab();
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return localMap;

  if (hasChromeRuntimeMessaging()) {
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'VOCAB_GET_MAP',
        forceRefresh,
      } satisfies ExtensionMessage)) as
        | { ok: boolean; vocabMap?: Record<string, VocabEntry> | null; source?: 'cloud' | 'local' }
        | undefined;
      if (res?.ok && res.vocabMap) {
        const merged: Record<string, VocabEntry> = {};
        for (const [word, cloudEntry] of Object.entries(res.vocabMap)) {
          merged[word] = mergeAnkiTelemetry(cloudEntry, localMap[word]);
        }
        void idbReplaceAllVocab(merged).catch(() => {});
        return merged;
      }
    } catch {
      // Background worker or cloud unavailable — fall back to local IndexedDB cache
    }
    return localMap;
  }

  // Standalone desktop client (Tauri / web): fetch directly from Convex Cloud when signed in
  try {
    const cloudMap = await fetchCloudVocabMap();
    if (cloudMap) {
      const merged: Record<string, VocabEntry> = {};
      for (const [word, cloudEntry] of Object.entries(cloudMap)) {
        merged[word] = mergeAnkiTelemetry(cloudEntry, localMap[word]);
      }
      void idbReplaceAllVocab(merged).catch(() => {});
      return merged;
    }
  } catch {
    // Offline or Convex unavailable — return local IndexedDB cache
  }
  return localMap;
}

export async function getVocabStats(): Promise<{ known: number; learning: number; ignored: number; total: number }> {
  const auth = await getStoredConvexAuth();
  if (auth?.sessionToken) {
    if (hasChromeRuntimeMessaging()) {
      try {
        const res = (await chrome.runtime.sendMessage({
          type: 'VOCAB_GET_STATS',
        } satisfies ExtensionMessage)) as
          | { ok: boolean; stats?: { known: number; learning: number; ignored: number; total: number } }
          | undefined;
        if (res?.ok && res.stats) {
          return res.stats;
        }
      } catch {
        // Fall through to local IndexedDB stats
      }
    } else {
      try {
        return await fetchCloudVocabStats();
      } catch {
        // Fall through to local IndexedDB stats
      }
    }
  }
  const localMap = await idbGetAllVocab();
  return computeVocabStats(localMap);
}

/**
 * Updates a word's status locally-first:
 * - When signed in, writes to Convex Cloud and mirrors into IndexedDB (preserving Anki telemetry).
 * - When signed out or offline, writes directly to IndexedDB so KotoStream works 100% locally.
 */
export async function setWordStatus(
  word: string,
  status: WordStatus,
  meta?: { reading?: string; meaning?: string }
): Promise<VocabEntry> {
  const trimmed = word.trim();
  const localMap = await idbGetAllVocab();
  const existingLocal = localMap[trimmed];

  if (hasChromeRuntimeMessaging()) {
    const auth = await getStoredConvexAuth();
    if (auth?.sessionToken) {
      try {
        const res = (await chrome.runtime.sendMessage({
          type: 'VOCAB_SET_STATUS',
          word: trimmed,
          status,
          meta,
        } satisfies ExtensionMessage)) as
          | { ok: boolean; entry?: VocabEntry; notSignedIn?: boolean; error?: string }
          | undefined;
        if (res?.ok && res.entry) {
          const merged = mergeAnkiTelemetry(res.entry, existingLocal);
          await idbPutVocabEntry(merged).catch(() => {});
          return merged;
        }
      } catch {
        // Fall back to local IndexedDB write when cloud/worker fails
      }
    }
  }

  const now = Date.now();
  const entry: VocabEntry = mergeAnkiTelemetry(
    {
      word: trimmed,
      reading: meta?.reading ?? existingLocal?.reading ?? '',
      meaning: meta?.meaning ?? existingLocal?.meaning ?? '',
      status,
      encounters: (existingLocal?.encounters ?? 0) + 1,
      firstSeenAt: existingLocal?.firstSeenAt ?? now,
      updatedAt: now,
    },
    existingLocal
  );
  await idbPutVocabEntry(entry);

  // Direct Convex mirror for standalone desktop client
  if (!hasChromeRuntimeMessaging()) {
    const auth = await getStoredConvexAuth();
    if (auth?.sessionToken) {
      void upsertCloudVocabEntry(entry).catch(() => {});
    }
  }

  return entry;
}

export async function bulkImportKnownWords(words: string[]): Promise<number> {
  const { added, updated } = await bulkImportVocabEntries(
    words.map((word) => ({ word, status: 'known' as WordStatus }))
  );
  return added + updated;
}

export interface BulkVocabEntry {
  word: string;
  status: WordStatus;
  reading?: string;
}

/**
 * Bulk imports vocabulary entries (e.g. Migaku imports):
 * - When signed in, uploads to Convex Cloud and mirrors into local IndexedDB.
 * - When signed out or offline, persists directly into local IndexedDB.
 */
export async function bulkImportVocabEntries(entries: BulkVocabEntry[]): Promise<{
  added: number;
  updated: number;
  persisted: boolean;
  error?: string;
}> {
  const localMap = await idbGetAllVocab();

  if (hasChromeRuntimeMessaging()) {
    const auth = await getStoredConvexAuth();
    if (auth?.sessionToken) {
      try {
        const res = (await chrome.runtime.sendMessage({
          type: 'VOCAB_BULK_IMPORT',
          entries,
        } satisfies ExtensionMessage)) as
          | {
              ok: boolean;
              added?: number;
              updated?: number;
              persisted?: boolean;
              notSignedIn?: boolean;
              error?: string;
            }
          | undefined;
        if (res?.ok && !res.notSignedIn) {
          const { toSave } = applyBulkEntriesToLocalMap(entries, localMap);
          if (toSave.length > 0) {
            await idbBulkPutVocab(toSave).catch(() => {});
          }
          return {
            added: res.added ?? 0,
            updated: res.updated ?? 0,
            persisted: Boolean(res.persisted),
            error: res.error,
          };
        }
      } catch {
        // Fall through to local IndexedDB import when offline or worker unavailable
      }
    }
  }

  const { added, updated, toSave } = applyBulkEntriesToLocalMap(entries, localMap);
  if (toSave.length > 0) {
    await idbBulkPutVocab(toSave);
  }
  return {
    added,
    updated,
    persisted: true,
  };
}

/**
 * Persists two-way AnkiConnect sync updates into local IndexedDB and pushes any word status
 * changes to Convex Cloud when signed in (best-effort, never fails offline).
 */
export async function mergeVocabAnkiMetadata(entries: VocabEntry[]): Promise<void> {
  if (entries.length === 0) return;

  const localMap = await idbGetAllVocab();
  const toPut: VocabEntry[] = [];
  const statusChangedForCloud: VocabEntry[] = [];

  for (const incoming of entries) {
    const word = incoming.word.trim();
    if (!word) continue;
    const existing = localMap[word];
    const merged: VocabEntry = {
      word,
      reading: existing?.reading || incoming.reading || '',
      meaning: existing?.meaning || incoming.meaning || '',
      status: incoming.status,
      encounters: Math.max(existing?.encounters ?? 0, incoming.encounters ?? 1),
      firstSeenAt: existing?.firstSeenAt ?? incoming.firstSeenAt,
      updatedAt: Math.max(existing?.updatedAt ?? 0, incoming.updatedAt),
      ankiInterval: incoming.ankiInterval ?? existing?.ankiInterval,
      ankiLapses: incoming.ankiLapses ?? existing?.ankiLapses,
      isLeech: incoming.isLeech ?? existing?.isLeech,
      ankiSyncedAt: incoming.ankiSyncedAt ?? existing?.ankiSyncedAt,
    };

    localMap[word] = merged;
    toPut.push(merged);

    if (merged.status !== 'unknown' && (!existing || existing.status !== merged.status)) {
      statusChangedForCloud.push(merged);
    }
  }

  if (toPut.length > 0) {
    await idbBulkPutVocab(toPut);
  }

  if (statusChangedForCloud.length === 0) return;

  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return;

  let syncedViaWorker = false;
  if (hasChromeRuntimeMessaging()) {
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'VOCAB_BULK_IMPORT',
        entries: statusChangedForCloud.map((e) => ({
          word: e.word,
          status: e.status,
          reading: e.reading,
        })),
      } satisfies ExtensionMessage)) as { ok?: boolean; notSignedIn?: boolean } | undefined;
      if (res?.ok && !res.notSignedIn) {
        syncedViaWorker = true;
      }
    } catch {
      // May be running inside the background service worker itself; try direct Convex sync below
    }
  }

  if (!syncedViaWorker) {
    try {
      await bulkSyncCloudVocab(statusChangedForCloud);
    } catch {
      // Offline or unconfigured Convex — local IndexedDB already has the updates
    }
  }
}

/**
 * Reads mined card history exclusively from the Convex backend (cached in background memory only).
 */
export async function getMinedCards(forceRefresh = false): Promise<MinedCard[]> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return [];
  if (hasChromeRuntimeMessaging()) {
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'CARDS_GET_LIST',
        forceRefresh,
      } satisfies ExtensionMessage)) as { ok: boolean; cards?: MinedCard[] } | undefined;
      if (res?.ok && Array.isArray(res.cards)) {
        return res.cards;
      }
    } catch {
      // Background worker unavailable
    }
    return [];
  }
  try {
    return (await fetchCloudMinedCards()) ?? [];
  } catch {
    return [];
  }
}

/**
 * Lightweight count of mined cards for the popup without transferring the full list.
 */
export async function getMinedCardCount(): Promise<number> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return 0;
  if (hasChromeRuntimeMessaging()) {
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'CARDS_GET_COUNT',
      } satisfies ExtensionMessage)) as { ok: boolean; count?: number } | undefined;
      if (res?.ok && typeof res.count === 'number') {
        return res.count;
      }
    } catch {
      // Background worker unavailable
    }
    return 0;
  }
  try {
    return await fetchCloudMinedCardCount();
  } catch {
    return 0;
  }
}

/**
 * Records a mined card in Convex Cloud (or directly via ConvexHttpClient in desktop mode).
 * Returns the card with the caller's transient audio/screenshot fields intact so immediate
 * AnkiConnect export at mine time can still include them.
 */
export async function addMinedCard(
  cardInput: Omit<MinedCard, 'id' | 'createdAt'>
): Promise<MinedCard> {
  const auth = await getStoredConvexAuth();

  if (hasChromeRuntimeMessaging()) {
    if (!auth?.sessionToken) {
      throw new Error('Sign in to KotoStream Cloud to save mined cards.');
    }

    const res = (await chrome.runtime.sendMessage({
      type: 'CARDS_CREATE',
      card: {
        word: cardInput.word,
        surfaceWord: cardInput.surfaceWord,
        reading: cardInput.reading,
        meaning: cardInput.meaning,
        sentence: cardInput.sentence,
        translation: cardInput.translation,
        notes: cardInput.notes,
        cardType: cardInput.cardType,
        sourceTitle: cardInput.sourceTitle,
        sourceUrl: cardInput.sourceUrl,
        screenshotDataUrl: cardInput.screenshotDataUrl,
        screenshotFormat: cardInput.screenshotFormat,
        audioBase64: cardInput.audioBase64,
        audioMimeType: cardInput.audioMimeType,
        ankiNoteId: cardInput.ankiNoteId,
        ankiSentAt: cardInput.ankiSentAt,
      },
    } satisfies ExtensionMessage)) as { ok: boolean; card?: MinedCard; error?: string } | undefined;

    if (!res?.ok || !res.card) {
      throw new Error(res?.error || 'Failed to save mined card to Convex Cloud.');
    }

    try {
      await setWordStatus(res.card.word, 'learning', {
        reading: res.card.reading,
        meaning: res.card.meaning,
      });
    } catch {
      // Best-effort
    }

    return {
      ...res.card,
      audioBase64: cardInput.audioBase64,
      audioMimeType: cardInput.audioMimeType,
      screenshotDataUrl: cardInput.screenshotDataUrl,
      screenshotFormat: cardInput.screenshotFormat,
    };
  }

  // Standalone desktop mode: save to Convex Cloud when signed in, otherwise create a local card
  // so offline AnkiConnect mining still works seamlessly.
  let savedCard: MinedCard;
  if (auth?.sessionToken) {
    savedCard = await createCloudMinedCard(cardInput);
  } else {
    savedCard = {
      ...cardInput,
      id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      hasScreenshot: Boolean(cardInput.screenshotDataUrl),
      hasAudio: Boolean(cardInput.audioBase64),
    };
  }

  try {
    await setWordStatus(savedCard.word, 'learning', {
      reading: savedCard.reading,
      meaning: savedCard.meaning,
    });
  } catch {
    // Best-effort
  }

  return {
    ...savedCard,
    audioBase64: cardInput.audioBase64,
    audioMimeType: cardInput.audioMimeType,
    screenshotDataUrl: cardInput.screenshotDataUrl,
    screenshotFormat: cardInput.screenshotFormat,
  };
}

export async function markCardSentToAnki(
  cardId: string,
  ankiNoteId?: number
): Promise<void> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return;
  if (hasChromeRuntimeMessaging()) {
    const res = (await chrome.runtime.sendMessage({
      type: 'CARDS_MARK_ANKI_SENT',
      cardId,
      ankiNoteId,
    } satisfies ExtensionMessage)) as { ok?: boolean; error?: string } | undefined;
    if (res && res.ok === false) {
      throw new Error(res.error || 'Failed to mark card as sent to Anki.');
    }
    return;
  }
  if (!cardId.startsWith('local_')) {
    await markCloudCardSentToAnki(cardId, ankiNoteId);
  }
}

export async function markAllCardsSentToAnki(cardIds: string[]): Promise<number> {
  if (cardIds.length === 0) return 0;
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return 0;

  let updated = 0;
  const batchSize = 6;
  for (let i = 0; i < cardIds.length; i += batchSize) {
    const batch = cardIds.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (cardId) => {
        await markCardSentToAnki(cardId);
        updated++;
      })
    );
  }
  return updated;
}

export async function deleteMinedCard(cardId: string): Promise<void> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return;
  if (hasChromeRuntimeMessaging()) {
    const res = (await chrome.runtime.sendMessage({
      type: 'CARDS_DELETE',
      cardId,
    } satisfies ExtensionMessage)) as { ok: boolean; error?: string } | undefined;
    if (res && res.ok === false) {
      throw new Error(res.error || 'Failed to delete mined card.');
    }
    return;
  }
  if (!cardId.startsWith('local_')) {
    await deleteCloudMinedCard(cardId);
  }
}

export async function getDictCache(): Promise<Record<string, DictionaryEntry>> {
  return storageGet<Record<string, DictionaryEntry>>(STORAGE_KEYS.DICT_CACHE, {});
}

export async function cacheDictEntry(key: string, entry: DictionaryEntry): Promise<void> {
  const cache = await getDictCache();
  cache[key] = entry;
  const keys = Object.keys(cache);
  if (keys.length > MAX_DICT_CACHE_ENTRIES) {
    const excess = keys.length - MAX_DICT_CACHE_ENTRIES;
    for (let i = 0; i < excess; i++) {
      delete cache[keys[i]];
    }
  }
  await storageSet({ [STORAGE_KEYS.DICT_CACHE]: cache });
}

export async function getDictMatchesCache(): Promise<Record<string, DictionaryEntry[]>> {
  return storageGet<Record<string, DictionaryEntry[]>>(STORAGE_KEYS.DICT_MATCHES_CACHE, {});
}

export async function cacheDictMatches(key: string, matches: DictionaryEntry[]): Promise<void> {
  if (matches.length === 0) return;
  const cache = await getDictMatchesCache();
  cache[key] = matches.slice(0, MAX_CACHED_MATCHES_PER_WORD);
  const keys = Object.keys(cache);
  if (keys.length > MAX_DICT_MATCHES_CACHE_KEYS) {
    const excess = keys.length - MAX_DICT_MATCHES_CACHE_KEYS;
    for (let i = 0; i < excess; i++) {
      delete cache[keys[i]];
    }
  }
  await storageSet({ [STORAGE_KEYS.DICT_MATCHES_CACHE]: cache });
}

/**
 * Normalizes a streaming page URL (Prime Video, YouTube, Netflix) into a stable key
 * so saved episode subtitles auto-load reliably on future visits.
 */
export function normalizeVideoUrlKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host.includes('youtube.com')) {
      const v = u.searchParams.get('v');
      return v ? `youtube.com/watch?v=${v}` : `${host}${u.pathname}`;
    }
    // Prime Video / Netflix: keep clean path without tracking query params
    const cleanPath = u.pathname.replace(/\/ref=[^/]*.*$/, '').replace(/\/+$/, '');
    return `${host}${cleanPath}`;
  } catch {
    return rawUrl.trim();
  }
}

export async function getSubtitleLibrary(): Promise<SavedSubtitleTrack[]> {
  return storageGet<SavedSubtitleTrack[]>(STORAGE_KEYS.SUBTITLE_LIBRARY, []);
}

export async function saveSubtitleTrack(
  input: Omit<SavedSubtitleTrack, 'id' | 'createdAt' | 'updatedAt'>
): Promise<SavedSubtitleTrack> {
  const lib = await getSubtitleLibrary();
  const now = Date.now();
  const urlKey = input.urlKey ? normalizeVideoUrlKey(input.urlKey) : undefined;

  // If another track was bound to the same URL, unbind it so this one becomes the active match
  if (urlKey) {
    for (const t of lib) {
      if (t.urlKey === urlKey) t.urlKey = undefined;
    }
  }

  const track: SavedSubtitleTrack = {
    ...input,
    urlKey,
    id: `subtrack_${now}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: now,
    updatedAt: now,
  };

  lib.unshift(track);
  // Cap library to 40 tracks to keep chrome.storage.local fast
  if (lib.length > 40) lib.length = 40;

  await storageSet({ [STORAGE_KEYS.SUBTITLE_LIBRARY]: lib });
  return track;
}

export async function findSubtitleTrackForUrl(rawUrl: string): Promise<SavedSubtitleTrack | null> {
  const key = normalizeVideoUrlKey(rawUrl);
  const lib = await getSubtitleLibrary();
  return lib.find((t) => t.urlKey === key) ?? null;
}

export async function updateSubtitleTrackOffset(trackId: string, offsetSec: number): Promise<void> {
  const lib = await getSubtitleLibrary();
  const track = lib.find((t) => t.id === trackId);
  if (track) {
    track.offsetSec = Math.round(offsetSec * 100) / 100;
    track.updatedAt = Date.now();
    await storageSet({ [STORAGE_KEYS.SUBTITLE_LIBRARY]: lib });
  }
}

export async function bindSubtitleTrackToUrl(trackId: string, rawUrl: string): Promise<void> {
  const lib = await getSubtitleLibrary();
  const key = normalizeVideoUrlKey(rawUrl);
  for (const t of lib) {
    if (t.urlKey === key && t.id !== trackId) t.urlKey = undefined;
  }
  const target = lib.find((t) => t.id === trackId);
  if (target) {
    target.urlKey = key;
    target.updatedAt = Date.now();
    await storageSet({ [STORAGE_KEYS.SUBTITLE_LIBRARY]: lib });
  }
}

export async function deleteSubtitleTrack(trackId: string): Promise<void> {
  const lib = await getSubtitleLibrary();
  await storageSet({
    [STORAGE_KEYS.SUBTITLE_LIBRARY]: lib.filter((t) => t.id !== trackId),
  });
}
