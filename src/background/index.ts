import type {
  AnkiSyncSummary,
  CaptureState,
  DictionaryEntry,
  EpisodeProfile,
  ExtensionMessage,
  FlashbackMemory,
  LookupContext,
  MinedCard,
  RmsFrameSample,
  SavedSubtitleTrack,
  SubtitleLine,
  VocabEntry,
  WordStatus,
} from '../types';
import {
  getSettings,
  getDictMatchesCache,
  cacheDictMatches,
  normalizeVideoUrlKey,
  saveSubtitleTrack,
  mergeVocabAnkiMetadata,
} from '../core/storage';
import {
  idbBulkPutVocab,
  idbGetAllVocab,
  idbGetFlashbacksByWord,
  idbGetMeta,
  idbListAnkiOutbox,
  idbListRecentFlashbacks,
  idbPutVocabEntry,
  idbQueryEpisodeProfiles,
  idbReplaceAllVocab,
  idbSaveFlashback,
  idbSetMeta,
  idbUpdateAnkiOutboxItem,
  idbUpsertEpisodeProfile,
} from '../core/idb-store';
import { getStoredConvexAuth } from '../core/convex-auth';
import {
  bulkSyncCloudVocab,
  fetchCloudVocabDelta,
  fetchCloudVocabMap,
  fetchCloudVocabStats,
  upsertCloudVocabEntry,
} from '../core/cloud-vocab';
import {
  createCloudMinedCard,
  deleteCloudMinedCard,
  fetchCloudMinedCardCount,
  fetchCloudMinedCards,
  markCloudCardSentToAnki,
} from '../core/cloud-cards';
import {
  cloudDeletePodcastEpisode,
  cloudEnsurePodcastFeed,
  cloudGetFlashbacksByWord,
  cloudPublishPodcastEpisode,
  cloudQueryEpisodeProfiles,
  cloudRotatePodcastToken,
  cloudUpsertEpisodeProfile,
} from '../core/cloud-podcasts';
import { lookupWordMatches } from '../core/dictionary';
import { rankDictionaryMatches } from '../core/match-ranker';
import {
  deleteYomitanDict,
  hasInstalledYomitanDicts,
  listYomitanDicts,
} from '../core/yomitan-dict';
import { type AnkiBoosterClip, buildAnkiBoosterMix } from '../core/condensed-audio';
import { invokeAnkiConnect } from '../core/anki';
import {
  findMatchingCloudCardId,
  flushAnkiOutbox,
  getAnkiOutboxCount,
  getLastAnkiSyncSummary,
  ghostMineCardToAnki,
  syncFromAnki,
  type FlushedOutboxItem,
} from '../core/anki-sync';
import { estimateSubtitleOffset } from '../core/acoustic-sync';
import { transcribeAudioChunk, transcribeBatchChunkWithTimestamps } from './stt';
import {
  analyzeSceneOcr,
  analyzeSubtext,
  generateMonolingualGloss,
  translateJapaneseSentence,
} from './translate';
import { downloadJimakuSubtitle, listJimakuFiles, searchJimakuEntries } from './jimaku';
import { isAllowedNetflixSubtitleUrl } from '../core/netflix-subtitles';
import {
  buildYouTubeJson3Url,
  isAllowedYouTubeCaptionUrl,
  parseYouTubeTimedText,
} from '../core/youtube-subtitles';
import {
  isEligibleForKotoMesh,
  lookupKotoMeshTranscript,
  publishKotoMeshTranscript,
  reportKotoMeshOffset,
} from '../core/kotomesh';
import { extractMediaKeyFromUrl } from '../core/episode-profile';
import { analyzeWithMeCab, getMeCabTokenizer } from './mecab';

// Pre-warm MeCab IPADIC dictionary in background so tokenization is instant (<1ms)
void getMeCabTokenizer().catch(() => {});

function syncActionBadge(enabled: boolean) {
  if (!chrome.action) return;
  if (enabled) {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  } else {
    chrome.action.setBadgeBackgroundColor({ color: '#475569' }).catch(() => {});
    chrome.action.setBadgeText({ text: 'OFF' }).catch(() => {});
  }
}

async function syncEnabledAcrossTabs(enabled: boolean) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.id || !tab.url || !/^https?:\/\//i.test(tab.url)) continue;
      const tabId = tab.id;
      chrome.tabs
        .sendMessage(tabId, { type: 'SET_ENABLED', enabled } satisfies ExtensionMessage)
        .catch(() => {
          // If no live content script responded (e.g. tab was open before an extension reload),
          // directly remove any orphaned overlay host elements when disabling!
          if (!enabled) {
            chrome.scripting
              .executeScript({
                target: { tabId },
                func: () => {
                  document.querySelectorAll('#kotostream-overlay-host').forEach((el) => el.remove());
                },
              })
              .catch(() => {});
          }
        });
    }
  } catch {
    // Ignore tab query errors
  }
}

void getSettings().then((s) => syncActionBadge(s.enabled));

const CLOUD_VOCAB_SYNC_META_KEY = 'cloud_vocab_sync_meta_v1';
const CLOUD_CARDS_CACHE_META_KEY = 'cloud_cards_cache_v1';
const CLOUD_VOCAB_SYNC_TTL_MS = 5 * 60 * 1000;
const CLOUD_CARDS_SYNC_TTL_MS = 5 * 60 * 1000;
const EPISODE_PROFILE_MISS_TTL_MS = 10 * 60 * 1000;

interface CloudVocabSyncMeta {
  accountKey: string;
  hasFullSync: boolean;
  lastSyncedAt: number;
  maxUpdatedAt: number;
}

interface CloudCardsCacheMeta {
  accountKey: string;
  syncedAt: number;
  cards: MinedCard[];
}

let cloudVocabCache: Record<string, VocabEntry> | null = null;
let cloudVocabLoadPromise: Promise<Record<string, VocabEntry> | null> | null = null;
let cloudCardsCache: MinedCard[] | null = null;
let cloudCardsLoadPromise: Promise<MinedCard[] | null> | null = null;
const episodeProfileMissCache = new Map<string, number>();

function getAuthAccountKey(auth: { sessionToken?: string; userEmail?: string } | null): string | null {
  if (!auth?.sessionToken) return null;
  const email = auth.userEmail?.trim().toLowerCase();
  return email || `tok:${auth.sessionToken.slice(0, 16)}`;
}

function getMaxVocabUpdatedAt(map: Record<string, VocabEntry>): number {
  let max = 0;
  for (const entry of Object.values(map)) {
    if (typeof entry.updatedAt === 'number' && entry.updatedAt > max) {
      max = entry.updatedAt;
    }
  }
  return max;
}

async function persistCloudCardsCacheToIdb(cards: MinedCard[]): Promise<void> {
  const auth = await getStoredConvexAuth();
  const accountKey = getAuthAccountKey(auth);
  if (!accountKey) return;
  await idbSetMeta<CloudCardsCacheMeta>(CLOUD_CARDS_CACHE_META_KEY, {
    accountKey,
    syncedAt: Date.now(),
    cards,
  }).catch(() => {});
}

function broadcastCardsUpdated() {
  const msg: ExtensionMessage = { type: 'CARDS_UPDATED' };
  chrome.runtime.sendMessage(msg).catch(() => {});
}

async function getCloudCardsCached(forceRefresh = false): Promise<MinedCard[] | null> {
  const auth = await getStoredConvexAuth();
  const accountKey = getAuthAccountKey(auth);
  if (!accountKey) {
    cloudCardsCache = null;
    return null;
  }
  if (!forceRefresh && cloudCardsCache !== null) {
    return cloudCardsCache;
  }
  if (!forceRefresh && cloudCardsLoadPromise) {
    return cloudCardsLoadPromise;
  }

  cloudCardsLoadPromise = (async () => {
    if (!forceRefresh) {
      const persisted = await idbGetMeta<CloudCardsCacheMeta>(CLOUD_CARDS_CACHE_META_KEY).catch(
        () => null
      );
      if (
        persisted &&
        persisted.accountKey === accountKey &&
        Array.isArray(persisted.cards) &&
        Date.now() - persisted.syncedAt < CLOUD_CARDS_SYNC_TTL_MS
      ) {
        cloudCardsCache = persisted.cards;
        return persisted.cards;
      }
    }

    const cards = await fetchCloudMinedCards();
    cloudCardsCache = cards;
    if (cards !== null) {
      void idbSetMeta<CloudCardsCacheMeta>(CLOUD_CARDS_CACHE_META_KEY, {
        accountKey,
        syncedAt: Date.now(),
        cards,
      }).catch(() => {});
    }
    return cards;
  })().finally(() => {
    cloudCardsLoadPromise = null;
  });

  return cloudCardsLoadPromise;
}

async function broadcastVocabUpdated() {
  const msg: ExtensionMessage = { type: 'VOCAB_UPDATED' };
  chrome.runtime.sendMessage(msg).catch(() => {});
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.id || !tab.url || !/^https?:\/\//i.test(tab.url)) continue;
      chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
    }
  } catch {
    // Ignore tab query errors
  }
}

