import { strFromU8, unzipSync } from 'fflate';
import type { DictionaryEntry, DictionarySense, YomitanDictMeta } from '../types';

const YOMITAN_DB_NAME = 'kotostream_yomitan_v1';
const YOMITAN_DB_VERSION = 1;

const STORE_DICTS = 'dicts';
const STORE_TERMS = 'terms';
const IMPORT_BATCH_SIZE = 1000;
const DELETE_BATCH_SIZE = 2000;

export interface YomitanStoredTerm {
  dictId: string;
  expression: string;
  reading: string;
  definitionTags: string[];
  rules: string[];
  score: number;
  glosses: string[];
  sequence: number;
  termTags: string[];
}

interface YomitanIndexJson {
  title?: unknown;
  revision?: unknown;
  format?: unknown;
  version?: unknown;
}

// ---------------------------------------------------------------------------
// In-memory fallback (Node/Vitest or environments where IndexedDB is disabled)
// ---------------------------------------------------------------------------

const memDicts = new Map<string, YomitanDictMeta>();
let memTerms: YomitanStoredTerm[] = [];
const memByExpression = new Map<string, YomitanStoredTerm[]>();
const memByReading = new Map<string, YomitanStoredTerm[]>();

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

function openYomitanDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) {
    return Promise.resolve(null);
  }
  if (dbPromise) {
    return dbPromise;
  }

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(YOMITAN_DB_NAME, YOMITAN_DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_DICTS)) {
          db.createObjectStore(STORE_DICTS, { keyPath: 'id' });
        }
        let termsStore: IDBObjectStore;
        if (!db.objectStoreNames.contains(STORE_TERMS)) {
          termsStore = db.createObjectStore(STORE_TERMS, { autoIncrement: true });
        } else {
          termsStore = request.transaction!.objectStore(STORE_TERMS);
        }
        if (!termsStore.indexNames.contains('by_expression')) {
          termsStore.createIndex('by_expression', 'expression', { unique: false });
        }
        if (!termsStore.indexNames.contains('by_reading')) {
          termsStore.createIndex('by_reading', 'reading', { unique: false });
        }
        if (!termsStore.indexNames.contains('by_dict')) {
          termsStore.createIndex('by_dict', 'dictId', { unique: false });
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

function indexMemTerm(term: YomitanStoredTerm): void {
  const exprBucket = memByExpression.get(term.expression);
  if (exprBucket) {
    exprBucket.push(term);
  } else {
    memByExpression.set(term.expression, [term]);
  }

  if (term.reading) {
    const readBucket = memByReading.get(term.reading);
    if (readBucket) {
      readBucket.push(term);
    } else {
      memByReading.set(term.reading, [term]);
    }
  }
}

function rebuildMemIndexes(): void {
  memByExpression.clear();
  memByReading.clear();
  for (const term of memTerms) {
    indexMemTerm(term);
  }
}

/**
 * Resets the in-memory Yomitan IndexedDB fallback state. Intended exclusively for unit tests.
 */
export function resetYomitanMemoryStoreForTests(): void {
  memDicts.clear();
  memTerms = [];
  memByExpression.clear();
  memByReading.clear();
  dbPromise = null;
  idbDisabled = false;
}

// ---------------------------------------------------------------------------
// Gloss Extraction (Yomitan v3 plain strings, text nodes, structured-content)
// ---------------------------------------------------------------------------

const SKIP_TAGS = new Set(['rt', 'rp', 'img', 'style', 'script']);
const BLOCK_TAGS = new Set([
  'div',
  'p',
  'tr',
  'section',
  'article',
  'header',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'dt',
  'dd',
  'ul',
  'ol',
  'table',
  'thead',
  'tbody',
  'tfoot',
]);
const CELL_TAGS = new Set(['td', 'th']);
const SENTENCE_END_PUNCT_RE = /[。！？.!?;；、,:\s]$/;

function appendWithSeparator(acc: string, piece: string, separator: '; ' | ' '): string {
  const cleanPiece = piece.trim();
  if (!cleanPiece) return acc;
  if (!acc) return cleanPiece;
  const trimmedAcc = acc.trimEnd();
  if (!trimmedAcc) return cleanPiece;
  if (separator === '; ' && SENTENCE_END_PUNCT_RE.test(trimmedAcc)) {
    return `${trimmedAcc} ${cleanPiece}`;
  }
  return `${trimmedAcc}${separator}${cleanPiece}`;
}

function flattenStructuredNode(node: unknown): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);

  if (Array.isArray(node)) {
    let out = '';
    for (const child of node) {
      if (child === null || child === undefined) continue;
      if (typeof child === 'object' && !Array.isArray(child)) {
        const rec = child as Record<string, unknown>;
        const tag = typeof rec.tag === 'string' ? rec.tag.toLowerCase() : '';
        if (SKIP_TAGS.has(tag)) continue;
        if (tag === 'br') {
          if (out && !out.endsWith('\n') && !SENTENCE_END_PUNCT_RE.test(out)) {
            out = `${out.trimEnd()}; `;
          } else if (out && !out.endsWith(' ')) {
            out = `${out} `;
          }
          continue;
        }
        const piece = flattenStructuredNode(child);
        if (!piece.trim()) continue;
        if (tag === 'li') {
          out = appendWithSeparator(out, piece, '; ');
        } else if (BLOCK_TAGS.has(tag) || CELL_TAGS.has(tag)) {
          out = appendWithSeparator(out, piece, ' ');
        } else {
          out += piece;
        }
      } else {
        const piece = flattenStructuredNode(child);
        if (!piece) continue;
        // Separate sibling string entries cleanly if prior text came from a block/li break
        if (out.endsWith('; ') || out.endsWith(' ')) {
          out += piece.trimStart();
        } else {
          out += piece;
        }
      }
    }
    return out;
  }

  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    const type = typeof rec.type === 'string' ? rec.type : '';

    if (type === 'image') return '';
    if (type === 'text') {
      return typeof rec.text === 'string' ? rec.text : '';
    }
    if (type === 'structured-content') {
      return flattenStructuredNode(rec.content);
    }

    const tag = typeof rec.tag === 'string' ? rec.tag.toLowerCase() : '';
    if (SKIP_TAGS.has(tag)) return '';
    if (tag === 'br') return '; ';

    if ('content' in rec) {
      return flattenStructuredNode(rec.content);
    }
    if (typeof rec.text === 'string') {
      return rec.text;
    }
  }

  return '';
}

