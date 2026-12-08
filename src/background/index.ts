import type { CaptureState, DictionaryEntry, ExtensionMessage, MinedCard, SubtitleLine, VocabEntry, WordStatus } from '../types';
import { getSettings, getDictCache, cacheDictEntry, saveSubtitleTrack } from '../core/storage';
import { getStoredConvexAuth } from '../core/convex-auth';
import { bulkSyncCloudVocab, fetchCloudVocabMap, upsertCloudVocabEntry } from '../core/cloud-vocab';
import {
  bulkImportCloudMinedCards,
  createCloudMinedCard,
  deleteCloudMinedCard,
  fetchCloudMinedCards,
  markCloudCardSentToAnki,
} from '../core/cloud-cards';
import { lookupLocal, lookupOnJisho } from '../core/dictionary';
import { invokeAnkiConnect } from '../core/anki';
import { transcribeAudioChunk, transcribeBatchChunkWithTimestamps } from './stt';
import { translateJapaneseSentence } from './translate';
import { downloadJimakuSubtitle, listJimakuFiles, searchJimakuEntries } from './jimaku';
import { analyzeWithMeCab, getMeCabTokenizer } from './mecab';

// Pre-warm MeCab IPADIC dictionary in background so tokenization is instant (<1ms)
void getMeCabTokenizer().catch(() => {});

// Purge any legacy local vocabulary copy — vocabulary lives in Convex Cloud (cached in memory only)
if (chrome.storage?.local?.remove) {
  void chrome.storage.local.remove('kotostream_vocab').catch(() => {});
}

let legacyCardsMigrationPromise: Promise<void> | null = null;

/**
 * One-time automatic migration: uploads any existing local `kotostream_cards` to Convex Cloud,
 * then deletes `kotostream_cards` and all `kotostream_card_media_*` keys from chrome.storage.local.
 */
async function migrateLegacyLocalCardsIfNeeded(): Promise<void> {
  if (!chrome.storage?.local?.get || !chrome.storage?.local?.remove) return;
  if (legacyCardsMigrationPromise) return legacyCardsMigrationPromise;

  legacyCardsMigrationPromise = (async () => {
    const all = await chrome.storage.local.get(null);
    const localCards = Array.isArray(all.kotostream_cards) ? (all.kotostream_cards as MinedCard[]) : [];
    const mediaKeys = Object.keys(all).filter((k) => k.startsWith('kotostream_card_media_'));
    const hasCardsKey = Object.prototype.hasOwnProperty.call(all, 'kotostream_cards');

    if (!hasCardsKey && mediaKeys.length === 0) return;

    if (localCards.length > 0) {
      const auth = await getStoredConvexAuth();
      if (!auth?.sessionToken) {
        // Wait until the user is signed in before migrating and deleting local cards
        return;
      }
      await bulkImportCloudMinedCards(localCards);
    }

    const keysToRemove = [...(hasCardsKey ? ['kotostream_cards'] : []), ...mediaKeys];
    if (keysToRemove.length > 0) {
      await chrome.storage.local.remove(keysToRemove);
    }
    cloudCardsCache = null;
    broadcastCardsUpdated();
  })()
    .catch((err) => {
      console.warn('[KotoStream] Legacy mined cards migration deferred:', err);
    })
    .finally(() => {
      legacyCardsMigrationPromise = null;
    });

  return legacyCardsMigrationPromise;
}

void migrateLegacyLocalCardsIfNeeded();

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

let cloudVocabCache: Record<string, VocabEntry> | null = null;
let cloudVocabLoadPromise: Promise<Record<string, VocabEntry> | null> | null = null;
let cloudCardsCache: MinedCard[] | null = null;
let cloudCardsLoadPromise: Promise<MinedCard[] | null> | null = null;

function broadcastCardsUpdated() {
  const msg: ExtensionMessage = { type: 'CARDS_UPDATED' };
  chrome.runtime.sendMessage(msg).catch(() => {});
}