async function getCloudVocabCached(forceRefresh = false): Promise<Record<string, VocabEntry> | null> {
  const auth = await getStoredConvexAuth();
  const accountKey = getAuthAccountKey(auth);
  if (!accountKey) {
    cloudVocabCache = null;
    return null;
  }
  if (!forceRefresh && cloudVocabCache !== null) {
    return cloudVocabCache;
  }
  if (!forceRefresh && cloudVocabLoadPromise) {
    return cloudVocabLoadPromise;
  }

  cloudVocabLoadPromise = (async () => {
    const [localMap, meta] = await Promise.all([
      idbGetAllVocab(),
      idbGetMeta<CloudVocabSyncMeta>(CLOUD_VOCAB_SYNC_META_KEY).catch(() => null),
    ]);
    const now = Date.now();

    if (meta?.hasFullSync && meta.accountKey === accountKey) {
      if (!forceRefresh && now - meta.lastSyncedAt < CLOUD_VOCAB_SYNC_TTL_MS) {
        cloudVocabCache = localMap;
        return localMap;
      }

      try {
        const delta = await fetchCloudVocabDelta(meta.maxUpdatedAt);
        if (delta !== null) {
          let nextMaxUpdatedAt = meta.maxUpdatedAt;
          const mergedDelta: VocabEntry[] = [];
          for (const entry of delta) {
            const merged = mergeLocalAnkiTelemetry(entry, localMap[entry.word]);
            localMap[merged.word] = merged;
            mergedDelta.push(merged);
            if (merged.updatedAt > nextMaxUpdatedAt) {
              nextMaxUpdatedAt = merged.updatedAt;
            }
          }
          if (mergedDelta.length > 0) {
            await idbBulkPutVocab(mergedDelta).catch(() => {});
          }
          await idbSetMeta<CloudVocabSyncMeta>(CLOUD_VOCAB_SYNC_META_KEY, {
            accountKey,
            hasFullSync: true,
            lastSyncedAt: now,
            maxUpdatedAt: nextMaxUpdatedAt,
          }).catch(() => {});
          cloudVocabCache = localMap;
          return localMap;
        }
      } catch {
        // Offline or delta query unavailable — serve persistent local IndexedDB cache
        cloudVocabCache = localMap;
        return localMap;
      }
    }

    // Initial full sync for this account (runs once, then persisted to IndexedDB)
    const cloudMap = await fetchCloudVocabMap();
    if (cloudMap !== null) {
      const merged: Record<string, VocabEntry> = {};
      for (const [word, cloudEntry] of Object.entries(cloudMap)) {
        merged[word] = mergeLocalAnkiTelemetry(cloudEntry, localMap[word]);
      }
      await idbReplaceAllVocab(merged).catch(() => {});
      await idbSetMeta<CloudVocabSyncMeta>(CLOUD_VOCAB_SYNC_META_KEY, {
        accountKey,
        hasFullSync: true,
        lastSyncedAt: now,
        maxUpdatedAt: getMaxVocabUpdatedAt(merged),
      }).catch(() => {});
      cloudVocabCache = merged;
      return merged;
    }

    return null;
  })().finally(() => {
    cloudVocabLoadPromise = null;
  });

  return cloudVocabLoadPromise;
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

function mergeLocalAnkiTelemetry(entry: VocabEntry, localEntry?: VocabEntry): VocabEntry {
  if (!localEntry) return entry;
  return {
    ...entry,
    ankiInterval: entry.ankiInterval ?? localEntry.ankiInterval,
    ankiLapses: entry.ankiLapses ?? localEntry.ankiLapses,
    isLeech: entry.isLeech ?? localEntry.isLeech,
    ankiSyncedAt: entry.ankiSyncedAt ?? localEntry.ankiSyncedAt,
  };
}

async function getEffectiveVocabMap(
  forceRefresh = false
): Promise<{ vocabMap: Record<string, VocabEntry>; source: 'cloud' | 'local' }> {
  const localMap = await idbGetAllVocab();
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) {
    cloudVocabCache = null;
    return { vocabMap: localMap, source: 'local' };
  }

  try {
    const cloudMap = await getCloudVocabCached(forceRefresh);
    if (cloudMap !== null) {
      const merged: Record<string, VocabEntry> = {};
      for (const [word, cloudEntry] of Object.entries(cloudMap)) {
        merged[word] = mergeLocalAnkiTelemetry(cloudEntry, localMap[word]);
      }
      return { vocabMap: merged, source: 'cloud' };
    }
  } catch {
    // Cloud unavailable or offline — fall back cleanly to local IndexedDB cache
  }
  return { vocabMap: localMap, source: 'local' };
}

async function setVocabStatusInBackground(
  rawWord: string,
  status: WordStatus,
  meta?: { reading?: string; meaning?: string }
): Promise<VocabEntry> {
  const word = rawWord.trim();
  const now = Date.now();
  const existingCached = cloudVocabCache?.[word];
  const existingLocal = existingCached ?? (await idbGetAllVocab())[word];

  const entry: VocabEntry = mergeLocalAnkiTelemetry(
    {
      word,
      reading: meta?.reading ?? existingLocal?.reading ?? '',
      meaning: meta?.meaning ?? existingLocal?.meaning ?? '',
      status,
      encounters: (existingLocal?.encounters ?? 0) + 1,
      firstSeenAt: existingLocal?.firstSeenAt ?? now,
      updatedAt: now,
    },
    existingLocal
  );

  if (cloudVocabCache !== null) {
    cloudVocabCache[word] = entry;
  }

  const auth = await getStoredConvexAuth();
  const accountKey = getAuthAccountKey(auth);
  if (accountKey) {
    try {
      await upsertCloudVocabEntry(entry);
      const syncMeta = await idbGetMeta<CloudVocabSyncMeta>(CLOUD_VOCAB_SYNC_META_KEY).catch(
        () => null
      );
      if (syncMeta?.hasFullSync && syncMeta.accountKey === accountKey && entry.updatedAt > syncMeta.maxUpdatedAt) {
        await idbSetMeta<CloudVocabSyncMeta>(CLOUD_VOCAB_SYNC_META_KEY, {
          ...syncMeta,
          maxUpdatedAt: entry.updatedAt,
        }).catch(() => {});
      }
    } catch {
      // Offline / cloud unavailable — local IndexedDB still persists the update
    }
  }

  await idbPutVocabEntry(entry);
  void broadcastVocabUpdated();
  return entry;
}

const ANKI_SYNC_ALARM_NAME = 'kotostream-anki-sync';
let activeAnkiSyncPromise: Promise<AnkiSyncSummary> | null = null;
const recentlyFlushedOutboxMap = new Map<string, { noteId?: number; sentAt: number }>();

function recordRecentlyFlushedOutbox(outboxId: string, noteId: number | undefined, sentAt: number) {
  recentlyFlushedOutboxMap.set(outboxId, { noteId, sentAt });
  if (recentlyFlushedOutboxMap.size > 100) {
    const oldestKey = recentlyFlushedOutboxMap.keys().next().value;
    if (oldestKey) recentlyFlushedOutboxMap.delete(oldestKey);
  }
}

async function markFlushedOutboxItemsInCloud(flushedItems: FlushedOutboxItem[]): Promise<void> {
  if (flushedItems.length === 0) return;

  for (const item of flushedItems) {
    recordRecentlyFlushedOutbox(item.outboxId, item.noteId, item.sentAt);
  }

  try {
    const auth = await getStoredConvexAuth();
    if (auth?.sessionToken) {
      let cards = (await getCloudCardsCached(false)) ?? [];
      const matchedIds = new Set<string>();
      const pendingUpdates: Array<{ cloudCardId: string; item: FlushedOutboxItem }> = [];
      const unmatched: FlushedOutboxItem[] = [];

      for (const item of flushedItems) {
        const matchId = findMatchingCloudCardId(item, cards, matchedIds);
        if (matchId) {
          matchedIds.add(matchId);
          pendingUpdates.push({ cloudCardId: matchId, item });
        } else {
          unmatched.push(item);
        }
      }

      // If any flushed card wasn't in our local cache yet, refresh cloud cards once and retry matching
      if (unmatched.length > 0) {
        cards = (await getCloudCardsCached(true)) ?? cards;
        for (const item of unmatched) {
          const matchId = findMatchingCloudCardId(item, cards, matchedIds);
          if (matchId) {
            matchedIds.add(matchId);
            pendingUpdates.push({ cloudCardId: matchId, item });
          }
        }
      }

      const patchMap = new Map<string, { ankiNoteId?: number; ankiSentAt: number }>();
      for (const { cloudCardId, item } of pendingUpdates) {
        try {
          const updated = await markCloudCardSentToAnki(cloudCardId, item.noteId);
          patchMap.set(cloudCardId, {
            ankiNoteId: updated?.ankiNoteId ?? item.noteId,
            ankiSentAt: updated?.ankiSentAt ?? item.sentAt,
          });
        } catch {
          // Best-effort per card so one cloud error doesn't block updating the rest
        }
      }

      if (patchMap.size > 0 && cloudCardsCache) {
        cloudCardsCache = cloudCardsCache.map((c) => {
          const patch = patchMap.get(c.id);
          return patch
            ? { ...c, ankiNoteId: patch.ankiNoteId ?? c.ankiNoteId, ankiSentAt: patch.ankiSentAt }
            : c;
        });
        await persistCloudCardsCacheToIdb(cloudCardsCache);
      }
    }
  } catch {
    // Cloud update is best-effort; still broadcast so UI refreshes outbox counts & cards
  }

  broadcastCardsUpdated();
}

async function runTwoWayAnkiSync(options?: {
  onlyIfAutoEnabled?: boolean;
}): Promise<AnkiSyncSummary | null> {
  const settings = await getSettings();
  if (
    options?.onlyIfAutoEnabled &&
    (!settings.anki.enabled || !settings.anki.twoWaySyncEnabled)
  ) {
    return null;
  }

  if (activeAnkiSyncPromise) {
    return activeAnkiSyncPromise;
  }

  activeAnkiSyncPromise = (async () => {
    const { vocabMap } = await getEffectiveVocabMap(false);
    const flushedItems: FlushedOutboxItem[] = [];
    const { updates, summary } = await syncFromAnki(settings.anki, vocabMap, {
      onItemFlushed: (item) => {
        flushedItems.push(item);
      },
    });
    if (updates.length > 0) {
      await mergeVocabAnkiMetadata(updates);
      if (cloudVocabCache !== null) {
        const refreshedLocal = await idbGetAllVocab();
        for (const u of updates) {
          const updatedEntry = refreshedLocal[u.word];
          if (updatedEntry) {
            cloudVocabCache[u.word] = updatedEntry;
          }
        }
      }
      void broadcastVocabUpdated();
    }
    if (flushedItems.length > 0) {
      await markFlushedOutboxItemsInCloud(flushedItems);
    }
    return summary;
  })().finally(() => {
    activeAnkiSyncPromise = null;
  });

  return activeAnkiSyncPromise;
}

function ensureAnkiSyncAlarm() {
  if (!chrome.alarms?.get || !chrome.alarms?.create) return;
  try {
    void chrome.alarms
      .get(ANKI_SYNC_ALARM_NAME)
      .then((existing) => {
        if (!existing) {
          chrome.alarms.create(ANKI_SYNC_ALARM_NAME, {
            delayInMinutes: 15,
            periodInMinutes: 15,
          });
        }
      })
      .catch(() => {});
  } catch {
    // Ignore when alarms API is unavailable
  }
}

ensureAnkiSyncAlarm();
if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    ensureAnkiSyncAlarm();
  });
}
if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureAnkiSyncAlarm();
  });
}
if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== ANKI_SYNC_ALARM_NAME) return;
    void runTwoWayAnkiSync({ onlyIfAutoEnabled: true }).catch(() => {});
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.kotostream_convex_auth) {
    const prevSession = (
      changes.kotostream_convex_auth.oldValue as { sessionToken?: string } | undefined
    )?.sessionToken;
    const nextSession = (
      changes.kotostream_convex_auth.newValue as { sessionToken?: string } | undefined
    )?.sessionToken;
    // Only invalidate caches when the actual user session changes (sign-in/out/account switch),
    // NOT on routine short-lived JWT refreshes that keep the same sessionToken.
    if (prevSession !== nextSession) {
      cloudVocabCache = null;
      cloudCardsCache = null;
      episodeProfileMissCache.clear();
      void idbSetMeta(CLOUD_VOCAB_SYNC_META_KEY, null).catch(() => {});
      void idbSetMeta(CLOUD_CARDS_CACHE_META_KEY, null).catch(() => {});
      void broadcastVocabUpdated();
      broadcastCardsUpdated();
    }
  }
  if (!changes.kotostream_settings) return;
  void getSettings().then((s) => {
    syncActionBadge(s.enabled);
    void syncEnabledAcrossTabs(s.enabled);
    if (!s.enabled && activeCaptureTabId !== null) {
      void stopTabCapture();
    }
  });
});