function normalizeGlossText(raw: string): string {
  return raw
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*;\s*(?:;\s*)+/g, '; ')
    .replace(/^\s*;\s*/, '')
    .replace(/\s*;\s*$/, '')
    .trim();
}

/**
 * Pure helper that flattens any Yomitan v3 glossary entry into clean, readable text.
 * Supports plain strings, `{ type: 'text', text }`, `{ type: 'structured-content', content }`,
 * and arrays of strings/nodes while inserting clean separators for `<li>`/`<div>`/`<br>`
 * and skipping furigana `<rt>` / `<rp>` noise.
 */
export function extractYomitanGlossText(glossItem: unknown): string {
  if (glossItem === null || glossItem === undefined) return '';
  if (typeof glossItem === 'string') {
    return normalizeGlossText(glossItem);
  }
  if (Array.isArray(glossItem)) {
    const parts: string[] = [];
    for (const item of glossItem) {
      const text = extractYomitanGlossText(item);
      if (text) parts.push(text);
    }
    return normalizeGlossText(parts.join('; '));
  }
  return normalizeGlossText(flattenStructuredNode(glossItem));
}

// ---------------------------------------------------------------------------
// Yomitan .zip Archive Parser
// ---------------------------------------------------------------------------

function hashStringHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function buildDictId(title: string, revision: string): string {
  const asciiSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  const hash = hashStringHex(`${title}\0${revision}`);
  return asciiSlug ? `yomitan_${asciiSlug}_${hash}` : `yomitan_${hash}`;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function splitTags(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return value
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Parses a standard Yomitan / Yomichan v3 `.zip` dictionary archive (`index.json` + `term_bank_*.json`).
 */
export function parseYomitanZip(zipBytes: Uint8Array): {
  meta: YomitanDictMeta;
  terms: YomitanStoredTerm[];
} {
  const files = unzipSync(zipBytes);

  let indexBytes: Uint8Array | null = null;
  const termBanks: Array<{ bankNum: number; bytes: Uint8Array }> = [];

  for (const [path, bytes] of Object.entries(files)) {
    if (!bytes || bytes.length === 0) continue;
    if (/(^|\/)(__MACOSX|\.DS_Store)/i.test(path)) continue;
    const name = baseName(path);
    if (name.toLowerCase() === 'index.json') {
      indexBytes = bytes;
      continue;
    }
    const bankMatch = /^term_bank_(\d+)\.json$/i.exec(name);
    if (bankMatch) {
      termBanks.push({ bankNum: Number(bankMatch[1]), bytes });
    }
  }

  if (!indexBytes) {
    throw new Error('Invalid Yomitan dictionary archive: missing index.json');
  }

  let indexJson: YomitanIndexJson;
  try {
    indexJson = JSON.parse(strFromU8(indexBytes)) as YomitanIndexJson;
  } catch {
    throw new Error('Invalid Yomitan dictionary archive: malformed index.json');
  }

  const title =
    typeof indexJson.title === 'string' && indexJson.title.trim()
      ? indexJson.title.trim()
      : 'Yomitan Dictionary';
  const revision =
    typeof indexJson.revision === 'string' && indexJson.revision.trim()
      ? indexJson.revision.trim()
      : '1';
  const dictId = buildDictId(title, revision);

  termBanks.sort((a, b) => a.bankNum - b.bankNum);

  const terms: YomitanStoredTerm[] = [];

  for (const bank of termBanks) {
    let rows: unknown;
    try {
      rows = JSON.parse(strFromU8(bank.bytes));
    } catch {
      continue;
    }
    if (!Array.isArray(rows)) continue;

    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const expression = typeof row[0] === 'string' ? row[0].trim() : '';
      if (!expression) continue;

      const rawReading = typeof row[1] === 'string' ? row[1].trim() : '';
      const reading = rawReading || expression;
      const definitionTags = splitTags(row[2]);
      const rules = splitTags(row[3]);
      const score = typeof row[4] === 'number' && Number.isFinite(row[4]) ? row[4] : 0;

      const rawGlossary = Array.isArray(row[5]) ? row[5] : [row[5]];
      const glossSet = new Set<string>();
      for (const item of rawGlossary) {
        const text = extractYomitanGlossText(item);
        if (text) glossSet.add(text);
      }
      if (glossSet.size === 0) continue;

      const sequence = typeof row[6] === 'number' && Number.isFinite(row[6]) ? row[6] : 0;
      const termTags = splitTags(row[7]);

      terms.push({
        dictId,
        expression,
        reading,
        definitionTags,
        rules,
        score,
        glosses: Array.from(glossSet),
        sequence,
        termTags,
      });
    }
  }

  const meta: YomitanDictMeta = {
    id: dictId,
    title,
    revision,
    entryCount: terms.length,
    importedAt: Date.now(),
  };

  return { meta, terms };
}

// ---------------------------------------------------------------------------
// IndexedDB CRUD & Lookup API
// ---------------------------------------------------------------------------

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function deleteTermsByDictInIdb(db: IDBDatabase, dictId: string): Promise<void> {
  const readTx = db.transaction(STORE_TERMS, 'readonly');
  const index = readTx.objectStore(STORE_TERMS).index('by_dict');
  const keys = await requestToPromise<IDBValidKey[]>(index.getAllKeys(IDBKeyRange.only(dictId)));
  if (keys.length === 0) return;

  for (let offset = 0; offset < keys.length; offset += DELETE_BATCH_SIZE) {
    const batch = keys.slice(offset, offset + DELETE_BATCH_SIZE);
    const tx = db.transaction(STORE_TERMS, 'readwrite');
    const store = tx.objectStore(STORE_TERMS);
    for (const key of batch) {
      store.delete(key);
    }
    await txDone(tx);
    if (offset + DELETE_BATCH_SIZE < keys.length) {
      await yieldToEventLoop();
    }
  }
}

/**
 * Parses and imports a Yomitan `.zip` dictionary into local IndexedDB in chunked batches of 1000
 * so importing large dictionaries (150k+ entries) never locks the UI thread.
 */
export async function importYomitanZip(
  zipBytes: Uint8Array,
  onProgress?: (pct: number) => void
): Promise<YomitanDictMeta> {
  onProgress?.(5);
  const { meta, terms } = parseYomitanZip(zipBytes);
  onProgress?.(15);

  const db = await openYomitanDb();
  if (!db) {
    // Replace any existing terms for the same dictionary id
    if (memDicts.has(meta.id)) {
      memTerms = memTerms.filter((t) => t.dictId !== meta.id);
      rebuildMemIndexes();
    }

    const total = terms.length;
    for (let offset = 0; offset < total; offset += IMPORT_BATCH_SIZE) {
      const end = Math.min(offset + IMPORT_BATCH_SIZE, total);
      for (let i = offset; i < end; i++) {
        const cloned = cloneValue(terms[i]);
        memTerms.push(cloned);
        indexMemTerm(cloned);
      }
      if (total > 0) {
        const pct = 15 + Math.round((end / total) * 80);
        onProgress?.(Math.min(95, pct));
      }
      if (end < total) {
        await yieldToEventLoop();
      }
    }

    memDicts.set(meta.id, cloneValue(meta));
    onProgress?.(100);
    return cloneValue(meta);
  }

  try {
    // Clean up any previous copy of the same dictionary ID before inserting
    await deleteTermsByDictInIdb(db, meta.id);

    const total = terms.length;
    for (let offset = 0; offset < total; offset += IMPORT_BATCH_SIZE) {
      const end = Math.min(offset + IMPORT_BATCH_SIZE, total);
      const tx = db.transaction(STORE_TERMS, 'readwrite');
      const store = tx.objectStore(STORE_TERMS);
      for (let i = offset; i < end; i++) {
        store.add(terms[i]);
      }
      await txDone(tx);

      if (total > 0) {
        const pct = 15 + Math.round((end / total) * 80);
        onProgress?.(Math.min(95, pct));
      }
      if (end < total) {
        await yieldToEventLoop();
      }
    }

    const metaTx = db.transaction(STORE_DICTS, 'readwrite');
    metaTx.objectStore(STORE_DICTS).put(meta);
    await txDone(metaTx);

    onProgress?.(100);
    return meta;
  } catch {
    // Seamless fallback to in-memory store if IDB write fails mid-flight
    if (memDicts.has(meta.id)) {
      memTerms = memTerms.filter((t) => t.dictId !== meta.id);
      rebuildMemIndexes();
    }
    for (const term of terms) {
      const cloned = cloneValue(term);
      memTerms.push(cloned);
      indexMemTerm(cloned);
    }
    memDicts.set(meta.id, cloneValue(meta));
    onProgress?.(100);
    return cloneValue(meta);
  }
}

/**
 * Lists all locally installed Yomitan dictionaries, ordered by import time ascending.
 */
export async function listYomitanDicts(): Promise<YomitanDictMeta[]> {
  const db = await openYomitanDb();
  if (!db) {
    return Array.from(memDicts.values())
      .map((d) => cloneValue(d))
      .sort((a, b) => a.importedAt - b.importedAt);
  }

  try {
    const tx = db.transaction(STORE_DICTS, 'readonly');
    const dicts = await requestToPromise<YomitanDictMeta[]>(tx.objectStore(STORE_DICTS).getAll());
    return dicts.sort((a, b) => a.importedAt - b.importedAt);
  } catch {
    return Array.from(memDicts.values())
      .map((d) => cloneValue(d))
      .sort((a, b) => a.importedAt - b.importedAt);
  }
}

/**
 * Deletes an installed Yomitan dictionary and all of its indexed terms.
 */
export async function deleteYomitanDict(dictId: string): Promise<void> {
  const db = await openYomitanDb();
  if (!db) {
    memDicts.delete(dictId);
    memTerms = memTerms.filter((t) => t.dictId !== dictId);
    rebuildMemIndexes();
    return;
  }

  try {
    await deleteTermsByDictInIdb(db, dictId);
    const tx = db.transaction(STORE_DICTS, 'readwrite');
    tx.objectStore(STORE_DICTS).delete(dictId);
    await txDone(tx);
  } catch {
    memDicts.delete(dictId);
    memTerms = memTerms.filter((t) => t.dictId !== dictId);
    rebuildMemIndexes();
  }
}

/**
 * Returns true if at least one local Yomitan dictionary is installed.
 */
export async function hasInstalledYomitanDicts(): Promise<boolean> {
  const db = await openYomitanDb();
  if (!db) {
    return memDicts.size > 0;
  }

  try {
    const tx = db.transaction(STORE_DICTS, 'readonly');
    const count = await requestToPromise<number>(tx.objectStore(STORE_DICTS).count());
    return count > 0;
  } catch {
    return memDicts.size > 0;
  }
}

const COMMON_TERM_TAG_RE = /^(?:P|⭐|★|ichi1|news1|spec1|gai1|common)$/i;

function isCommonTerm(term: YomitanStoredTerm): boolean {
  if (term.score > 0) return true;
  return term.termTags.some((tag) => COMMON_TERM_TAG_RE.test(tag));
}

async function queryTermsByIndex(
  indexName: 'by_expression' | 'by_reading',
  key: string
): Promise<YomitanStoredTerm[]> {
  const db = await openYomitanDb();
  if (!db) {
    const bucket = indexName === 'by_expression' ? memByExpression.get(key) : memByReading.get(key);
    return bucket ? bucket.map((t) => cloneValue(t)) : [];
  }

  try {
    const tx = db.transaction(STORE_TERMS, 'readonly');
    const index = tx.objectStore(STORE_TERMS).index(indexName);
    return await requestToPromise<YomitanStoredTerm[]>(index.getAll(IDBKeyRange.only(key)));
  } catch {
    const bucket = indexName === 'by_expression' ? memByExpression.get(key) : memByReading.get(key);
    return bucket ? bucket.map((t) => cloneValue(t)) : [];
  }
}

const KANJI_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/;
const UK_TAG_RE = /^(?:uk|usually[-_\s]?kana)$/i;

/**
 * Looks up ALL distinct candidate entries matching a word or reading in all installed
 * local Yomitan dictionaries.
 * - For kana-only queries (e.g. しごく), queries BOTH `by_expression` and `by_reading`
 *   so kanji homophones sharing that reading (e.g. 至極 and 扱く) are both returned.
 * - Groups rows by distinct `(expression, reading)` so unrelated homophones remain
 *   separate selectable entries instead of being merged together.
 */
export async function lookupYomitanMatches(
  word: string,
  reading?: string
): Promise<DictionaryEntry[]> {
  const query = word.trim();
  const targetReading = reading?.trim() || undefined;
  if (!query) return [];

  const isKanaQuery = !KANJI_CHAR_RE.test(query);

  let hits = await queryTermsByIndex('by_expression', query);

  if (isKanaQuery || hits.length === 0) {
    const readingHits = await queryTermsByIndex('by_reading', query);
    if (readingHits.length > 0) {
      if (hits.length === 0) {
        hits = readingHits;
      } else {
        const seenRows = new Set(
          hits.map((h) => `${h.dictId}\0${h.expression}\0${h.reading}\0${h.sequence}\0${h.glosses.join('|')}`)
        );
        for (const rh of readingHits) {
          const rowKey = `${rh.dictId}\0${rh.expression}\0${rh.reading}\0${rh.sequence}\0${rh.glosses.join('|')}`;
          if (!seenRows.has(rowKey)) {
            seenRows.add(rowKey);
            hits.push(rh);
          }
        }
      }
    }
  }

  if (hits.length === 0 && targetReading && targetReading !== query) {
    hits = await queryTermsByIndex('by_reading', targetReading);
  }

  if (hits.length === 0) return [];

  hits.sort((a, b) => {
    if (targetReading) {
      const aReadMatch = a.reading === targetReading ? 1 : 0;
      const bReadMatch = b.reading === targetReading ? 1 : 0;
      if (aReadMatch !== bReadMatch) return bReadMatch - aReadMatch;
    }
    const aExactExpr = a.expression === query ? 1 : 0;
    const bExactExpr = b.expression === query ? 1 : 0;
    if (aExactExpr !== bExactExpr) return bExactExpr - aExactExpr;

    if (b.score !== a.score) return b.score - a.score;
    return a.sequence - b.sequence;
  });

  const dicts = await listYomitanDicts();
  const dictTitleMap = new Map(dicts.map((d) => [d.id, d.title]));

  // Group hits by distinct (expression, reading) so homophones like 至極 and 扱く stay separate
  const groups = new Map<string, YomitanStoredTerm[]>();
  for (const term of hits) {
    const groupKey = `${term.expression}\0${term.reading || term.expression}`;
    const bucket = groups.get(groupKey);
    if (bucket) {
      bucket.push(term);
    } else {
      groups.set(groupKey, [term]);
    }
  }

  const entries: DictionaryEntry[] = [];
  for (const groupHits of groups.values()) {
    const top = groupHits[0];
    const dictionaryName = dictTitleMap.get(top.dictId) ?? 'Yomitan';
    const seenGlosses = new Set<string>();
    const senses: DictionarySense[] = [];
    const altSet = new Set<string>();
    const ruleSet = new Set<string>();
    let usuallyKana = false;

    for (const term of groupHits) {
      if (term.expression) altSet.add(term.expression);
      if (term.reading) altSet.add(term.reading);
      for (const r of term.rules) {
        if (r) ruleSet.add(r);
      }
      if (
        term.definitionTags.some((t) => UK_TAG_RE.test(t)) ||
        term.termTags.some((t) => UK_TAG_RE.test(t))
      ) {
        usuallyKana = true;
      }

      const uniqueDefs: string[] = [];
      for (const gloss of term.glosses) {
        const normalized = gloss.trim();
        if (!normalized || seenGlosses.has(normalized)) continue;
        seenGlosses.add(normalized);
        uniqueDefs.push(normalized);
      }

      if (uniqueDefs.length > 0 && senses.length < 8) {
        senses.push({
          definitions: uniqueDefs,
          partsOfSpeech: term.definitionTags.slice(0, 4),
        });
      }
    }

    if (senses.length === 0) continue;

    entries.push({
      word: top.expression,
      reading: top.reading || top.expression,
      altForms: Array.from(altSet),
      senses,
      isCommon: groupHits.some(isCommonTerm),
      ...(usuallyKana ? { usuallyKana: true } : {}),
      ...(ruleSet.size > 0 ? { inflectionRules: Array.from(ruleSet) } : {}),
      source: 'yomitan',
      dictionaryName,
    });

    if (entries.length >= 10) break;
  }

  return entries;
}

/**
 * Looks up a word in all installed local Yomitan dictionaries and returns the top match.
 */
export async function lookupYomitan(
  word: string,
  reading?: string
): Promise<DictionaryEntry | null> {
  const matches = await lookupYomitanMatches(word, reading);
  return matches[0] ?? null;
}
