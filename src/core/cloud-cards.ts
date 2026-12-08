import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { CardType, MinedCard } from '../types';
import { getAuthenticatedConvexHttpClient } from './convex-auth';

const PAGE_SIZE = 1000;

export interface CreateCloudCardInput {
  word: string;
  surfaceWord?: string;
  reading: string;
  meaning: string;
  sentence: string;
  translation?: string;
  notes?: string;
  cardType?: CardType;
  sourceTitle: string;
  sourceUrl: string;
  ankiNoteId?: number;
  ankiSentAt?: number;
}

/**
 * Fetches the signed-in user's mined cards (newest first) from Convex using pagination.
 * Returns `null` if signed out or Convex is not configured.
 */
export async function fetchCloudMinedCards(): Promise<MinedCard[] | null> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return null;

  const cards: MinedCard[] = [];
  let cursor: string | null = null;
  let isDone = false;

  while (!isDone) {
    const res: {
      page: Array<{
        _id: string;
        word: string;
        surfaceWord?: string;
        reading: string;
        meaning: string;
        sentence: string;
        translation?: string;
        notes?: string;
        cardType?: CardType;
        sourceTitle: string;
        sourceUrl: string;
        ankiNoteId?: number;
        ankiSentAt?: number;
        createdAt: number;
      }>;
      isDone: boolean;
      continueCursor: string;
    } = await client.query(api.cards.listPage, {
      paginationOpts: { numItems: PAGE_SIZE, cursor },
    });

    for (const doc of res.page) {
      cards.push({
        id: doc._id,
        word: doc.word,
        surfaceWord: doc.surfaceWord,
        reading: doc.reading,
        meaning: doc.meaning,
        sentence: doc.sentence,
        translation: doc.translation,
        notes: doc.notes,
        cardType: doc.cardType,
        sourceTitle: doc.sourceTitle,
        sourceUrl: doc.sourceUrl,
        ankiNoteId: doc.ankiNoteId,
        ankiSentAt: doc.ankiSentAt,
        createdAt: doc.createdAt,
      });
    }

    isDone = res.isDone;
    cursor = res.continueCursor;
    if (!cursor) break;
  }

  return cards;
}

/**
 * Creates a lightweight mined card record in Convex (no media blobs).
 */
export async function createCloudMinedCard(input: CreateCloudCardInput): Promise<MinedCard> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) {
    throw new Error('Sign in to KotoStream Cloud to save mined cards.');
  }

  const res = await client.mutation(api.cards.create, {
    word: input.word,
    surfaceWord: input.surfaceWord,
    reading: input.reading,
    meaning: input.meaning,
    sentence: input.sentence,
    translation: input.translation,
    notes: input.notes,
    cardType: input.cardType,
    sourceTitle: input.sourceTitle,
    sourceUrl: input.sourceUrl,
    ankiNoteId: input.ankiNoteId,
    ankiSentAt: input.ankiSentAt,
  });

  return {
    id: res.id,
    word: input.word,
    surfaceWord: input.surfaceWord,
    reading: input.reading,
    meaning: input.meaning,
    sentence: input.sentence,
    translation: input.translation,
    notes: input.notes,
    cardType: input.cardType,
    sourceTitle: input.sourceTitle,
    sourceUrl: input.sourceUrl,
    ankiNoteId: input.ankiNoteId,
    ankiSentAt: input.ankiSentAt,
    createdAt: res.createdAt,
  };
}

/**
 * Marks a mined card as exported to Anki in Convex.
 */
export async function markCloudCardSentToAnki(
  cardId: string,
  ankiNoteId?: number
): Promise<{ id: string; ankiNoteId?: number; ankiSentAt: number } | null> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return null;

  return client.mutation(api.cards.markSentToAnki, {
    id: cardId as Id<'minedCards'>,
    ankiNoteId,
  });
}

/**
 * Uploads legacy local mined cards in batches of 100 (text metadata only, no media blobs).
 */
export async function bulkImportCloudMinedCards(cards: MinedCard[]): Promise<{ inserted: number; skipped: number }> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) {
    throw new Error('Sign in to KotoStream Cloud to migrate mined cards.');
  }

  await client.mutation(api.account.ensureAccount, {});

  let inserted = 0;
  let skipped = 0;
  const BATCH_SIZE = 100;

  for (let i = 0; i < cards.length; i += BATCH_SIZE) {
    const batch = cards
      .slice(i, i + BATCH_SIZE)
      .map((c) => ({
        word: (c.word ?? '').trim(),
        surfaceWord: c.surfaceWord?.trim() || undefined,
        reading: (c.reading ?? '').trim(),
        meaning: (c.meaning ?? '').trim(),
        sentence: (c.sentence ?? '').trim(),
        translation: c.translation?.trim() || undefined,
        notes: c.notes?.trim() || undefined,
        cardType: c.cardType,
        sourceTitle: (c.sourceTitle ?? '').trim(),
        sourceUrl: (c.sourceUrl ?? '').trim(),
        ankiNoteId: typeof c.ankiNoteId === 'number' ? c.ankiNoteId : undefined,
        ankiSentAt: typeof c.ankiSentAt === 'number' ? c.ankiSentAt : undefined,
        createdAt: typeof c.createdAt === 'number' && c.createdAt > 0 ? c.createdAt : Date.now(),
      }))
      .filter((c) => c.word.length > 0);

    if (batch.length > 0) {
      const res = await client.mutation(api.cards.bulkImport, { cards: batch });
      inserted += res.inserted;
      skipped += res.skipped;
    }
  }

  return { inserted, skipped };
}

/**
 * Deletes a mined card record in Convex.
 */
export async function deleteCloudMinedCard(cardId: string): Promise<boolean> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return false;

  const res = await client.mutation(api.cards.remove, {
    id: cardId as Id<'minedCards'>,
  });
  return res.deleted;
}
