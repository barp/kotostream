import type { ConvexHttpClient } from 'convex/browser';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { CardType, MinedCard, ScreenshotFormat } from '../types';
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
  screenshotDataUrl?: string;
  screenshotFormat?: ScreenshotFormat;
  audioBase64?: string;
  audioMimeType?: string;
  ankiNoteId?: number;
  ankiSentAt?: number;
}

function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function dataUrlToBlob(dataUrl: string, fallbackMime: string): Blob {
  const match = dataUrl.match(/^data:([^;]+);base64,/i);
  const mime = match?.[1] || fallbackMime;
  const bytes = base64ToUint8Array(dataUrl);
  return new Blob([bytes.buffer as ArrayBuffer], { type: mime });
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const bytes = base64ToUint8Array(base64);
  return new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
}

async function uploadBlobToConvexStorage(
  client: ConvexHttpClient,
  blob: Blob
): Promise<Id<'_storage'>> {
  const uploadUrl = await client.mutation(api.cards.generateUploadUrl, {});
  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'application/octet-stream' },
    body: blob,
  });
  if (!res.ok) {
    throw new Error(`Media upload failed (${res.status})`);
  }
  const json = (await res.json()) as { storageId?: string };
  if (!json.storageId) {
    throw new Error('Media upload did not return a storageId.');
  }
  return json.storageId as Id<'_storage'>;
}

async function uploadCardMedia(
  client: ConvexHttpClient,
  media: {
    screenshotDataUrl?: string;
    screenshotFormat?: ScreenshotFormat;
    audioBase64?: string;
    audioMimeType?: string;
  }
): Promise<{
  screenshotStorageId?: Id<'_storage'>;
  screenshotFormat?: ScreenshotFormat;
  audioStorageId?: Id<'_storage'>;
  audioMimeType?: string;
}> {
  const [screenshotStorageId, audioStorageId] = await Promise.all([
    media.screenshotDataUrl
      ? uploadBlobToConvexStorage(
          client,
          dataUrlToBlob(
            media.screenshotDataUrl,
            media.screenshotFormat === 'jpeg' ? 'image/jpeg' : 'image/webp'
          )
        )
      : Promise.resolve(undefined),
    media.audioBase64
      ? uploadBlobToConvexStorage(
          client,
          base64ToBlob(media.audioBase64, media.audioMimeType || 'audio/wav')
        )
      : Promise.resolve(undefined),
  ]);

  return {
    screenshotStorageId,
    screenshotFormat: screenshotStorageId ? (media.screenshotFormat ?? 'webp') : undefined,
    audioStorageId,
    audioMimeType: audioStorageId ? (media.audioMimeType || 'audio/wav') : undefined,
  };
}

/**
 * Fetches O(log n) mined card count from Convex's @convex-dev/aggregate component.
 */
export async function fetchCloudMinedCardCount(): Promise<number> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return 0;
  return client.query(api.cards.count, {});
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
        screenshotUrl?: string;
        screenshotFormat?: ScreenshotFormat;
        audioUrl?: string;
        audioMimeType?: string;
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
        hasScreenshot: Boolean(doc.screenshotUrl),
        screenshotUrl: doc.screenshotUrl,
        screenshotFormat: doc.screenshotFormat,
        hasAudio: Boolean(doc.audioUrl),
        audioUrl: doc.audioUrl,
        audioMimeType: doc.audioMimeType,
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
 * Creates a mined card record in Convex, uploading screenshot & audio blobs to Convex File Storage.
 */
export async function createCloudMinedCard(input: CreateCloudCardInput): Promise<MinedCard> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) {
    throw new Error('Sign in to KotoStream Cloud to save mined cards.');
  }

  const uploadedMedia = await uploadCardMedia(client, {
    screenshotDataUrl: input.screenshotDataUrl,
    screenshotFormat: input.screenshotFormat,
    audioBase64: input.audioBase64,
    audioMimeType: input.audioMimeType,
  });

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
    screenshotStorageId: uploadedMedia.screenshotStorageId,
    screenshotFormat: uploadedMedia.screenshotFormat,
    audioStorageId: uploadedMedia.audioStorageId,
    audioMimeType: uploadedMedia.audioMimeType,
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
    hasScreenshot: Boolean(res.screenshotUrl),
    screenshotUrl: res.screenshotUrl,
    screenshotFormat: uploadedMedia.screenshotFormat,
    hasAudio: Boolean(res.audioUrl),
    audioUrl: res.audioUrl,
    audioMimeType: uploadedMedia.audioMimeType,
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
 * Deletes a mined card record in Convex along with its stored media files.
 */
export async function deleteCloudMinedCard(cardId: string): Promise<boolean> {
  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return false;

  const res = await client.mutation(api.cards.remove, {
    id: cardId as Id<'minedCards'>,
  });
  return res.deleted;
}