async function getCloudCardsCached(forceRefresh = false): Promise<MinedCard[] | null> {
  const auth = await getStoredConvexAuth();
  if (!auth?.sessionToken) {
    cloudCardsCache = null;
    return null;
  }
  await migrateLegacyLocalCardsIfNeeded();
  if (!forceRefresh && cloudCardsCache !== null) {
    return cloudCardsCache;
  }
  if (!forceRefresh && cloudCardsLoadPromise) {
    return cloudCardsLoadPromise;
  }

  cloudCardsLoadPromise = fetchCloudMinedCards()
    .then((cards) => {
      cloudCardsCache = cards;
      return cards;
    })
    .finally(() => {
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
  if (!auth?.sessionToken) {
    cloudVocabCache = null;
    return null;
  }
  if (!forceRefresh && cloudVocabCache !== null) {
    return cloudVocabCache;
  }
  if (!forceRefresh && cloudVocabLoadPromise) {
    return cloudVocabLoadPromise;
  }

  cloudVocabLoadPromise = fetchCloudVocabMap()
    .then((map) => {
      cloudVocabCache = map;
      return map;
    })
    .finally(() => {
      cloudVocabLoadPromise = null;
    });

  return cloudVocabLoadPromise;
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.kotostream_convex_auth) {
    cloudVocabCache = null;
    cloudCardsCache = null;
    void migrateLegacyLocalCardsIfNeeded();
    void broadcastVocabUpdated();
    broadcastCardsUpdated();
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
const memoryDictCache = new Map<string, DictionaryEntry>();
const nonExistentExactWords = new Set<string>();
const pendingLookups = new Map<string, Promise<DictionaryEntry | null>>();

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
  playbackRate = 4
): Promise<CaptureState> {
  const settings = await getSettings();
  if (!settings.enabled) {
    return { status: 'idle' };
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

  // Stop any existing capture first
  if (activeCaptureTabId !== null) {
    await stopTabCapture();
  }

  captureStateRestored = true;
  activeCaptureTabId = tabId;
  previousTranscript = '';
  chunkSeq = 0;
  lastDeliveredSeq = 0;
  broadcastCaptureState({ status: 'starting' });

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

async function handleWordLookup(
  word: string,
  surface?: string,
  exactOnly = false
): Promise<DictionaryEntry | null> {
  const key = word.trim();
  if (!key) return null;

  if (exactOnly && nonExistentExactWords.has(key)) return null;

  // 0. Instant in-memory cache (0ms)
  const memHit =
    memoryDictCache.get(key) ?? (!exactOnly && surface ? memoryDictCache.get(surface) : undefined);
  if (
    memHit &&
    (!exactOnly ||
      memHit.word === key ||
      memHit.reading === key ||
      Boolean(memHit.altForms?.includes(key)))
  ) {
    return memHit;
  }

  // 1. Instant local dictionary check (return immediately if exact hit!)
  const local = lookupLocal(key) ?? (!exactOnly && surface ? lookupLocal(surface) : null);
  if (local && (local.word === key || (!exactOnly && local.word === surface))) {
    memoryDictCache.set(key, local);
    return local;
  }

  // Deduplicate concurrent requests for the same word (e.g. prefetch + hover)
  const cacheKey = exactOnly ? `exact:${key}` : key;
  const existingPromise = pendingLookups.get(cacheKey);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<DictionaryEntry | null> => {
    // 2. Persistent Jisho cache check
    const cache = await getDictCache();
    if (cache[key]) {
      const hit = cache[key];
      if (!exactOnly || hit.word === key || hit.reading === key) {
        memoryDictCache.set(key, hit);
        return hit;
      }
    }
    if (!exactOnly && surface && cache[surface]) {
      memoryDictCache.set(key, cache[surface]);
      return cache[surface];
    }

    // 3. Query Jisho.org API (richer definitions & full JMdict coverage)
    try {
      const jisho = await lookupOnJisho(key, exactOnly);
      if (jisho) {
        memoryDictCache.set(key, jisho);
        await cacheDictEntry(key, jisho);
        return jisho;
      }
      if (exactOnly) {
        nonExistentExactWords.add(key);
        return null;
      }
    } catch {
      if (exactOnly) return null;
    }

    if (local) memoryDictCache.set(key, local);
    return local;
  })();

  pendingLookups.set(cacheKey, task);
  try {
    return await task;
  } finally {
    pendingLookups.delete(cacheKey);
  }
}

// Stop capture if the captured tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === activeCaptureTabId) {
    void stopTabCapture();
  }
});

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
        return startTabCapture(targetTabId, 'buffer_only');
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
        const entry = await handleWordLookup(message.word, message.surface, message.exactOnly);
        return { entry };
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
            await chrome.runtime.sendMessage({
              type: 'OFFSCREEN_SET_CLIP_CAPTURE_MODE',
              tabId,
              active: message.active,
              playbackRate: message.playbackRate,
              unpitched: message.unpitched,
              startNewSegment: message.startNewSegment,
            } satisfies ExtensionMessage);
          } catch {
            // ignore
          }
        }
        return { ok: true };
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
          const vocabMap = await getCloudVocabCached(Boolean(message.forceRefresh));
          return { ok: true, vocabMap: vocabMap ?? {}, source: 'cloud' as const };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'VOCAB_GET_STATS': {
        try {
          const vocabMap = await getCloudVocabCached(false);
          let known = 0;
          let learning = 0;
          let ignored = 0;
          if (vocabMap) {
            for (const entry of Object.values(vocabMap)) {
              if (entry.status === 'known') known++;
              else if (entry.status === 'learning') learning++;
              else if (entry.status === 'ignored') ignored++;
            }
          }
          return { ok: true, stats: { known, learning, ignored, total: known + learning + ignored } };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'VOCAB_SET_STATUS': {
        try {
          const currentMap = await getCloudVocabCached(false);
          if (currentMap === null) {
            return { ok: false, notSignedIn: true };
          }
          const word = message.word.trim();
          const now = Date.now();
          const existing = currentMap[word];
          const entry: VocabEntry = {
            word,
            reading: message.meta?.reading ?? existing?.reading ?? '',
            meaning: message.meta?.meaning ?? existing?.meaning ?? '',
            status: message.status,
            encounters: (existing?.encounters ?? 0) + 1,
            firstSeenAt: existing?.firstSeenAt ?? now,
            updatedAt: now,
          };
          await upsertCloudVocabEntry(entry);
          currentMap[word] = entry;
          void broadcastVocabUpdated();
          return { ok: true, entry };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'VOCAB_BULK_IMPORT': {
        try {
          const currentMap = await getCloudVocabCached(false);
          if (currentMap === null) {
            return { ok: false, notSignedIn: true };
          }
          const now = Date.now();
          let added = 0;
          let updated = 0;
          const toSync: VocabEntry[] = [];

          for (const raw of message.entries) {
            const word = raw.word.trim();
            if (!word || raw.status === 'unknown') continue;
            const existing = currentMap[word];
            const readingChanged =
              !existing?.reading && typeof raw.reading === 'string' && raw.reading.trim().length > 0;
            const statusChanged = !existing || existing.status !== raw.status;
            if (!existing) {
              added++;
            } else if (statusChanged || readingChanged) {
              updated++;
            }
            if (!statusChanged && !readingChanged) continue;

            const nextEntry: VocabEntry = {
              word,
              reading: existing?.reading || (raw.reading ?? '').trim(),
              meaning: existing?.meaning ?? '',
              status: raw.status as WordStatus,
              encounters: existing?.encounters ?? 1,
              firstSeenAt: existing?.firstSeenAt ?? now,
              updatedAt: now,
            };
            toSync.push(nextEntry);
          }

          if (toSync.length > 0) {
            await bulkSyncCloudVocab(toSync);
            for (const entry of toSync) {
              currentMap[entry.word] = entry;
            }
            void broadcastVocabUpdated();
          }

          return { ok: true, added, updated, persisted: true };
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
          const cards = await getCloudCardsCached(false);
          return { ok: true, count: cards?.length ?? 0 };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'CARDS_CREATE': {
        try {
          const created = await createCloudMinedCard(message.card);
          if (cloudCardsCache) {
            cloudCardsCache = [created, ...cloudCardsCache];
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
          }
          broadcastCardsUpdated();
          return { ok: true, deleted };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      default:
        return { ok: false };
    }
  };

  void handle().then(sendResponse);
  return true; // keep message channel open for async response
});
