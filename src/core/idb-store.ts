import type {
  EpisodeProfile,
  FlashbackMemory,
  KotoMeshTranscript,
  PendingAnkiCard,
  TargetLanguage,
  VocabEntry,
} from '../types';

const DB_NAME = 'kotostream_local_v1';
const DB_VERSION = 3;

const STORE_VOCAB = 'vocab';
const STORE_ANKI_OUTBOX = 'ankiOutbox';
const STORE_SYNC_META = 'syncMeta';
const STORE_FLASHBACKS = 'flashbacks';
const STORE_EPISODE_PROFILES = 'episodeProfiles';
const STORE_KOTOMESH_CACHE = 'kotomeshCache';

interface SyncMetaRecord {
  key: string;
  value: unknown;
}

interface KotoMeshCacheRecord extends KotoMeshTranscript {
  cacheKey: string;
}

// In-memory fallback stores used in Node/Vitest or environments where IndexedDB is unavailable.
const memVocab = new Map<string, VocabEntry>();
const memOutbox = new Map<string, PendingAnkiCard>();
const memMeta = new Map<string, unknown>();
const memFlashbacks = new Map<string, FlashbackMemory>();
const memEpisodeProfiles = new Map<string, EpisodeProfile>();
const memKotoMesh = new Map<string, KotoMeshTranscript>();

let dbPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabled = false;

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fallback to JSON clone below
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function hasIndexedDb(): boolean {
  return !idbDisabled && typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function';
}

function openDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) {
    return Promise.resolve(null);
  }
  if (dbPromise) {
    return dbPromise;
  }

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_VOCAB)) {
          db.createObjectStore(STORE_VOCAB, { keyPath: 'word' });
        }
        if (!db.objectStoreNames.contains(STORE_ANKI_OUTBOX)) {
          db.createObjectStore(STORE_ANKI_OUTBOX, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_SYNC_META)) {
          db.createObjectStore(STORE_SYNC_META, { keyPath: 'key' });
        }
        let flashbackStore: IDBObjectStore;
        if (!db.objectStoreNames.contains(STORE_FLASHBACKS)) {
          flashbackStore = db.createObjectStore(STORE_FLASHBACKS, { keyPath: 'id' });
        } else {
          flashbackStore = request.transaction!.objectStore(STORE_FLASHBACKS);
        }
        if (!flashbackStore.indexNames.contains('by_word')) {
          flashbackStore.createIndex('by_word', 'word', { unique: false });
        }
        if (!flashbackStore.indexNames.contains('by_created')) {
          flashbackStore.createIndex('by_created', 'createdAt', { unique: false });
        }
        let episodeProfileStore: IDBObjectStore;
        if (!db.objectStoreNames.contains(STORE_EPISODE_PROFILES)) {
          episodeProfileStore = db.createObjectStore(STORE_EPISODE_PROFILES, { keyPath: 'mediaKey' });
        } else {
          episodeProfileStore = request.transaction!.objectStore(STORE_EPISODE_PROFILES);
        }
        if (!episodeProfileStore.indexNames.contains('by_title_norm')) {
          episodeProfileStore.createIndex('by_title_norm', 'titleNorm', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_KOTOMESH_CACHE)) {
          db.createObjectStore(STORE_KOTOMESH_CACHE, { keyPath: 'cacheKey' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };

      request.onerror = () => {
        idbDisabled = true;
        dbPromise = null;
        resolve(null);
      };

      request.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      idbDisabled = true;
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/**
 * Resets the in-memory IndexedDB fallback state. Intended exclusively for unit tests.
 */
export function resetMemoryIdbForTests(): void {
  memVocab.clear();
  memOutbox.clear();
  memMeta.clear();
  memFlashbacks.clear();
  memEpisodeProfiles.clear();
  memKotoMesh.clear();
  dbPromise = null;
  idbDisabled = false;
}

// ---------------------------------------------------------------------------
// Vocab Store
// ---------------------------------------------------------------------------

export async function idbGetAllVocab(): Promise<Record<string, VocabEntry>> {
  const db = await openDb();
  if (!db) {
    const out: Record<string, VocabEntry> = {};
    for (const [word, entry] of memVocab.entries()) {
      out[word] = cloneValue(entry);
    }
    return out;
  }

  try {
    const tx = db.transaction(STORE_VOCAB, 'readonly');
    const store = tx.objectStore(STORE_VOCAB);
    const all = await requestToPromise<VocabEntry[]>(store.getAll());
    const out: Record<string, VocabEntry> = {};
    for (const entry of all) {
      if (entry?.word) {
        out[entry.word] = entry;
      }
    }
    return out;
  } catch {
    const out: Record<string, VocabEntry> = {};
    for (const [word, entry] of memVocab.entries()) {
      out[word] = cloneValue(entry);
    }
    return out;
  }
}

export async function idbPutVocabEntry(entry: VocabEntry): Promise<void> {
  const db = await openDb();
  if (!db) {
    memVocab.set(entry.word, cloneValue(entry));
    return;
  }

  try {
    const tx = db.transaction(STORE_VOCAB, 'readwrite');
    tx.objectStore(STORE_VOCAB).put(entry);
    await txDone(tx);
  } catch {
    memVocab.set(entry.word, cloneValue(entry));
  }
}

export async function idbBulkPutVocab(entries: VocabEntry[]): Promise<void> {
  if (entries.length === 0) return;

  const db = await openDb();
  if (!db) {
    for (const entry of entries) {
      if (entry?.word) {
        memVocab.set(entry.word, cloneValue(entry));
      }
    }
    return;
  }

  try {
    const tx = db.transaction(STORE_VOCAB, 'readwrite');
    const store = tx.objectStore(STORE_VOCAB);
    for (const entry of entries) {
      if (entry?.word) {
        store.put(entry);
      }
    }
    await txDone(tx);
  } catch {
    for (const entry of entries) {
      if (entry?.word) {
        memVocab.set(entry.word, cloneValue(entry));
      }
    }
  }
}

export async function idbReplaceAllVocab(map: Record<string, VocabEntry>): Promise<void> {
  const entries = Object.values(map);
  const db = await openDb();
  if (!db) {
    memVocab.clear();
    for (const entry of entries) {
      if (entry?.word) {
        memVocab.set(entry.word, cloneValue(entry));
      }
    }
    return;
  }

  try {
    const tx = db.transaction(STORE_VOCAB, 'readwrite');
    const store = tx.objectStore(STORE_VOCAB);
    store.clear();
    for (const entry of entries) {
      if (entry?.word) {
        store.put(entry);
      }
    }
    await txDone(tx);
  } catch {
    memVocab.clear();
    for (const entry of entries) {
      if (entry?.word) {
        memVocab.set(entry.word, cloneValue(entry));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Anki Outbox Store (Ghost Mining)
// ---------------------------------------------------------------------------

export async function idbEnqueueAnkiCard(pending: PendingAnkiCard): Promise<void> {
  const db = await openDb();
  if (!db) {
    memOutbox.set(pending.id, cloneValue(pending));
    return;
  }

  try {
    const tx = db.transaction(STORE_ANKI_OUTBOX, 'readwrite');
    tx.objectStore(STORE_ANKI_OUTBOX).put(pending);
    await txDone(tx);
  } catch {
    memOutbox.set(pending.id, cloneValue(pending));
  }
}

export async function idbListAnkiOutbox(): Promise<PendingAnkiCard[]> {
  const db = await openDb();
  if (!db) {
    return Array.from(memOutbox.values())
      .map((item) => cloneValue(item))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  try {
    const tx = db.transaction(STORE_ANKI_OUTBOX, 'readonly');
    const items = await requestToPromise<PendingAnkiCard[]>(
      tx.objectStore(STORE_ANKI_OUTBOX).getAll()
    );
    return items.sort((a, b) => a.createdAt - b.createdAt);
  } catch {
    return Array.from(memOutbox.values())
      .map((item) => cloneValue(item))
      .sort((a, b) => a.createdAt - b.createdAt);
  }
}

export async function idbRemoveAnkiOutboxItem(id: string): Promise<void> {
  const db = await openDb();
  if (!db) {
    memOutbox.delete(id);
    return;
  }

  try {
    const tx = db.transaction(STORE_ANKI_OUTBOX, 'readwrite');
    tx.objectStore(STORE_ANKI_OUTBOX).delete(id);
    await txDone(tx);
  } catch {
    memOutbox.delete(id);
  }
}

export async function idbUpdateAnkiOutboxItem(pending: PendingAnkiCard): Promise<void> {
  const db = await openDb();
  if (!db) {
    memOutbox.set(pending.id, cloneValue(pending));
    return;
  }

  try {
    const tx = db.transaction(STORE_ANKI_OUTBOX, 'readwrite');
    tx.objectStore(STORE_ANKI_OUTBOX).put(pending);
    await txDone(tx);
  } catch {
    memOutbox.set(pending.id, cloneValue(pending));
  }
}

export async function idbCountAnkiOutbox(): Promise<number> {
  const db = await openDb();
  if (!db) {
    return memOutbox.size;
  }

  try {
    const tx = db.transaction(STORE_ANKI_OUTBOX, 'readonly');
    return await requestToPromise<number>(tx.objectStore(STORE_ANKI_OUTBOX).count());
  } catch {
    return memOutbox.size;
  }
}

// ---------------------------------------------------------------------------
// Sync Metadata Key/Value Store
// ---------------------------------------------------------------------------

export async function idbGetMeta<T = unknown>(key: string): Promise<T | null> {
  const db = await openDb();
  if (!db) {
    if (!memMeta.has(key)) return null;
    return cloneValue(memMeta.get(key) as T);
  }

  try {
    const tx = db.transaction(STORE_SYNC_META, 'readonly');
    const record = await requestToPromise<SyncMetaRecord | undefined>(
      tx.objectStore(STORE_SYNC_META).get(key)
    );
    return record ? (record.value as T) : null;
  } catch {
    if (!memMeta.has(key)) return null;
    return cloneValue(memMeta.get(key) as T);
  }
}

export async function idbSetMeta<T = unknown>(key: string, value: T): Promise<void> {
  const db = await openDb();
  if (!db) {
    memMeta.set(key, cloneValue(value));
    return;
  }

  try {
    const tx = db.transaction(STORE_SYNC_META, 'readwrite');
    tx.objectStore(STORE_SYNC_META).put({ key, value } satisfies SyncMetaRecord);
    await txDone(tx);
  } catch {
    memMeta.set(key, cloneValue(value));
  }
}

// ---------------------------------------------------------------------------
// Flashback Memory Store (v2)
// ---------------------------------------------------------------------------

function filterAndSortFlashbacks(
  items: FlashbackMemory[],
  word: string,
  excludeSourceUrl?: string,
  limit = 10
): FlashbackMemory[] {
  if (limit <= 0) return [];
  const excluded = excludeSourceUrl?.trim() || undefined;
  return items
    .filter((item) => item.word === word && (!excluded || item.sourceUrl !== excluded))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit);
}

export async function idbSaveFlashback(memory: FlashbackMemory): Promise<void> {
  const db = await openDb();
  if (!db) {
    memFlashbacks.set(memory.id, cloneValue(memory));
    return;
  }

  try {
    const tx = db.transaction(STORE_FLASHBACKS, 'readwrite');
    tx.objectStore(STORE_FLASHBACKS).put(memory);
    await txDone(tx);
  } catch {
    memFlashbacks.set(memory.id, cloneValue(memory));
  }
}

export async function idbGetFlashbacksByWord(
  word: string,
  excludeSourceUrl?: string,
  limit = 10
): Promise<FlashbackMemory[]> {
  const targetWord = word.trim();
  if (!targetWord || limit <= 0) return [];

  const db = await openDb();
  if (!db) {
    return filterAndSortFlashbacks(
      Array.from(memFlashbacks.values()).map((m) => cloneValue(m)),
      targetWord,
      excludeSourceUrl,
      limit
    );
  }

  try {
    const tx = db.transaction(STORE_FLASHBACKS, 'readonly');
    const index = tx.objectStore(STORE_FLASHBACKS).index('by_word');
    const matches = await requestToPromise<FlashbackMemory[]>(
      index.getAll(IDBKeyRange.only(targetWord))
    );
    return filterAndSortFlashbacks(matches, targetWord, excludeSourceUrl, limit);
  } catch {
    return filterAndSortFlashbacks(
      Array.from(memFlashbacks.values()).map((m) => cloneValue(m)),
      targetWord,
      excludeSourceUrl,
      limit
    );
  }
}

export async function idbListRecentFlashbacks(
  sinceMs: number,
  limit = 50
): Promise<FlashbackMemory[]> {
  if (limit <= 0) return [];

  const db = await openDb();
  if (!db) {
    return Array.from(memFlashbacks.values())
      .filter((m) => m.createdAt >= sinceMs)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((m) => cloneValue(m));
  }

  try {
    const tx = db.transaction(STORE_FLASHBACKS, 'readonly');
    const index = tx.objectStore(STORE_FLASHBACKS).index('by_created');
    const matches = await requestToPromise<FlashbackMemory[]>(
      index.getAll(IDBKeyRange.lowerBound(sinceMs))
    );
    return matches.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  } catch {
    return Array.from(memFlashbacks.values())
      .filter((m) => m.createdAt >= sinceMs)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((m) => cloneValue(m));
  }
}

// ---------------------------------------------------------------------------
// Episode Profiles Store (v2 — Browse Radar)
// ---------------------------------------------------------------------------

export async function idbUpsertEpisodeProfile(profile: EpisodeProfile): Promise<void> {
  const db = await openDb();
  if (!db) {
    memEpisodeProfiles.set(profile.mediaKey, cloneValue(profile));
    return;
  }

  try {
    const tx = db.transaction(STORE_EPISODE_PROFILES, 'readwrite');
    tx.objectStore(STORE_EPISODE_PROFILES).put(profile);
    await txDone(tx);
  } catch {
    memEpisodeProfiles.set(profile.mediaKey, cloneValue(profile));
  }
}

export async function idbListAllEpisodeProfiles(): Promise<EpisodeProfile[]> {
  const db = await openDb();
  if (!db) {
    return Array.from(memEpisodeProfiles.values())
      .map((p) => cloneValue(p))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  try {
    const tx = db.transaction(STORE_EPISODE_PROFILES, 'readonly');
    const all = await requestToPromise<EpisodeProfile[]>(
      tx.objectStore(STORE_EPISODE_PROFILES).getAll()
    );
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return Array.from(memEpisodeProfiles.values())
      .map((p) => cloneValue(p))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
}

export async function idbQueryEpisodeProfiles(
  mediaKeys?: string[],
  titleNorms?: string[]
): Promise<EpisodeProfile[]> {
  if (mediaKeys === undefined && titleNorms === undefined) {
    return idbListAllEpisodeProfiles();
  }

  const keys = Array.from(new Set((mediaKeys ?? []).map((k) => k.trim()).filter(Boolean)));
  const norms = Array.from(new Set((titleNorms ?? []).map((t) => t.trim()).filter(Boolean)));
  if (keys.length === 0 && norms.length === 0) {
    return [];
  }

  const queryMemory = (): EpisodeProfile[] => {
    const keySet = new Set(keys);
    const normSet = new Set(norms);
    const out: EpisodeProfile[] = [];
    for (const profile of memEpisodeProfiles.values()) {
      if (keySet.has(profile.mediaKey) || normSet.has(profile.titleNorm)) {
        out.push(cloneValue(profile));
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  };

  const db = await openDb();
  if (!db) {
    return queryMemory();
  }

  try {
    const tx = db.transaction(STORE_EPISODE_PROFILES, 'readonly');
    const store = tx.objectStore(STORE_EPISODE_PROFILES);
    const normIndex = store.index('by_title_norm');

    const byKey = new Map<string, EpisodeProfile>();

    const keyPromises = keys.map((key) =>
      requestToPromise<EpisodeProfile | undefined>(store.get(key))
    );
    const normPromises = norms.map((norm) =>
      requestToPromise<EpisodeProfile[]>(normIndex.getAll(IDBKeyRange.only(norm)))
    );

    const [keyResults, normResults] = await Promise.all([
      Promise.all(keyPromises),
      Promise.all(normPromises),
    ]);

    for (const profile of keyResults) {
      if (profile?.mediaKey) {
        byKey.set(profile.mediaKey, profile);
      }
    }
    for (const group of normResults) {
      for (const profile of group) {
        if (profile?.mediaKey) {
          byKey.set(profile.mediaKey, profile);
        }
      }
    }

    return Array.from(byKey.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return queryMemory();
  }
}

// ---------------------------------------------------------------------------
// KotoMesh Transcript Cache Store (v3)
// ---------------------------------------------------------------------------

function buildKotoMeshCacheKey(mediaKey: string, language: TargetLanguage = 'ja'): string {
  return `${language}:${mediaKey.trim()}`;
}

function stripKotoMeshCacheKey(record: KotoMeshCacheRecord): KotoMeshTranscript {
  const { cacheKey: _cacheKey, ...transcript } = record;
  return transcript;
}

export async function idbGetKotoMeshTranscript(
  mediaKey: string,
  language: TargetLanguage = 'ja'
): Promise<KotoMeshTranscript | null> {
  const cleanKey = mediaKey.trim();
  if (!cleanKey) return null;
  const cacheKey = buildKotoMeshCacheKey(cleanKey, language);

  const db = await openDb();
  if (!db) {
    const hit = memKotoMesh.get(cacheKey);
    return hit ? cloneValue(hit) : null;
  }

  try {
    const tx = db.transaction(STORE_KOTOMESH_CACHE, 'readonly');
    const record = await requestToPromise<KotoMeshCacheRecord | undefined>(
      tx.objectStore(STORE_KOTOMESH_CACHE).get(cacheKey)
    );
    return record ? stripKotoMeshCacheKey(record) : null;
  } catch {
    const hit = memKotoMesh.get(cacheKey);
    return hit ? cloneValue(hit) : null;
  }
}

export async function idbPutKotoMeshTranscript(transcript: KotoMeshTranscript): Promise<void> {
  const cleanKey = transcript.mediaKey.trim();
  if (!cleanKey) return;
  const language: TargetLanguage = transcript.language ?? 'ja';
  const cacheKey = buildKotoMeshCacheKey(cleanKey, language);

  const normalized: KotoMeshTranscript = {
    ...transcript,
    mediaKey: cleanKey,
    language,
  };
  const record: KotoMeshCacheRecord = { ...normalized, cacheKey };

  const db = await openDb();
  if (!db) {
    memKotoMesh.set(cacheKey, cloneValue(normalized));
    return;
  }

  try {
    const tx = db.transaction(STORE_KOTOMESH_CACHE, 'readwrite');
    tx.objectStore(STORE_KOTOMESH_CACHE).put(record);
    await txDone(tx);
  } catch {
    memKotoMesh.set(cacheKey, cloneValue(normalized));
  }
}