const OFFSCREEN_DOCUMENT_PATH = 'src/offscreen/offscreen.html';

interface PrescanChunkJob {
  audioBase64: string;
  mimeType: string;
  chunkStartSec: number;
  chunkEndSec: number;
  chunkIndex: number;
}

interface PrescanSession {
  tabId: number;
  title: string;
  url: string;
  durationSec: number;
  currentTimeSec: number;
  playbackRate: number;
  videoEnded: boolean;
  finalized: boolean;
  cancelled: boolean;
  chunksSubmitted: number;
  chunksCompleted: number;
  queue: PrescanChunkJob[];
  activeWorkers: number;
  cues: SubtitleLine[];
  lastError?: string;
}

let activeCaptureTabId: number | null = null;
let captureState: CaptureState = { status: 'idle' };
let captureStateRestored = false;
let restoreCaptureStatePromise: Promise<void> | null = null;
let prescanSession: PrescanSession | null = null;
const notificationTabMap = new Map<string, number>();
let previousTranscript = '';
let inFlightChunks = 0;
let chunkSeq = 0;
let lastDeliveredSeq = 0;
const memoryDictCache = new Map<string, DictionaryEntry[]>();
const nonExistentExactWords = new Set<string>();
const pendingLookups = new Map<string, Promise<DictionaryEntry[]>>();
let lastKnownYomitanDictSig: string | null = null;

void listYomitanDicts()
  .then((dicts) => {
    lastKnownYomitanDictSig = dicts.map((d) => d.id).join('|');
  })
  .catch(() => {});

function clearBackgroundDictCache() {
  memoryDictCache.clear();
  nonExistentExactWords.clear();
  pendingLookups.clear();
  if (chrome.storage?.local?.remove) {
    chrome.storage.local.remove(['kotostream_dict_cache', 'kotostream_dict_matches_v2']).catch(() => {});
  }
}

function saveFlashbackNonBlocking(input: {
  id?: string;
  word: string;
  reading: string;
  sentence: string;
  translation?: string;
  sourceTitle: string;
  sourceUrl: string;
  screenshotUrl?: string;
  screenshotDataUrl?: string;
  audioUrl?: string;
  audioBase64?: string;
  audioMimeType?: string;
  createdAt?: number;
}): void {
  const word = input.word.trim();
  const sentence = input.sentence.trim();
  if (!word || !sentence) return;

  const createdAt = input.createdAt ?? Date.now();
  const memory: FlashbackMemory = {
    id: input.id || `fb_${createdAt}_${Math.random().toString(36).slice(2, 8)}`,
    word,
    reading: input.reading.trim(),
    sentence,
    ...(input.translation?.trim() ? { translation: input.translation.trim() } : {}),
    sourceTitle: input.sourceTitle.trim(),
    sourceUrl: input.sourceUrl.trim(),
    ...(input.screenshotUrl ? { screenshotUrl: input.screenshotUrl } : {}),
    ...(input.screenshotDataUrl ? { screenshotDataUrl: input.screenshotDataUrl } : {}),
    ...(input.audioUrl ? { audioUrl: input.audioUrl } : {}),
    ...(input.audioBase64 ? { audioBase64: input.audioBase64 } : {}),
    ...(input.audioMimeType ? { audioMimeType: input.audioMimeType } : {}),
    createdAt,
  };

  void idbSaveFlashback(memory).catch(() => {});
}

function mergeFlashbacks(
  localItems: FlashbackMemory[],
  cloudItems: FlashbackMemory[],
  limit = 3
): FlashbackMemory[] {
  const byKey = new Map<string, FlashbackMemory>();

  const ingest = (item: FlashbackMemory) => {
    const dedupeKey = `${item.sentence.trim()}\0${item.sourceTitle.trim()}`;
    const existing = byKey.get(dedupeKey);
    if (!existing) {
      byKey.set(dedupeKey, item);
      return;
    }
    const newer = item.createdAt >= existing.createdAt ? item : existing;
    const older = item.createdAt >= existing.createdAt ? existing : item;
    byKey.set(dedupeKey, {
      ...older,
      ...newer,
      translation: newer.translation || older.translation,
      screenshotDataUrl: newer.screenshotDataUrl || older.screenshotDataUrl,
      screenshotUrl: newer.screenshotUrl || older.screenshotUrl,
      audioBase64: newer.audioBase64 || older.audioBase64,
      audioUrl: newer.audioUrl || older.audioUrl,
      audioMimeType: newer.audioMimeType || older.audioMimeType,
    });
  };

  for (const item of localItems) ingest(item);
  for (const item of cloudItems) ingest(item);

  return Array.from(byKey.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit);
}

function mergeEpisodeProfiles(
  localProfiles: EpisodeProfile[],
  cloudProfiles: EpisodeProfile[]
): EpisodeProfile[] {
  const byMediaKey = new Map<string, EpisodeProfile>();
  for (const profile of localProfiles) {
    if (profile?.mediaKey) {
      byMediaKey.set(profile.mediaKey, profile);
    }
  }
  for (const profile of cloudProfiles) {
    if (!profile?.mediaKey) continue;
    const existing = byMediaKey.get(profile.mediaKey);
    if (!existing || profile.updatedAt > existing.updatedAt) {
      byMediaKey.set(profile.mediaKey, profile);
    }
  }
  return Array.from(byMediaKey.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

if (chrome.notifications?.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    const tabId = notificationTabMap.get(notificationId);
    notificationTabMap.delete(notificationId);
    chrome.notifications.clear(notificationId, () => {});
    if (tabId !== undefined) {
      chrome.tabs
        .get(tabId)
        .then((tab) => {
          if (tab.windowId !== undefined) {
            void chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
          void chrome.tabs.update(tabId, { active: true }).catch(() => {});
        })
        .catch(() => {});
    }
  });
}

function setPrescanBadge(progress: number, finalizing = false) {
  if (!chrome.action) return;
  chrome.action.setBadgeBackgroundColor({ color: '#4f46e5' }).catch(() => {});
  const text = finalizing ? '...' : `${Math.min(99, Math.max(0, Math.round(progress * 100)))}%`;
  chrome.action.setBadgeText({ text }).catch(() => {});
}

function buildPrescanCaptureState(session: PrescanSession): CaptureState {
  const progress =
    session.durationSec > 0
      ? Math.min(1, Math.max(0, session.currentTimeSec / session.durationSec))
      : 0;
  return {
    status: 'prescanning',
    tabId: session.tabId,
    phase: session.videoEnded ? 'finalizing' : 'scanning',
    playbackRate: session.playbackRate,
    currentTimeSec: session.currentTimeSec,
    durationSec: session.durationSec,
    progress,
    chunksCompleted: session.chunksCompleted,
    chunksTotal: Math.max(session.chunksSubmitted, Math.ceil(session.durationSec / 30)),
    linesGenerated: session.cues.length,
  };
}

function broadcastCaptureState(state: CaptureState) {
  captureState = state;
  const msg: ExtensionMessage = {
    type: 'CAPTURE_STATE_CHANGED',
    state,
    tabId: activeCaptureTabId ?? undefined,
  };
  chrome.runtime.sendMessage(msg).catch(() => {});
  if (activeCaptureTabId !== null) {
    chrome.tabs.sendMessage(activeCaptureTabId, msg).catch(() => {});
  }
}

async function ensureOffscreenDocument(): Promise<void> {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  if (existingContexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: [chrome.offscreen.Reason.USER_MEDIA],
    justification: 'Capture tab audio from Amazon Prime Video / streaming sites for real-time Japanese subtitle generation.',
  });
}

/**
 * MV3 service workers terminate after ~30s of inactivity while an active USER_MEDIA offscreen
 * document stays alive. Restore `activeCaptureTabId` and `captureState` from the offscreen
 * document on wakeup so VIDEO_TIME_SYNC / SET_CLIP_CAPTURE_MODE are never silently dropped.
 */
async function ensureCaptureStateRestored(): Promise<void> {
  if (activeCaptureTabId !== null || captureStateRestored) return;
  if (restoreCaptureStatePromise) return restoreCaptureStatePromise;
  restoreCaptureStatePromise = (async () => {
    try {
      const existingContexts = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      });
      if (existingContexts.length === 0) return;

      const state = (await chrome.runtime.sendMessage({
        type: 'OFFSCREEN_GET_STATE',
      } satisfies ExtensionMessage)) as
        | { isCapturing?: boolean; tabId?: number | null; mode?: 'live_stt' | 'buffer_only' | 'prescan' }
        | undefined;

      if (state?.isCapturing && typeof state.tabId === 'number' && activeCaptureTabId === null) {
        activeCaptureTabId = state.tabId;
        captureState =
          state.mode === 'live_stt'
            ? { status: 'listening', tabId: state.tabId }
            : { status: 'buffering', tabId: state.tabId };
      }
    } catch {
      // Offscreen document unavailable or not capturing
    } finally {
      captureStateRestored = true;
      restoreCaptureStatePromise = null;
    }
  })();
  return restoreCaptureStatePromise;
}

