import { api } from '../../convex/_generated/api';
import type { VocabEntry } from '../types';
import { getAuthenticatedConvexHttpClient } from './convex-auth';

const PAGE_SIZE = 4000;
const DELTA_PAGE_SIZE = 1000;
const BULK_BATCH_SIZE = 250;

export interface CloudBulkSyncResult {
  inserted: number;
  updated: number;
  skipped: number;
}

export interface CloudVocabStats {
  known: number;
  learning: number;
  ignored: number;
  total: number;
}

/**
 * Fetches O(log n) vocabulary status counts from Convex's @convex-dev/aggregate component.
 */
export async function fetchCloudVocabStats(): Promise<CloudVocabStats> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) {
    return { known: 0, learning: 0, ignored: 0, total: 0 };
  }
  return client.query(api.vocab.getStats, {});
}

/**
 * Fetches the signed-in user's full vocabulary map from Convex using pagination.
 * Returns `null` if the user is not signed in or Convex is not configured.
 */
export async function fetchCloudVocabMap(): Promise<Record<string, VocabEntry> | null> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return null;

  const map: Record<string, VocabEntry> = {};
  let cursor: string | null = null;
  let isDone = false;

  while (!isDone) {
    const res: {
      page: Array<{
        word: string;
        reading: string;
        meaning: string;
        status: VocabEntry['status'];
        encounters: number;
        firstSeenAt: number;
        updatedAt: number;
      }>;
      isDone: boolean;
      continueCursor: string;
    } = await client.query(api.vocab.listPage, {
      paginationOpts: { numItems: PAGE_SIZE, cursor },
    });
    for (const doc of res.page) {
      map[doc.word] = {
        word: doc.word,
        reading: doc.reading,
        meaning: doc.meaning,
        status: doc.status,
        encounters: doc.encounters,
        firstSeenAt: doc.firstSeenAt,
        updatedAt: doc.updatedAt,
      };
    }
    isDone = res.isDone;
    cursor = res.continueCursor;
    if (!cursor) break;
  }

  return map;
}

/**
 * Incrementally fetches only vocabulary entries updated strictly after `sinceUpdatedAt`.
 * Reads 0 documents when nothing has changed since the last sync watermark.
 * Returns `null` if the user is not signed in or Convex is not configured.
 */
export async function fetchCloudVocabDelta(sinceUpdatedAt: number): Promise<VocabEntry[] | null> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return null;

  const entries: VocabEntry[] = [];
  let cursor: string | null = null;
  let isDone = false;

  while (!isDone) {
    const res: {
      page: Array<{
        word: string;
        reading: string;
        meaning: string;
        status: VocabEntry['status'];
        encounters: number;
        firstSeenAt: number;
        updatedAt: number;
      }>;
      isDone: boolean;
      continueCursor: string;
    } = await client.query(api.vocab.listUpdatedSince, {
      sinceUpdatedAt,
      paginationOpts: { numItems: DELTA_PAGE_SIZE, cursor },
    });

    for (const doc of res.page) {
      entries.push({
        word: doc.word,
        reading: doc.reading,
        meaning: doc.meaning,
        status: doc.status,
        encounters: doc.encounters,
        firstSeenAt: doc.firstSeenAt,
        updatedAt: doc.updatedAt,
      });
    }

    isDone = res.isDone;
    cursor = res.continueCursor;
    if (!cursor) break;
  }

  return entries;
}

/**
 * Upserts a single vocabulary entry to Convex for the signed-in user.
 */
export async function upsertCloudVocabEntry(entry: VocabEntry): Promise<boolean> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return false;

  await client.mutation(api.vocab.upsert, {
    word: entry.word,
    reading: entry.reading,
    meaning: entry.meaning,
    status: entry.status,
    encounters: entry.encounters,
    firstSeenAt: entry.firstSeenAt,
    updatedAt: entry.updatedAt,
  });
  return true;
}

/**
 * Uploads an array of vocabulary entries to Convex in batches of 250 using last-write-wins merge.
 */
export async function bulkSyncCloudVocab(
  entries: VocabEntry[],
  onProgress?: (done: number, total: number) => void
): Promise<CloudBulkSyncResult> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) {
    throw new Error('Sign in to KotoStream Cloud first.');
  }

  // Ensure account row exists before syncing
  await client.mutation(api.account.ensureAccount, {});

  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  const total = entries.length;

  for (let i = 0; i < total; i += BULK_BATCH_SIZE) {
    const batch = entries.slice(i, i + BULK_BATCH_SIZE).map((e) => ({
      word: e.word.trim(),
      reading: e.reading ?? '',
      meaning: e.meaning ?? '',
      status: e.status,
      encounters: Math.max(1, e.encounters ?? 1),
      firstSeenAt: e.firstSeenAt || Date.now(),
      updatedAt: e.updatedAt || Date.now(),
    })).filter((e) => e.word.length > 0);

    if (batch.length > 0) {
      const res = await client.mutation(api.vocab.bulkSync, { entries: batch });
      inserted += res.inserted;
      updated += res.updated;
      skipped += res.skipped;
    }

    onProgress?.(Math.min(i + BULK_BATCH_SIZE, total), total);
  }

  return { inserted, updated, skipped };
}
