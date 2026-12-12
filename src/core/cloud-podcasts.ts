import type { ConvexHttpClient } from 'convex/browser';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type {
  EpisodeProfile,
  FlashbackMemory,
  PodcastEpisodeSummary,
  PodcastFeedInfo,
} from '../types';
import { base64ToUint8 } from './audio-dsp';
import {
  getAuthenticatedConvexHttpClient,
  getConvexSiteUrl,
  getStoredConvexAuth,
} from './convex-auth';

const MAX_LEMMAS_JSON_CHARS = 120_000;
const MAX_CUE_LEMMA_LISTS_JSON_CHARS = 240_000;
const MAX_EPISODE_QUERY_BATCH = 30;

function resolveRssUrl(rssUrl: string): string {
  const trimmed = rssUrl.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const siteUrl = getConvexSiteUrl();
  if (siteUrl && trimmed.startsWith('/')) {
    return `${siteUrl}${trimmed}`;
  }
  return trimmed;
}

function parseEpisodeProfileDoc(doc: {
  mediaKey: string;
  title: string;
  titleNorm: string;
  platform: 'netflix' | 'youtube' | 'prime' | 'other';
  totalWords: number;
  cueCount: number;
  lemmasJson: string;
  cueLemmaListsJson: string;
  updatedAt: number;
}): EpisodeProfile | null {
  try {
    const rawLemmas: unknown = JSON.parse(doc.lemmasJson);
    const rawCueLists: unknown = JSON.parse(doc.cueLemmaListsJson);
    if (!rawLemmas || typeof rawLemmas !== 'object' || Array.isArray(rawLemmas)) {
      return null;
    }
    if (!Array.isArray(rawCueLists)) {
      return null;
    }

    const lemmas: Record<string, number> = {};
    for (const [word, count] of Object.entries(rawLemmas as Record<string, unknown>)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
        lemmas[word] = count;
      }
    }

    const cueLemmaLists: string[][] = rawCueLists
      .filter((item): item is unknown[] => Array.isArray(item))
      .map((list) => list.filter((w): w is string => typeof w === 'string' && w.length > 0));

    return {
      mediaKey: doc.mediaKey,
      title: doc.title,
      titleNorm: doc.titleNorm,
      platform: doc.platform,
      totalWords: doc.totalWords,
      cueCount: doc.cueCount,
      lemmas,
      cueLemmaLists,
      updatedAt: doc.updatedAt,
    };
  } catch {
    return null;
  }
}

async function uploadPodcastBlobToConvexStorage(
  client: ConvexHttpClient,
  blob: Blob
): Promise<Id<'_storage'>> {
  const uploadUrl = await client.mutation(api.podcasts.generateUploadUrl, {});
  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'audio/wav' },
    body: blob,
  });
  if (!res.ok) {
    throw new Error(`Podcast audio upload failed (${res.status})`);
  }
  const json = (await res.json()) as { storageId?: string };
  if (!json.storageId) {
    throw new Error('Podcast audio upload did not return a storageId.');
  }
  return json.storageId as Id<'_storage'>;
}

/**
 * Fetches Déjà Vu flashback memories for a word from Convex Cloud (`cards:getFlashbacksByWord`).
 * Returns `[]` when signed out or Convex is not configured.
 */
export async function cloudGetFlashbacksByWord(
  word: string,
  excludeSourceUrl?: string,
  limit = 3
): Promise<FlashbackMemory[]> {
  const trimmedWord = word.trim();
  if (!trimmedWord || limit <= 0) return [];

  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return [];

  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return [];

  const rows = await client.query(api.cards.getFlashbacksByWord, {
    word: trimmedWord,
    excludeSourceUrl: excludeSourceUrl?.trim() || undefined,
    limit,
  });

  return rows.map((row) => ({
    id: row.id,
    word: row.word,
    reading: row.reading,
    sentence: row.sentence,
    ...(row.translation ? { translation: row.translation } : {}),
    sourceTitle: row.sourceTitle,
    sourceUrl: row.sourceUrl,
    ...(row.screenshotUrl ? { screenshotUrl: row.screenshotUrl } : {}),
    ...(row.audioUrl ? { audioUrl: row.audioUrl } : {}),
    ...(row.audioMimeType ? { audioMimeType: row.audioMimeType } : {}),
    createdAt: row.createdAt,
  }));
}

/**
 * Uploads a non-expressive episode vocabulary profile to Convex Cloud (`episodeProfiles:upsertProfile`).
 * Serializes `lemmas` and `cueLemmaLists` to JSON and silently skips if either exceeds Convex size caps.
 */
export async function cloudUpsertEpisodeProfile(profile: EpisodeProfile): Promise<void> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return;

  const mediaKey = profile.mediaKey.trim();
  const title = profile.title.trim();
  const titleNorm = profile.titleNorm.trim().toLowerCase();
  if (!mediaKey || !title || !titleNorm) return;

  const lemmasJson = JSON.stringify(profile.lemmas ?? {});
  const cueLemmaListsJson = JSON.stringify(profile.cueLemmaLists ?? []);
  if (
    lemmasJson.length > MAX_LEMMAS_JSON_CHARS ||
    cueLemmaListsJson.length > MAX_CUE_LEMMA_LISTS_JSON_CHARS
  ) {
    return;
  }

  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return;

  await client.mutation(api.episodeProfiles.upsertProfile, {
    mediaKey,
    title,
    titleNorm,
    platform: profile.platform,
    totalWords: profile.totalWords,
    cueCount: profile.cueCount,
    lemmasJson,
    cueLemmaListsJson,
  });
}