async function startTabCapture(
  tabId: number,
  mode: 'live_stt' | 'buffer_only' | 'prescan' = 'live_stt',
  playbackRate = 4,
  silent = false
): Promise<CaptureState> {
  const settings = await getSettings();
  if (!settings.enabled) {
    return { status: 'idle' };
  }

  // Horizon 3: Instant 0ms KotoMesh cache hit before kicking off a slow 4x AI pre-scan ($0 STT cost)
  if (mode === 'prescan' && settings.subtitles.shareKotoMesh !== false) {
    try {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const tabUrl = tab?.url?.trim() || '';
      if (tabUrl && /^https?:\/\//i.test(tabUrl)) {
        const { mediaKey } = extractMediaKeyFromUrl(tabUrl);
        if (mediaKey && mediaKey !== 'other:') {
          const transcript = await lookupKotoMeshTranscript(
            mediaKey,
            settings.targetLanguage ?? 'ja'
          );
          if (transcript && transcript.cues.length >= 10) {
            await chrome.scripting
              .executeScript({
                target: { tabId },
                files: ['content.js'],
              })
              .catch(() => {});

            const now = Date.now();
            const resolvedTitle = transcript.title?.trim() || tab?.title?.trim() || 'KotoMesh Track';
            const track: SavedSubtitleTrack = {
              id: `kotomesh_${mediaKey}`,
              source: 'kotomesh',
              title: resolvedTitle,
              fileName: `KotoMesh · ${resolvedTitle}`,
              urlKey: normalizeVideoUrlKey(tabUrl),
              offsetSec: Number.isFinite(transcript.avgOffsetSec) ? transcript.avgOffsetSec : 0,
              cues: transcript.cues,
              createdAt: transcript.updatedAt || now,
              updatedAt: transcript.updatedAt || now,
            };

            await chrome.tabs
              .sendMessage(tabId, {
                type: 'APPLY_SUBTITLE_TRACK',
                track,
              } satisfies ExtensionMessage)
              .catch(() => {});

            return startTabCapture(tabId, 'buffer_only', playbackRate, silent);
          }
        }
      }
    } catch {
      // Fall through cleanly to normal 4x AI prescan if KotoMesh lookup fails
    }
  }

  const convexAuth = await getStoredConvexAuth();
  const hasSttAuth = Boolean(convexAuth?.sessionToken || settings.stt.apiKey.trim());
  if ((mode === 'live_stt' || mode === 'prescan') && !hasSttAuth) {
    const errState: CaptureState = {
      status: 'error',
      message: 'Sign in to your KotoStream Account in Settings to use AI transcription.',
    };
    broadcastCaptureState(errState);
    return errState;
  }

  // Restore any in-progress capture from a still-live offscreen document before deciding
  await ensureCaptureStateRestored();

  // If already capturing on this tab in the requested mode (or higher), keep it running
  if (
    activeCaptureTabId === tabId &&
    mode === 'buffer_only' &&
    (captureState.status === 'buffering' ||
      captureState.status === 'prescanning' ||
      captureState.status === 'listening' ||
      captureState.status === 'transcribing')
  ) {
    return captureState;
  }

  // Silent auto-arm should never steal an active capture/prescan from another tab
  if (
    silent &&
    activeCaptureTabId !== null &&
    activeCaptureTabId !== tabId &&
    captureState.status !== 'idle' &&
    captureState.status !== 'error'
  ) {
    return captureState;
  }

  // Stop any existing capture first
  if (activeCaptureTabId !== null) {
    await stopTabCapture();
  }

  captureStateRestored = true;
  activeCaptureTabId = tabId;
  previousTranscript = '';
  chunkSeq = 0;
  lastDeliveredSeq = 0;
  if (!silent) {
    broadcastCaptureState({ status: 'starting' });
  }

  try {
    // Ensure the content script overlay is injected into the target tab (works on any Amazon TLD or video site)
    await chrome.scripting
      .executeScript({
        target: { tabId },
        files: ['content.js'],
      })
      .catch(() => {});

    await ensureOffscreenDocument();

    const streamId = await new Promise<string>((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
        if (chrome.runtime.lastError || !id) {
          const rawMsg = chrome.runtime.lastError?.message || 'Failed to get tab capture streamId';
          if (rawMsg.toLowerCase().includes('invoked') || rawMsg.toLowerCase().includes('activetab')) {
            reject(
              new Error(
                'Click the KotoStream extension icon in Chrome’s top toolbar to start audio capture on this tab.'
              )
            );
          } else {
            reject(new Error(rawMsg));
          }
        } else {
          resolve(id);
        }
      });
    });

    const response = await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START_AUDIO',
      streamId,
      tabId,
      settings: settings.stt,
      mode,
      playbackRate,
    } satisfies ExtensionMessage);

    if (response?.error) {
      throw new Error(response.error);
    }

    if (mode === 'prescan') {
      const startRes = (await chrome.tabs.sendMessage(tabId, {
        type: 'PRESCAN_START_VIDEO',
        targetRate: playbackRate,
      } satisfies ExtensionMessage)) as
        | { ok: true; durationSec: number; actualRate: number; title?: string; url?: string }
        | { ok: false; error?: string }
        | undefined;

      if (!startRes || !startRes.ok) {
        throw new Error(startRes?.error || 'Could not start high-speed episode scan on this tab.');
      }

      prescanSession = {
        tabId,
        title: startRes.title || 'Episode',
        url: startRes.url || '',
        durationSec: startRes.durationSec,
        currentTimeSec: 0,
        playbackRate: startRes.actualRate || playbackRate,
        videoEnded: false,
        finalized: false,
        cancelled: false,
        chunksSubmitted: 0,
        chunksCompleted: 0,
        queue: [],
        activeWorkers: 0,
        cues: [],
      };

      void chrome.runtime
        .sendMessage({
          type: 'OFFSCREEN_PRESCAN_SYNC',
          currentTimeSec: 0,
          playbackRate: prescanSession.playbackRate,
          playing: true,
        } satisfies ExtensionMessage)
        .catch(() => {});

      const nextState = buildPrescanCaptureState(prescanSession);
      setPrescanBadge(0, false);
      broadcastCaptureState(nextState);
      return nextState;
    }

    const nextState: CaptureState =
      mode === 'buffer_only'
        ? { status: 'buffering', tabId }
        : { status: 'listening', tabId, lastActivityAt: Date.now() };
    broadcastCaptureState(nextState);
    return nextState;
  } catch (err) {
    if (activeCaptureTabId === tabId) {
      await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP_AUDIO' } satisfies ExtensionMessage).catch(() => {});
    }
    prescanSession = null;
    activeCaptureTabId = null;
    void getSettings().then((s) => syncActionBadge(s.enabled));
    const message = err instanceof Error ? err.message : String(err);
    if (silent) {
      captureState = { status: 'idle' };
      return { status: 'idle' };
    }
    const errState: CaptureState = { status: 'error', message };
    broadcastCaptureState(errState);
    return errState;
  }
}

async function stopTabCapture(): Promise<CaptureState> {
  const prevTabId = activeCaptureTabId;
  activeCaptureTabId = null;
  previousTranscript = '';
  inFlightChunks = 0;

  if (prescanSession) {
    const cancelledSession = prescanSession;
    cancelledSession.cancelled = true;
    prescanSession = null;
    if (!cancelledSession.finalized) {
      await chrome.tabs
        .sendMessage(cancelledSession.tabId, {
          type: 'PRESCAN_STOP_VIDEO',
          rewindToStart: false,
        } satisfies ExtensionMessage)
        .catch(() => {});
    }
  }

  try {
    await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP_AUDIO' } satisfies ExtensionMessage);
  } catch {
    // Offscreen doc might not exist
  }

  void getSettings().then((s) => syncActionBadge(s.enabled));

  const idleState: CaptureState = { status: 'idle' };
  captureState = idleState;
  const msg: ExtensionMessage = { type: 'CAPTURE_STATE_CHANGED', state: idleState, tabId: prevTabId ?? undefined };
  chrome.runtime.sendMessage(msg).catch(() => {});
  if (prevTabId !== null) {
    chrome.tabs.sendMessage(prevTabId, msg).catch(() => {});
  }
  return idleState;
}

function handlePrescanVideoStatus(
  tabId: number,
  status: {
    currentTimeSec: number;
    durationSec: number;
    playbackRate: number;
    playing: boolean;
    ended: boolean;
  }
) {
  const session = prescanSession;
  if (!session || session.tabId !== tabId || session.cancelled || session.finalized) return;

  session.currentTimeSec = status.currentTimeSec;
  if (status.durationSec > 0) session.durationSec = status.durationSec;
  if (status.playbackRate > 0) session.playbackRate = status.playbackRate;

  void chrome.runtime
    .sendMessage({
      type: 'OFFSCREEN_PRESCAN_SYNC',
      currentTimeSec: status.currentTimeSec,
      playbackRate: session.playbackRate,
      playing: status.playing,
      flushNow: status.ended,
    } satisfies ExtensionMessage)
    .catch(() => {});

  if (status.ended && !session.videoEnded) {
    session.videoEnded = true;
    // Restore video to 1x speed, pitch=true, paused at 0:00 immediately while last chunk(s) finish
    void chrome.tabs
      .sendMessage(tabId, {
        type: 'PRESCAN_STOP_VIDEO',
        rewindToStart: true,
      } satisfies ExtensionMessage)
      .catch(() => {});

    // Give offscreen a brief moment to emit its flushed final chunk before finalizing
    setTimeout(() => {
      void maybeFinalizePrescanSession();
    }, 450);
  }

  const state = buildPrescanCaptureState(session);
  if (state.status === 'prescanning') {
    setPrescanBadge(state.progress, state.phase === 'finalizing');
  }
  broadcastCaptureState(state);
}

function enqueuePrescanChunk(tabId: number, job: PrescanChunkJob) {
  const session = prescanSession;
  if (!session || session.tabId !== tabId || session.cancelled || session.finalized) return;
  session.chunksSubmitted++;
  session.queue.push(job);
  broadcastCaptureState(buildPrescanCaptureState(session));
  pumpPrescanQueue();
}

function pumpPrescanQueue() {
  const session = prescanSession;
  if (!session || session.cancelled || session.finalized) return;

  while (session.activeWorkers < 3 && session.queue.length > 0) {
    const job = session.queue.shift()!;
    session.activeWorkers++;
    void (async () => {
      try {
        const settings = await getSettings();
        const chunkCues = await transcribeBatchChunkWithTimestamps(
          job.audioBase64,
          job.mimeType,
          job.chunkStartSec,
          settings.stt,
          {
            showTitle: session.title,
            durationSec: Math.max(1, Math.round(job.chunkEndSec - job.chunkStartSec)),
          }
        );
        if (!session.cancelled && !session.finalized && chunkCues.length > 0) {
          session.cues.push(...chunkCues);
        }
      } catch (err) {
        session.lastError = err instanceof Error ? err.message : String(err);
      } finally {
        session.activeWorkers = Math.max(0, session.activeWorkers - 1);
        session.chunksCompleted++;
        if (!session.cancelled && !session.finalized) {
          broadcastCaptureState(buildPrescanCaptureState(session));
          pumpPrescanQueue();
          void maybeFinalizePrescanSession();
        }
      }
    })();
  }
}

