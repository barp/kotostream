import type { PendingAnkiCard, VocabEntry } from '../types';

const DB_NAME = 'kotostream_local_v1';
const DB_VERSION = 1;

const STORE_VOCAB = 'vocab';
const STORE_ANKI_OUTBOX = 'ankiOutbox';
const STORE_SYNC_META = 'syncMeta';

interface SyncMetaRecord {
  key: string;
  value: unknown;
}

// In-memory fallback stores used in Node/Vitest or environments where IndexedDB is unavailable.
const memVocab = new Map<string, VocabEntry>();
const memOutbox = new Map<string, PendingAnkiCard>();
const memMeta = new Map<string, unknown>();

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