/**
 * Batch-queries episode vocabulary profiles from Convex Cloud (`episodeProfiles:queryProfiles`)
 * and safely parses their JSON payloads back into `EpisodeProfile` objects.
 */
export async function cloudQueryEpisodeProfiles(
  mediaKeys?: string[],
  titleNorms?: string[]
): Promise<EpisodeProfile[]> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return [];

  const cleanKeys = Array.from(new Set((mediaKeys ?? []).map((k) => k.trim()).filter(Boolean)));
  const cleanNorms = Array.from(
    new Set((titleNorms ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))
  );
  if (cleanKeys.length === 0 && cleanNorms.length === 0) {
    return [];
  }

  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return [];

  const byMediaKey = new Map<string, EpisodeProfile>();
  const batchCount = Math.max(
    Math.ceil(cleanKeys.length / MAX_EPISODE_QUERY_BATCH),
    Math.ceil(cleanNorms.length / MAX_EPISODE_QUERY_BATCH)
  );

  for (let i = 0; i < batchCount; i++) {
    const keySlice = cleanKeys.slice(
      i * MAX_EPISODE_QUERY_BATCH,
      (i + 1) * MAX_EPISODE_QUERY_BATCH
    );
    const normSlice = cleanNorms.slice(
      i * MAX_EPISODE_QUERY_BATCH,
      (i + 1) * MAX_EPISODE_QUERY_BATCH
    );

    const docs = await client.query(api.episodeProfiles.queryProfiles, {
      mediaKeys: keySlice.length > 0 ? keySlice : undefined,
      titleNorms: normSlice.length > 0 ? normSlice : undefined,
    });

    for (const doc of docs) {
      const parsed = parseEpisodeProfileDoc(doc);
      if (parsed) {
        const existing = byMediaKey.get(parsed.mediaKey);
        if (!existing || parsed.updatedAt >= existing.updatedAt) {
          byMediaKey.set(parsed.mediaKey, parsed);
        }
      }
    }
  }

  return Array.from(byMediaKey.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Ensures the signed-in user has a private KotoFM podcast RSS feed token and returns their feed info.
 * Returns `null` when signed out or Convex is not configured.
 */
export async function cloudEnsurePodcastFeed(): Promise<PodcastFeedInfo | null> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return null;

  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return null;

  const res = await client.mutation(api.podcasts.ensureFeed, {});
  return {
    token: res.token,
    rssUrl: resolveRssUrl(res.rssUrl),
    episodes: res.episodes,
  };
}

/**
 * Rotates the signed-in user's private KotoFM RSS feed token, immediately invalidating the old URL.
 * Returns `null` when signed out or Convex is not configured.
 */
export async function cloudRotatePodcastToken(): Promise<PodcastFeedInfo | null> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return null;

  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return null;

  const res = await client.mutation(api.podcasts.rotateFeedToken, {});
  return {
    token: res.token,
    rssUrl: resolveRssUrl(res.rssUrl),
    episodes: res.episodes,
  };
}

/**
 * Uploads a condensed episode or Anki Booster audio mix to Convex File Storage
 * and publishes it to the signed-in user's private KotoFM podcast RSS feed.
 * Returns `null` when signed out or Convex is not configured.
 */
export async function cloudPublishPodcastEpisode(params: {
  kind: 'condensed' | 'anki_booster';
  title: string;
  showTitle: string;
  durationSec: number;
  lineCount: number;
  audioBase64: string;
  mimeType: string;
}): Promise<PodcastEpisodeSummary | null> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return null;

  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return null;

  const bytes = base64ToUint8(params.audioBase64);
  if (!bytes || bytes.byteLength === 0) {
    throw new Error('Invalid or empty podcast audio payload.');
  }

  const mimeType = params.mimeType.trim() || 'audio/wav';
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
  const audioStorageId = await uploadPodcastBlobToConvexStorage(client, blob);

  const episode = await client.mutation(api.podcasts.createEpisode, {
    kind: params.kind,
    title: params.title,
    showTitle: params.showTitle,
    durationSec: params.durationSec,
    lineCount: params.lineCount,
    audioStorageId,
    mimeType,
    bytes: bytes.byteLength,
  });

  return episode;
}

/**
 * Deletes a podcast episode from the signed-in user's KotoFM feed along with its stored audio blob.
 */
export async function cloudDeletePodcastEpisode(episodeId: string): Promise<boolean> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) return false;

  const client = await getAuthenticatedConvexHttpClient();
  if (!client) return false;

  const res = await client.mutation(api.podcasts.deleteEpisode, {
    id: episodeId as Id<'podcastEpisodes'>,
  });
  return Boolean(res?.deleted);
}