async function maybeFinalizePrescanSession() {
  const session = prescanSession;
  if (
    !session ||
    !session.videoEnded ||
    session.finalized ||
    session.cancelled ||
    session.queue.length > 0 ||
    session.activeWorkers > 0
  ) {
    return;
  }

  session.finalized = true;
  prescanSession = null;

  // Sort cues chronologically & remove exact duplicate timestamps/lines
  const sorted = [...session.cues].sort((a, b) => (a.videoTimeSec ?? 0) - (b.videoTimeSec ?? 0));
  const deduped: SubtitleLine[] = [];
  for (const cue of sorted) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      prev.text === cue.text &&
      Math.abs((prev.videoTimeSec ?? 0) - (cue.videoTimeSec ?? 0)) < 1.0
    ) {
      continue;
    }
    deduped.push(cue);
  }

  // Restore speaker passthrough + 15s sentence audio buffer so user can press Play immediately
  await chrome.runtime
    .sendMessage({
      type: 'OFFSCREEN_SET_MODE',
      mode: 'buffer_only',
    } satisfies ExtensionMessage)
    .catch(() => {});

  const settings = await getSettings();
  syncActionBadge(settings.enabled);

  if (deduped.length > 0) {
    const savedTrack = await saveSubtitleTrack({
      title: session.title,
      fileName: `${session.title} [AI].srt`,
      urlKey: session.url || undefined,
      offsetSec: 0,
      source: 'generated',
      cues: deduped,
    });

    await chrome.tabs
      .sendMessage(session.tabId, {
        type: 'APPLY_SUBTITLE_TRACK',
        track: savedTrack,
      } satisfies ExtensionMessage)
      .catch(() => {});

    // Horizon 3: Auto-publish completed AI pre-scan transcripts to KotoMesh (non-blocking)
    if (deduped.length >= 3 && settings.subtitles.shareKotoMesh !== false) {
      void (async () => {
        try {
          const tab = await chrome.tabs.get(session.tabId).catch(() => null);
          const rawUrl = (tab?.url || session.url || '').trim();
          if (!rawUrl) return;
          const { mediaKey } = extractMediaKeyFromUrl(rawUrl);
          if (!isEligibleForKotoMesh(mediaKey, 'generated')) return;
          const lastCue = deduped[deduped.length - 1];
          const durationSec =
            session.durationSec > 0
              ? session.durationSec
              : Math.max(0, lastCue?.endTimeSec ?? lastCue?.videoTimeSec ?? 0);
          await publishKotoMeshTranscript({
            mediaKey,
            language: settings.targetLanguage ?? 'ja',
            title: tab?.title?.trim() || session.title?.trim() || 'AI Pre-Scan',
            model: settings.stt.model?.trim() || 'whisper',
            durationSec,
            cues: deduped,
          });
        } catch {
          // Non-blocking: never fail prescan finalization on KotoMesh publish errors
        }
      })();
    }

    // Send Chrome desktop notification so the user knows subtitles are ready even from another tab!
    if (chrome.notifications?.create) {
      const notifId = `kotostream_ready_${Date.now()}`;
      notificationTabMap.set(notifId, session.tabId);
      chrome.notifications.create(notifId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'KotoStream — Subtitles Ready!',
        message: `${session.title}: ${deduped.length} Japanese lines pre-created. Click to jump back and watch!`,
        priority: 2,
      });
    }

    broadcastCaptureState({ status: 'buffering', tabId: session.tabId });
  } else {
    const errMsg =
      session.lastError ||
      'No Japanese speech was detected during the episode pre-scan. Check your KotoStream Account and try again.';
    if (chrome.notifications?.create) {
      chrome.notifications.create(`kotostream_err_${Date.now()}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'KotoStream — Pre-Scan Finished',
        message: errMsg,
      });
    }
    broadcastCaptureState({ status: 'error', message: errMsg });
  }
}

async function handleAudioChunk(
  tabId: number,
  audioBase64: string,
  mimeType: string,
  rms: number,
  silenceGapMs: number
): Promise<void> {
  if (activeCaptureTabId !== tabId) return;

  // Allow up to 3 parallel requests so rapid speech is never dropped
  if (inFlightChunks >= 3) return;

  const mySeq = ++chunkSeq;
  const settings = await getSettings();
  inFlightChunks++;
  broadcastCaptureState({ status: 'transcribing', tabId });

  try {
    const result = await transcribeAudioChunk(audioBase64, mimeType, settings.stt, {
      previousTranscript,
      rms,
    });

    if (activeCaptureTabId !== tabId) return;

    // Drop stale out-of-order responses if a newer chunk already arrived
    if (result.text && mySeq > lastDeliveredSeq) {
      lastDeliveredSeq = mySeq;
      previousTranscript = result.text;
      const subtitle: SubtitleLine = {
        id: `stt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        text: result.text,
        timestampMs: Date.now(),
        source: 'live-stt',
        latencyMs: result.latencyMs,
        silenceGapMs,
        segments: result.segments,
      };
      const subMsg: ExtensionMessage = {
        type: 'SUBTITLE_RECEIVED',
        subtitle,
        tabId,
      };
      chrome.runtime.sendMessage(subMsg).catch(() => {});
      chrome.tabs.sendMessage(tabId, subMsg).catch(() => {});
    }

    broadcastCaptureState({
      status: 'listening',
      tabId,
      lastActivityAt: Date.now(),
      lastLatencyMs: result.latencyMs,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    broadcastCaptureState({ status: 'error', message });
  } finally {
    inFlightChunks = Math.max(0, inFlightChunks - 1);
  }
}

function filterExactMatches(entries: DictionaryEntry[], key: string): DictionaryEntry[] {
  return entries.filter(
    (e) => e.word === key || e.reading === key || Boolean(e.altForms?.includes(key))
  );
}

async function handleWordLookup(
  word: string,
  surface?: string,
  exactOnly = false,
  context?: LookupContext
): Promise<{ entry: DictionaryEntry | null; matches: DictionaryEntry[] }> {
  const key = word.trim();
  if (!key) return { entry: null, matches: [] };

  if (exactOnly && nonExistentExactWords.has(key)) {
    return { entry: null, matches: [] };
  }

  const rankResult = (rawMatches: DictionaryEntry[]) => {
    const filtered = exactOnly ? filterExactMatches(rawMatches, key) : rawMatches;
    const ranked = rankDictionaryMatches(filtered, { word: key, surface, context });
    return { entry: ranked[0] ?? null, matches: ranked };
  };

  // 0. Instant in-memory cache of raw matches (0ms), re-ranked dynamically for this sentence context
  const memHit =
    memoryDictCache.get(key) ?? (!exactOnly && surface ? memoryDictCache.get(surface) : undefined);
  if (memHit && memHit.length > 0) {
    const filtered = exactOnly ? filterExactMatches(memHit, key) : memHit;
    if (filtered.length > 0) {
      return rankResult(filtered);
    }
  }

  // Deduplicate concurrent requests for the same word (e.g. prefetch + hover)
  const cacheKey = exactOnly ? `exact:${key}` : key;
  let task = pendingLookups.get(cacheKey);

  if (!task) {
    task = (async (): Promise<DictionaryEntry[]> => {
      const hasYomitan = await hasInstalledYomitanDicts().catch(() => false);

      // 1. When no local Yomitan dicts are installed, check persistent v2 multi-match cache first
      if (!hasYomitan) {
        const cache = await getDictMatchesCache();
        if (Array.isArray(cache[key]) && cache[key].length > 0) {
          const filtered = exactOnly ? filterExactMatches(cache[key], key) : cache[key];
          if (filtered.length > 0) {
            memoryDictCache.set(key, cache[key]);
            return filtered;
          }
        }
        if (!exactOnly && surface && Array.isArray(cache[surface]) && cache[surface].length > 0) {
          memoryDictCache.set(key, cache[surface]);
          return cache[surface];
        }
      }

      // 2. Unified lookup: local Yomitan IndexedDB dicts -> bundled core dict -> Jisho.org fallback
      try {
        const matches = await lookupWordMatches(key, surface, { exactOnly, context });
        if (matches.length > 0) {
          memoryDictCache.set(key, matches);
          if (matches.some((m) => m.source === 'jisho')) {
            await cacheDictMatches(key, matches);
          }
          return matches;
        }
        if (exactOnly) {
          nonExistentExactWords.add(key);
          return [];
        }
      } catch {
        if (exactOnly) return [];
      }

      return [];
    })();

    pendingLookups.set(cacheKey, task);
    void task.finally(() => {
      pendingLookups.delete(cacheKey);
    });
  }

  const rawMatches = await task;
  return rankResult(rawMatches);
}

// Stop capture if the captured tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === activeCaptureTabId) {
    void stopTabCapture();
  }
});

// Global Alt+A shortcut: arm the 48 kHz tab audio buffer on the active video tab
if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command !== 'arm-audio-buffer') return;
    void (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id) return;
        const tabId = tab.id;
        const state = await startTabCapture(tabId, 'buffer_only');
        chrome.tabs
          .sendMessage(tabId, {
            type: 'CAPTURE_STATE_CHANGED',
            state,
            tabId,
          } satisfies ExtensionMessage)
          .catch(() => {});
        chrome.tabs
          .sendMessage(tabId, {
            type: 'ARM_AUDIO_SHORTCUT',
          } satisfies ExtensionMessage)
          .catch(() => {});
      } catch {
        // Ignore command errors on non-capturable tabs
      }
    })();
  });
}

chrome.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse) => {
  const handle = async () => {
    switch (message.type) {
      case 'START_CAPTURE': {
        const targetTabId = message.tabId ?? sender.tab?.id;
        if (!targetTabId) {
          return { status: 'error', message: 'No active tab found to capture.' } satisfies CaptureState;
        }
        return startTabCapture(targetTabId, 'prescan', 4);
      }

      case 'START_AUDIO_BUFFER': {
        const targetTabId = message.tabId ?? sender.tab?.id;
        if (!targetTabId) {
          return { status: 'error', message: 'No active tab found to capture.' } satisfies CaptureState;
        }
        return startTabCapture(targetTabId, 'buffer_only', 4, Boolean(message.silent));
      }

      case 'STOP_CAPTURE': {
        await ensureCaptureStateRestored();
        return stopTabCapture();
      }

      case 'GET_CAPTURE_STATE': {
        await ensureCaptureStateRestored();
        const senderTabId = sender.tab?.id;
        if (
          senderTabId !== undefined &&
          activeCaptureTabId !== null &&
          senderTabId !== activeCaptureTabId
        ) {
          return { state: { status: 'idle' } satisfies CaptureState, activeTabId: activeCaptureTabId };
        }
        return { state: captureState, activeTabId: activeCaptureTabId };
      }

      case 'OFFSCREEN_CAPTURE_ENDED': {
        if (activeCaptureTabId === message.tabId) {
          const prevTabId = activeCaptureTabId;
          activeCaptureTabId = null;
          captureState = { status: 'idle' };
          const msg: ExtensionMessage = {
            type: 'CAPTURE_STATE_CHANGED',
            state: captureState,
            tabId: prevTabId,
          };
          chrome.runtime.sendMessage(msg).catch(() => {});
          chrome.tabs.sendMessage(prevTabId, msg).catch(() => {});
        }
        return { ok: true };
      }

      case 'PRESCAN_VIDEO_STATUS': {
        const tabId = sender.tab?.id;
        if (tabId !== undefined) {
          handlePrescanVideoStatus(tabId, {
            currentTimeSec: message.currentTimeSec,
            durationSec: message.durationSec,
            playbackRate: message.playbackRate,
            playing: message.playing,
            ended: message.ended,
          });
        }
        return { ok: true };
      }

      case 'OFFSCREEN_PRESCAN_CHUNK': {
        enqueuePrescanChunk(message.tabId, {
          audioBase64: message.audioBase64,
          mimeType: message.mimeType,
          chunkStartSec: message.chunkStartSec,
          chunkEndSec: message.chunkEndSec,
          chunkIndex: message.chunkIndex,
        });
        return { ok: true };
      }

      case 'OFFSCREEN_AUDIO_CHUNK': {
        void handleAudioChunk(
          message.tabId,
          message.audioBase64,
          message.mimeType,
          message.rms,
          message.silenceGapMs
        );
        return { ok: true };
      }

      case 'LOOKUP_WORD': {
        return handleWordLookup(message.word, message.surface, message.exactOnly, message.context);
      }

      case 'TOKENIZE_TEXT': {
        try {
          const morphemes = await analyzeWithMeCab(message.text);
          return { morphemes };
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'MeCab tokenization failed' };
        }
      }

      case 'TRANSLATE_SENTENCE': {
        try {
          const settings = await getSettings();
          const result = await translateJapaneseSentence(message.sentence, settings, {
            targetWord: message.targetWord,
            contextBefore: message.contextBefore,
            contextAfter: message.contextAfter,
            showTitle: message.showTitle,
          });
          return result;
        } catch (err) {
          return {
            translation: '',
            providerUsed: 'error',
            error: err instanceof Error ? err.message : 'Translation failed',
          };
        }
      }

      case 'CAPTURE_SCREENSHOT': {
        try {
          const windowId = sender.tab?.windowId ?? chrome.windows.WINDOW_ID_CURRENT;
          const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
            format: 'png',
          });
          return { dataUrl };
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'Screenshot failed' };
        }
      }

      case 'VIDEO_TIME_SYNC': {
        await ensureCaptureStateRestored();
        const tabId = sender.tab?.id;
        if (tabId !== undefined && activeCaptureTabId === tabId) {
          try {
            await chrome.runtime.sendMessage({
              type: 'OFFSCREEN_VIDEO_SYNC',
              tabId,
              currentTimeSec: message.currentTimeSec,
              playing: message.playing,
              playbackRate: message.playbackRate,
              sentAtMs: message.sentAtMs,
              seeked: message.seeked,
            } satisfies ExtensionMessage);
          } catch {
            // ignore
          }
        }
        return { ok: true };
      }

      case 'SET_CLIP_CAPTURE_MODE': {
        await ensureCaptureStateRestored();
        const tabId = sender.tab?.id;
        if (tabId !== undefined && activeCaptureTabId === tabId) {
          try {
            const res = (await chrome.runtime.sendMessage({
              type: 'OFFSCREEN_SET_CLIP_CAPTURE_MODE',
              tabId,
              active: message.active,
              playbackRate: message.playbackRate,
              unpitched: message.unpitched,
              startNewSegment: message.startNewSegment,
            } satisfies ExtensionMessage)) as { ok?: boolean } | undefined;
            if (res?.ok) {
              return { ok: true, muted: Boolean(message.active) };
            }
          } catch {
            // Offscreen failed to acknowledge mute state
          }
        }
        return { ok: false, muted: false };
      }

      case 'REQUEST_RECENT_AUDIO': {
        await ensureCaptureStateRestored();
        const senderTabId = sender.tab?.id;
        if (
          senderTabId !== undefined &&
          activeCaptureTabId !== null &&
          senderTabId !== activeCaptureTabId
        ) {
          return { audioBase64: undefined };
        }
        try {
          const res = await chrome.runtime.sendMessage({
            type: 'OFFSCREEN_GET_RECENT_AUDIO',
            durationMs: message.durationMs,
            startTimeSec: message.startTimeSec,
            endTimeSec: message.endTimeSec,
          } satisfies ExtensionMessage);
          return res ?? { audioBase64: undefined };
        } catch {
          return { audioBase64: undefined };
        }
      }

      case 'ANKI_REQUEST': {
        try {
          const result = await invokeAnkiConnect(message.action, message.params, message.url);
          return { result };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'JIMAKU_SEARCH': {
        try {
          const settings = await getSettings();
          const entries = await searchJimakuEntries(message.query, settings.subtitles.jimakuApiKey);
          return { entries };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'JIMAKU_LIST_FILES': {
        try {
          const settings = await getSettings();
          const files = await listJimakuFiles(
            message.entryId,
            settings.subtitles.jimakuApiKey,
            message.episode
          );
          return { files };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'JIMAKU_DOWNLOAD': {
        try {
          const text = await downloadJimakuSubtitle(message.url);
          return { text };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'NETFLIX_FETCH_SUBTITLE': {
        try {
          if (!isAllowedNetflixSubtitleUrl(message.url)) {
            return { error: 'Blocked non-Netflix subtitle URL' };
          }
          const res = await fetch(message.url);
          if (!res.ok) {
            return { error: `Failed to fetch Netflix subtitles (HTTP ${res.status})` };
          }
          const text = await res.text();
          return { text };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'BATCH_TRANSCRIBE_CHUNK': {
        try {
          const settings = await getSettings();
          const cues = await transcribeBatchChunkWithTimestamps(
            message.audioBase64,
            message.mimeType,
            message.chunkOffsetSec,
            settings.stt
          );
          return { cues };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'OPEN_DASHBOARD': {
        const hash = message.tab ? `#${message.tab}` : '';
        const url = chrome.runtime.getURL(`src/dashboard/index.html${hash}`);
        await chrome.tabs.create({ url });
        return { ok: true };
      }

      case 'VOCAB_GET_MAP': {
        try {
          const { vocabMap, source } = await getEffectiveVocabMap(Boolean(message.forceRefresh));
          return { ok: true, vocabMap, source };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'VOCAB_GET_STATS': {
        try {
          const auth = await getStoredConvexAuth();
          if (!auth?.sessionToken) {
            const localMap = await idbGetAllVocab();
            return { ok: true, stats: computeVocabStats(localMap), source: 'local' as const };
          }
          if (cloudVocabCache !== null) {
            return { ok: true, stats: computeVocabStats(cloudVocabCache), source: 'cloud' as const };
          }
          try {
            const stats = await fetchCloudVocabStats();
            return { ok: true, stats, source: 'cloud' as const };
          } catch {
            const localMap = await idbGetAllVocab();
            return { ok: true, stats: computeVocabStats(localMap), source: 'local' as const };
          }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'VOCAB_SET_STATUS': {
        try {
          const entry = await setVocabStatusInBackground(
            message.word,
            message.status,
            message.meta
          );
          return { ok: true, entry };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'VOCAB_BULK_IMPORT': {
        try {
          const localMap = await idbGetAllVocab();
          const auth = await getStoredConvexAuth();
          const currentCloudMap = auth?.sessionToken
            ? await getCloudVocabCached(false).catch(() => null)
            : null;
          const baseMap = currentCloudMap ?? localMap;

          const now = Date.now();
          let added = 0;
          let updated = 0;
          const pendingByWord = new Map<string, VocabEntry>();

          for (const raw of message.entries) {
            const word = raw.word.trim();
            if (!word || raw.status === 'unknown') continue;
            const existing = pendingByWord.get(word) ?? baseMap[word];
            const existingLocal = localMap[word];
            const incomingReading = typeof raw.reading === 'string' ? raw.reading.trim() : '';
            const readingChanged = !existing?.reading && incomingReading.length > 0;
            const statusChanged = !existing || existing.status !== raw.status;
            if (!existing) {
              added++;
            } else if (statusChanged || readingChanged) {
              updated++;
            }
            if (!statusChanged && !readingChanged) continue;

            const nextEntry: VocabEntry = mergeLocalAnkiTelemetry(
              {
                word,
                reading: existing?.reading || incomingReading,
                meaning: existing?.meaning ?? '',
                status: raw.status as WordStatus,
                encounters: existing?.encounters ?? 1,
                firstSeenAt: existing?.firstSeenAt ?? now,
                updatedAt: now,
              },
              existingLocal
            );
            pendingByWord.set(word, nextEntry);
          }

          const toSync = Array.from(pendingByWord.values());
          let source: 'cloud' | 'local' = currentCloudMap !== null ? 'cloud' : 'local';

          if (toSync.length > 0) {
            if (currentCloudMap !== null) {
              try {
                await bulkSyncCloudVocab(toSync);
                for (const entry of toSync) {
                  currentCloudMap[entry.word] = entry;
                }
              } catch {
                source = 'local';
              }
            }
            await idbBulkPutVocab(toSync);
            void broadcastVocabUpdated();
          }

          return { ok: true, added, updated, persisted: true, source };
        } catch (err) {
          return {
            ok: false,
            added: 0,
            updated: 0,
            persisted: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'VOCAB_INVALIDATE_CACHE': {
        cloudVocabCache = null;
        void idbGetMeta<CloudVocabSyncMeta>(CLOUD_VOCAB_SYNC_META_KEY)
          .then((meta) => {
            if (meta?.hasFullSync) {
              return idbSetMeta<CloudVocabSyncMeta>(CLOUD_VOCAB_SYNC_META_KEY, {
                ...meta,
                lastSyncedAt: 0,
              });
            }
          })
          .catch(() => {});
        void broadcastVocabUpdated();
        return { ok: true };
      }

      case 'CARDS_GET_LIST': {
        try {
          const cards = await getCloudCardsCached(Boolean(message.forceRefresh));
          return { ok: true, cards: cards ?? [] };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'CARDS_GET_COUNT': {
        try {
          if (cloudCardsCache !== null) {
            return { ok: true, count: cloudCardsCache.length };
          }
          const count = await fetchCloudMinedCardCount();
          return { ok: true, count };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'CARDS_CREATE': {
        try {
          const created = await createCloudMinedCard(message.card);
          saveFlashbackNonBlocking({
            id: created.id,
            word: created.word,
            reading: created.reading,
            sentence: created.sentence,
            translation: created.translation ?? message.card.translation,
            sourceTitle: created.sourceTitle,
            sourceUrl: created.sourceUrl,
            screenshotUrl: created.screenshotUrl,
            screenshotDataUrl: message.card.screenshotDataUrl,
            audioUrl: created.audioUrl,
            audioBase64: message.card.audioBase64,
            audioMimeType: message.card.audioMimeType ?? created.audioMimeType,
            createdAt: created.createdAt,
          });
          if (cloudCardsCache) {
            cloudCardsCache = [created, ...cloudCardsCache];
            void persistCloudCardsCacheToIdb(cloudCardsCache);
          }
          broadcastCardsUpdated();
          return { ok: true, card: created };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'CARDS_MARK_ANKI_SENT': {
        try {
          const updated = await markCloudCardSentToAnki(message.cardId, message.ankiNoteId);
          if (updated && cloudCardsCache) {
            cloudCardsCache = cloudCardsCache.map((c) =>
              c.id === message.cardId
                ? { ...c, ankiNoteId: updated.ankiNoteId, ankiSentAt: updated.ankiSentAt }
                : c
            );
            void persistCloudCardsCacheToIdb(cloudCardsCache);
          }
          broadcastCardsUpdated();
          return { ok: true, updated };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'CARDS_DELETE': {
        try {
          const deleted = await deleteCloudMinedCard(message.cardId);
          if (deleted && cloudCardsCache) {
            cloudCardsCache = cloudCardsCache.filter((c) => c.id !== message.cardId);
            void persistCloudCardsCacheToIdb(cloudCardsCache);
          }
          broadcastCardsUpdated();
          return { ok: true, deleted };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'ANALYZE_SUBTEXT': {
        try {
          const settings = await getSettings();
          const analysis = await analyzeSubtext(message.sentence, settings, {
            targetWord: message.targetWord,
            contextBefore: message.contextBefore,
            contextAfter: message.contextAfter,
            showTitle: message.showTitle,
            screenshotDataUrl: message.screenshotDataUrl,
          });
          return { ok: true, analysis };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Subtext analysis failed',
          };
        }
      }

      case 'REQUEST_ACOUSTIC_SYNC': {
        try {
          await ensureCaptureStateRestored();
          const senderTabId = sender.tab?.id;
          const existingContexts = await chrome.runtime.getContexts({
            contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
          });
          if (
            existingContexts.length === 0 ||
            activeCaptureTabId === null ||
            (senderTabId !== undefined && senderTabId !== activeCaptureTabId)
          ) {
            return {
              ok: false,
              error:
                'Audio buffer is not active. Press Alt+A to arm audio and play ~10 seconds of dialogue.',
            };
          }

          const res = (await chrome.runtime.sendMessage({
            type: 'OFFSCREEN_GET_RMS_HISTORY',
            windowSec: 45,
          } satisfies ExtensionMessage)) as { ok?: boolean; samples?: RmsFrameSample[] } | undefined;

          const samples = Array.isArray(res?.samples) ? res.samples : [];
          if (samples.length === 0) {
            return {
              ok: false,
              error:
                'Audio buffer is not active. Press Alt+A to arm audio and play ~10 seconds of dialogue.',
            };
          }

          const result = estimateSubtitleOffset(samples, message.cues);
          if (!result) {
            return {
              ok: false,
              error:
                'Not enough dialogue audio yet to lock onto subtitle timing. Play ~10 seconds of speech and try again.',
            };
          }

          return { ok: true, result };
        } catch (err) {
          return {
            ok: false,
            error:
              err instanceof Error
                ? err.message
                : 'Audio buffer is not active. Press Alt+A to arm audio and play ~10 seconds of dialogue.',
          };
        }
      }

      case 'ANKI_GHOST_MINE': {
        try {
          const settings = await getSettings();
          const result = await ghostMineCardToAnki(message.card, {
            ...settings.anki,
            autoUpgradeDuplicates:
              message.autoUpgradeDuplicate ?? settings.anki.autoUpgradeDuplicates,
          });

          saveFlashbackNonBlocking({
            id: message.card.id,
            word: message.card.word,
            reading: message.card.reading,
            sentence: message.card.sentence,
            translation: message.card.translation,
            sourceTitle: message.card.sourceTitle,
            sourceUrl: message.card.sourceUrl,
            screenshotUrl: message.card.screenshotUrl,
            screenshotDataUrl: message.card.screenshotDataUrl,
            audioUrl: message.card.audioUrl,
            audioBase64: message.card.audioBase64,
            audioMimeType: message.card.audioMimeType,
            createdAt: message.card.createdAt || Date.now(),
          });

          const wordKey = message.card.word.trim();
          if (wordKey) {
            try {
              const { vocabMap } = await getEffectiveVocabMap(false);
              const existing = vocabMap[wordKey];
              if (!existing || existing.status === 'unknown') {
                await setVocabStatusInBackground(wordKey, 'learning', {
                  reading: message.card.reading,
                  meaning: message.card.meaning,
                });
              }
            } catch {
              // Never fail ghost-mining on vocab status updates
            }
          }

          // Best-effort cloud card mirror when signed in (never blocks or fails ghost-mining)
          void (async () => {
            try {
              const auth = await getStoredConvexAuth();
              if (!auth?.sessionToken) return;
              const created = await createCloudMinedCard({
                word: message.card.word,
                surfaceWord: message.card.surfaceWord,
                reading: message.card.reading,
                meaning: message.card.meaning,
                sentence: message.card.sentence,
                translation: message.card.translation,
                notes: message.card.notes,
                cardType: message.card.cardType,
                sourceTitle: message.card.sourceTitle,
                sourceUrl: message.card.sourceUrl,
                screenshotDataUrl: message.card.screenshotDataUrl,
                screenshotFormat: message.card.screenshotFormat,
                audioBase64: message.card.audioBase64,
                audioMimeType: message.card.audioMimeType,
                ankiNoteId: result.noteId ?? message.card.ankiNoteId,
                ankiSentAt: result.sent ? Date.now() : message.card.ankiSentAt,
              });

              let finalCard = created;
              if (result.queued && message.card.id) {
                const alreadyFlushed = recentlyFlushedOutboxMap.get(message.card.id);
                if (alreadyFlushed) {
                  try {
                    const updated = await markCloudCardSentToAnki(created.id, alreadyFlushed.noteId);
                    finalCard = {
                      ...created,
                      ankiNoteId: updated?.ankiNoteId ?? alreadyFlushed.noteId,
                      ankiSentAt: updated?.ankiSentAt ?? alreadyFlushed.sentAt,
                    };
                  } catch {
                    // Best-effort
                  }
                } else {
                  try {
                    const outboxItems = await idbListAnkiOutbox();
                    const queuedItem = outboxItems.find((item) => item.id === message.card.id);
                    if (queuedItem && !queuedItem.cloudCardId) {
                      await idbUpdateAnkiOutboxItem({ ...queuedItem, cloudCardId: created.id });
                    }
                  } catch {
                    // Best-effort linking; fallback matcher handles unlinked items too
                  }
                }
              }

              if (cloudCardsCache) {
                cloudCardsCache = [finalCard, ...cloudCardsCache];
                void persistCloudCardsCacheToIdb(cloudCardsCache);
              }
              broadcastCardsUpdated();
            } catch {
              // Ignore cloud errors during ghost-mining
            }
          })();

          return { ok: true, ...result };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'ANKI_SYNC_NOW': {
        try {
          const summary = await runTwoWayAnkiSync();
          return { ok: true, summary };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'ANKI_FLUSH_OUTBOX': {
        try {
          const settings = await getSettings();
          const flushedItems: FlushedOutboxItem[] = [];
          const result = await flushAnkiOutbox(settings.anki, {
            onItemFlushed: (item) => {
              flushedItems.push(item);
            },
          });
          if (flushedItems.length > 0) {
            await markFlushedOutboxItemsInCloud(flushedItems);
          }
          return { ok: true, ...result };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'ANKI_GET_OUTBOX_COUNT': {
        try {
          const [count, lastSync] = await Promise.all([
            getAnkiOutboxCount(),
            getLastAnkiSyncSummary(),
          ]);
          return { ok: true, count, lastSync };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'GET_FLASHBACKS': {
        try {
          const auth = await getStoredConvexAuth();
          const [localFlashbacks, cloudFlashbacks] = await Promise.all([
            idbGetFlashbacksByWord(message.word, message.excludeSourceUrl, 3).catch(
              () => [] as FlashbackMemory[]
            ),
            auth?.sessionToken
              ? cloudGetFlashbacksByWord(message.word, message.excludeSourceUrl, 3).catch(
                  () => [] as FlashbackMemory[]
                )
              : Promise.resolve([] as FlashbackMemory[]),
          ]);
          const flashbacks = mergeFlashbacks(localFlashbacks, cloudFlashbacks, 3);
          return { ok: true, flashbacks };
        } catch (err) {
          return {
            ok: false,
            flashbacks: [] as FlashbackMemory[],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'GENERATE_MONOLINGUAL_GLOSS': {
        try {
          const settings = await getSettings();
          const gloss = await generateMonolingualGloss(
            {
              word: message.word,
              reading: message.reading,
              sentence: message.sentence,
              knownSample: message.knownSample,
              knownCount: message.knownCount,
            },
            settings
          );
          return { ok: true, gloss };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Monolingual gloss generation failed',
          };
        }
      }

      case 'YOMITAN_LIST_DICTS': {
        try {
          const dicts = await listYomitanDicts();
          const nextSig = dicts.map((d) => d.id).join('|');
          if (lastKnownYomitanDictSig !== null && nextSig !== lastKnownYomitanDictSig) {
            clearBackgroundDictCache();
          }
          lastKnownYomitanDictSig = nextSig;
          return { ok: true, dicts };
        } catch (err) {
          return {
            ok: false,
            dicts: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'YOMITAN_DELETE_DICT': {
        try {
          await deleteYomitanDict(message.dictId);
          clearBackgroundDictCache();
          const remaining = await listYomitanDicts().catch(() => null);
          lastKnownYomitanDictSig = remaining ? remaining.map((d) => d.id).join('|') : null;
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'UPSERT_EPISODE_PROFILE': {
        try {
          await idbUpsertEpisodeProfile(message.profile);
          void (async () => {
            try {
              const auth = await getStoredConvexAuth();
              if (!auth?.sessionToken) return;
              await cloudUpsertEpisodeProfile(message.profile);
            } catch {
              // Best-effort cloud sync — local IDB already persisted the profile
            }
          })();
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'QUERY_EPISODE_PROFILES': {
        try {
          const localProfiles = await idbQueryEpisodeProfiles(
            message.mediaKeys,
            message.titleNorms
          ).catch(() => [] as EpisodeProfile[]);

          const now = Date.now();
          const localKeySet = new Set(localProfiles.map((p) => p.mediaKey));
          const localNormSet = new Set(localProfiles.map((p) => p.titleNorm.trim().toLowerCase()));

          const isRecentMiss = (cacheKey: string): boolean => {
            const ts = episodeProfileMissCache.get(cacheKey);
            if (ts === undefined) return false;
            if (now - ts < EPISODE_PROFILE_MISS_TTL_MS) return true;
            episodeProfileMissCache.delete(cacheKey);
            return false;
          };

          const missingMediaKeys = (message.mediaKeys ?? [])
            .map((k) => k.trim())
            .filter((k) => k.length > 0 && !localKeySet.has(k) && !isRecentMiss(`k:${k}`));
          const missingTitleNorms = (message.titleNorms ?? [])
            .map((t) => t.trim().toLowerCase())
            .filter((t) => t.length > 0 && !localNormSet.has(t) && !isRecentMiss(`n:${t}`));

          let cloudProfiles: EpisodeProfile[] = [];
          if (missingMediaKeys.length > 0 || missingTitleNorms.length > 0) {
            const auth = await getStoredConvexAuth();
            if (auth?.sessionToken) {
              cloudProfiles = await cloudQueryEpisodeProfiles(
                missingMediaKeys.length > 0 ? missingMediaKeys : undefined,
                missingTitleNorms.length > 0 ? missingTitleNorms : undefined
              ).catch(() => [] as EpisodeProfile[]);

              // Persist cloud hits into IndexedDB so they are never re-fetched from Convex
              for (const profile of cloudProfiles) {
                void idbUpsertEpisodeProfile(profile).catch(() => {});
              }

              const foundKeySet = new Set(cloudProfiles.map((p) => p.mediaKey));
              const foundNormSet = new Set(
                cloudProfiles.map((p) => p.titleNorm.trim().toLowerCase())
              );
              for (const k of missingMediaKeys) {
                if (!foundKeySet.has(k)) episodeProfileMissCache.set(`k:${k}`, now);
              }
              for (const n of missingTitleNorms) {
                if (!foundNormSet.has(n)) episodeProfileMissCache.set(`n:${n}`, now);
              }
            }
          }

          const profiles = mergeEpisodeProfiles(localProfiles, cloudProfiles);
          return { ok: true, profiles };
        } catch (err) {
          return {
            ok: false,
            profiles: [] as EpisodeProfile[],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'PODCAST_GET_FEED': {
        try {
          const auth = await getStoredConvexAuth();
          if (!auth?.sessionToken) {
            return { ok: true, signedIn: false, feed: null };
          }
          const feed = await cloudEnsurePodcastFeed();
          if (!feed) {
            return { ok: true, signedIn: false, feed: null };
          }
          return { ok: true, signedIn: true, feed };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'PODCAST_ROTATE_TOKEN': {
        try {
          const feed = await cloudRotatePodcastToken();
          if (!feed) {
            return {
              ok: false,
              error: 'Sign in to KotoStream Cloud to rotate your podcast feed token.',
            };
          }
          return { ok: true, feed };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'PODCAST_DELETE_EPISODE': {
        try {
          const deleted = await cloudDeletePodcastEpisode(message.episodeId);
          return { ok: true, deleted };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'PODCAST_PUBLISH_CONDENSED': {
        try {
          await ensureCaptureStateRestored();
          const existingContexts = await chrome.runtime.getContexts({
            contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
          });
          if (existingContexts.length === 0) {
            return {
              ok: false,
              error:
                'No dialogue audio captured yet. Press Alt+A to arm audio and watch some dialogue first.',
            };
          }

          const exportRes = (await chrome.runtime.sendMessage({
            type: 'OFFSCREEN_EXPORT_CONDENSED_AUDIO',
            cues: message.cues,
            title: message.title,
          } satisfies ExtensionMessage)) as
            | {
                ok?: boolean;
                audio?: {
                  base64: string;
                  mimeType: string;
                  bytes: number;
                  codec: 'opus' | 'wav';
                  durationSec: number;
                  lineCount: number;
                };
                error?: string;
              }
            | undefined;

          if (!exportRes?.ok || !exportRes.audio?.base64) {
            return {
              ok: false,
              error:
                'No dialogue audio captured yet. Press Alt+A to arm audio and watch some dialogue first.',
            };
          }

          const audio = exportRes.audio;
          const auth = await getStoredConvexAuth();
          if (auth?.sessionToken) {
            const episode = await cloudPublishPodcastEpisode({
              kind: 'condensed',
              title: message.title,
              showTitle: message.showTitle,
              durationSec: audio.durationSec,
              lineCount: audio.lineCount,
              audioBase64: audio.base64,
              mimeType: audio.mimeType,
            });
            if (episode) {
              return { ok: true, episode, audio };
            }
          }

          return { ok: true, localOnly: true, audio };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'PODCAST_PUBLISH_ANKI_BOOSTER': {
        try {
          const hoursBack =
            typeof message.hoursBack === 'number' &&
            Number.isFinite(message.hoursBack) &&
            message.hoursBack > 0
              ? message.hoursBack
              : 72;
          const sinceMs = Date.now() - hoursBack * 3600_000;

          const [recentFlashbacks, vocabMap] = await Promise.all([
            idbListRecentFlashbacks(sinceMs, 40),
            idbGetAllVocab(),
          ]);

          const leechWords = Object.values(vocabMap)
            .filter((entry) => entry.isLeech === true && entry.word.trim().length > 0)
            .map((entry) => entry.word.trim());
          const leechWordSet = new Set(leechWords);

          const leechFlashbackGroups = await Promise.all(
            leechWords.slice(0, 30).map((word) =>
              idbGetFlashbacksByWord(word, undefined, 2).catch(() => [] as FlashbackMemory[])
            )
          );

          const seenClipKeys = new Set<string>();
          const clips: AnkiBoosterClip[] = [];

          const addClipFromFlashback = (fb: FlashbackMemory, forceLeech = false) => {
            const audioBase64 = fb.audioBase64?.trim();
            if (!audioBase64) return;
            const idKey = fb.id ? `id:${fb.id}` : '';
            const contentKey = `content:${fb.word.trim()}\0${fb.sentence.trim()}`;
            if ((idKey && seenClipKeys.has(idKey)) || seenClipKeys.has(contentKey)) return;
            if (idKey) seenClipKeys.add(idKey);
            seenClipKeys.add(contentKey);
            clips.push({
              word: fb.word,
              audioBase64,
              audioMimeType: fb.audioMimeType,
              isLeech: forceLeech || leechWordSet.has(fb.word.trim()),
            });
          };

          for (const group of leechFlashbackGroups) {
            for (const fb of group) {
              addClipFromFlashback(fb, true);
            }
          }
          for (const fb of recentFlashbacks) {
            addClipFromFlashback(fb, false);
          }

          if (clips.length === 0) {
            return {
              ok: false,
              error: 'No recent mined audio clips found yet. Ghost-mine a few lines with M first!',
            };
          }

          const audio = await buildAnkiBoosterMix(clips);
          if (!audio || !audio.base64) {
            return {
              ok: false,
              error: 'No recent mined audio clips found yet. Ghost-mine a few lines with M first!',
            };
          }

          const dateLabel = new Date().toISOString().slice(0, 10);
          const title = message.title?.trim() || `Anki Booster (${dateLabel})`;

          const auth = await getStoredConvexAuth();
          if (auth?.sessionToken) {
            const episode = await cloudPublishPodcastEpisode({
              kind: 'anki_booster',
              title,
              showTitle: 'KotoFM Anki Booster',
              durationSec: audio.durationSec,
              lineCount: audio.lineCount,
              audioBase64: audio.base64,
              mimeType: audio.mimeType,
            });
            if (episode) {
              return { ok: true, episode, audio };
            }
          }

          return { ok: true, localOnly: true, audio };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'KOTOMESH_LOOKUP': {
        try {
          const settings = await getSettings();
          const transcript = await lookupKotoMeshTranscript(
            message.mediaKey,
            message.language ?? settings.targetLanguage ?? 'ja'
          );
          return { ok: true, transcript };
        } catch (err) {
          return {
            ok: false,
            transcript: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'KOTOMESH_PUBLISH': {
        try {
          const settings = await getSettings();
          if (settings.subtitles.shareKotoMesh === false) {
            return { ok: true, published: false, cachedLocally: false };
          }
          const result = await publishKotoMeshTranscript({
            mediaKey: message.mediaKey,
            language: message.language ?? settings.targetLanguage ?? 'ja',
            title: message.title,
            model: message.model,
            durationSec: message.durationSec,
            cues: message.cues,
          });
          return { ok: true, ...result };
        } catch (err) {
          return {
            ok: false,
            published: false,
            cachedLocally: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'KOTOMESH_REPORT_OFFSET': {
        try {
          const settings = await getSettings();
          if (settings.subtitles.shareKotoMesh === false) {
            return { ok: true, reported: false };
          }
          const reported = await reportKotoMeshOffset(
            message.mediaKey,
            message.offsetSec,
            message.language ?? settings.targetLanguage ?? 'ja'
          );
          return { ok: true, reported };
        } catch (err) {
          return {
            ok: false,
            reported: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'ANALYZE_SCENE_OCR': {
        try {
          const settings = await getSettings();
          const result = await analyzeSceneOcr(
            {
              screenshotDataUrl: message.screenshotDataUrl,
              language: message.language ?? settings.targetLanguage ?? 'ja',
              showTitle: message.showTitle,
            },
            settings
          );
          return { ok: true, result };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Scene OCR analysis failed',
          };
        }
      }

      case 'YOUTUBE_FETCH_CAPTION': {
        try {
          if (!isAllowedYouTubeCaptionUrl(message.url)) {
            return { ok: false, error: 'Unsupported YouTube caption URL' };
          }
          const json3Url = buildYouTubeJson3Url(message.url);
          let res = await fetch(json3Url);
          let text = res.ok ? await res.text() : '';
          let cues = text ? parseYouTubeTimedText(text) : [];

          if ((!res.ok || cues.length === 0) && json3Url !== message.url) {
            const fallbackRes = await fetch(message.url);
            if (fallbackRes.ok) {
              const fallbackText = await fallbackRes.text();
              cues = parseYouTubeTimedText(fallbackText);
              res = fallbackRes;
            } else if (!res.ok) {
              return {
                ok: false,
                error: `Failed to fetch YouTube captions (HTTP ${fallbackRes.status})`,
              };
            }
          } else if (!res.ok) {
            return {
              ok: false,
              error: `Failed to fetch YouTube captions (HTTP ${res.status})`,
            };
          }

          return { ok: true, cues };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      default:
        return { ok: false };
    }
  };

  void handle().then(sendResponse);
  return true; // keep message channel open for async response
});
