import React, { useEffect, useState } from 'react';
import type {
  AppSettings,
  CaptureState,
  ExtensionMessage,
  JimakuEntry,
  JimakuFile,
  PodcastEpisodeSummary,
} from '../types';
import { base64ToUint8 } from '../core/audio-dsp';
import { getMinedCardCount, getSettings, getVocabStats, saveSettings, saveSubtitleTrack } from '../core/storage';
import { parseMediaTitle } from '../core/title-parser';
import { parseSubtitleFile } from '../core/subtitle-parser';
import {
  BookIcon,
  BrandMark,
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  SlidersIcon,
  SparklesIcon,
  SubtitlesIcon,
  VolumeIcon,
  VolumeMuteIcon,
} from '../components/Icons';

function isRestrictedTabUrl(url?: string): boolean {
  if (!url) return true;
  return /^(chrome|chrome-extension|edge|brave|about|view-source|devtools):/i.test(url) ||
    /^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(url);
}

function isKnownStreamingUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    return (
      host.includes('primevideo.com') ||
      (host.includes('amazon.') && u.pathname.includes('video')) ||
      (host.includes('youtube.com') && u.pathname.startsWith('/watch')) ||
      host.includes('netflix.com') ||
      host.includes('crunchyroll.com')
    );
  } catch {
    return false;
  }
}

function detectSiteLabel(url?: string): string {
  if (!url) return 'Browser Tab';
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host.includes('primevideo.com') || (host.includes('amazon.') && u.pathname.includes('video'))) {
      return 'Prime Video';
    }
    if (host.includes('youtube.com')) return 'YouTube';
    if (host.includes('netflix.com')) return 'Netflix';
    if (host.includes('crunchyroll.com')) return 'Crunchyroll';
    return host.replace(/^www\./, '');
  } catch {
    return 'Browser Tab';
  }
}

function formatSecClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

const HOTKEY_KBD_STYLE: React.CSSProperties = {
  fontFamily: 'inherit',
  fontSize: '10px',
  fontWeight: 700,
  padding: '1px 5px',
  borderRadius: '5px',
  background: 'var(--ks-surface-elevated)',
  border: '1px solid var(--ks-border-strong)',
  color: 'var(--ks-text)',
};

function parseOutboxCountResponse(res: unknown): number | null {
  if (typeof res === 'number' && Number.isFinite(res)) return Math.max(0, res);
  if (res && typeof res === 'object') {
    const obj = res as Record<string, unknown>;
    if (typeof obj.count === 'number' && Number.isFinite(obj.count)) return Math.max(0, obj.count);
    if (typeof obj.outboxCount === 'number' && Number.isFinite(obj.outboxCount)) {
      return Math.max(0, obj.outboxCount);
    }
  }
  return null;
}

function parseFlushOutboxResponse(res: unknown): {
  flushed: number;
  remaining?: number;
  error?: string;
} {
  if (!res || typeof res !== 'object') {
    return { flushed: 0, error: 'Could not reach background service.' };
  }
  const obj = res as Record<string, unknown>;
  const target = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as Record<
    string,
    unknown
  >;
  const flushed = typeof target.flushed === 'number' ? target.flushed : 0;
  const remaining = typeof target.remaining === 'number' ? target.remaining : undefined;
  let error: string | undefined;
  if (Array.isArray(target.errors) && typeof target.errors[0] === 'string' && target.errors[0]) {
    error = target.errors[0];
  } else if (typeof obj.error === 'string' && obj.error) {
    error = obj.error;
  } else if (typeof target.error === 'string' && target.error) {
    error = target.error;
  }
  return { flushed, remaining, error };
}

interface PopupLocalAudio {
  base64: string;
  mimeType: string;
  codec?: 'opus' | 'wav';
  durationSec?: number;
  title?: string;
  fileName?: string;
}

function extractPopupLocalAudio(raw: unknown): PopupLocalAudio | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const base64 =
    typeof obj.base64 === 'string' && obj.base64.trim()
      ? obj.base64.trim()
      : typeof obj.audioBase64 === 'string' && obj.audioBase64.trim()
        ? obj.audioBase64.trim()
        : '';
  if (!base64) return null;
  const mimeType =
    typeof obj.mimeType === 'string' && obj.mimeType.trim()
      ? obj.mimeType.trim()
      : typeof obj.audioMimeType === 'string' && obj.audioMimeType.trim()
        ? obj.audioMimeType.trim()
        : 'audio/wav';
  const codec = obj.codec === 'opus' || obj.codec === 'wav' ? obj.codec : undefined;
  return {
    base64,
    mimeType,
    codec,
    durationSec:
      typeof obj.durationSec === 'number' && Number.isFinite(obj.durationSec)
        ? obj.durationSec
        : undefined,
    title: typeof obj.title === 'string' ? obj.title : undefined,
    fileName: typeof obj.fileName === 'string' ? obj.fileName : undefined,
  };
}

function downloadPopupLocalAudio(audio: PopupLocalAudio, fallbackTitle = 'kotostream-anki-booster-72h'): string {
  const isOgg = audio.codec === 'opus' || /ogg|opus/i.test(audio.mimeType);
  const ext = isOgg ? 'ogg' : 'wav';
  const safeBase = (audio.fileName || audio.title || fallbackTitle)
    .toLowerCase()
    .replace(/\.(ogg|wav|opus)$/i, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'kotostream-anki-booster-72h';
  const fileName =
    audio.fileName && /\.(ogg|wav|opus)$/i.test(audio.fileName)
      ? audio.fileName
      : `${safeBase}-${new Date().toISOString().slice(0, 10)}.${ext}`;

  const decoded = base64ToUint8(audio.base64);
  if (!decoded || decoded.length === 0) {
    throw new Error('Audio payload was empty.');
  }
  const copy = new Uint8Array(decoded.length);
  copy.set(decoded);
  const mime = audio.mimeType || (isOgg ? 'audio/ogg;codecs=opus' : 'audio/wav');
  const blob = new Blob([copy], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return fileName;
}

function parseBoosterResponse(res: unknown): {
  episode?: PodcastEpisodeSummary;
  localOnly?: boolean;
  audio?: PopupLocalAudio;
  title?: string;
  error?: string;
} {
  if (!res || typeof res !== 'object') {
    return { error: 'Could not reach background service.' };
  }
  const obj = res as Record<string, unknown>;
  const episode =
    obj.episode && typeof obj.episode === 'object' && typeof (obj.episode as Record<string, unknown>).id === 'string'
      ? (obj.episode as PodcastEpisodeSummary)
      : undefined;
  const localOnly = Boolean(obj.localOnly);
  const audio =
    extractPopupLocalAudio(obj.audio) ??
    (localOnly ? extractPopupLocalAudio(obj) : null) ??
    undefined;
  const title = typeof obj.title === 'string' ? obj.title : audio?.title;
  const error = typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim() : undefined;
  return { episode, localOnly, audio, title, error };
}

export const Popup: React.FC = () => {
  const [tabId, setTabId] = useState<number | undefined>();
  const [tabUrl, setTabUrl] = useState<string>('');
  const [siteLabel, setSiteLabel] = useState('Current Tab');
  const [captureState, setCaptureState] = useState<CaptureState>({ status: 'idle' });
  const [captureTabId, setCaptureTabId] = useState<number | null>(null);
  const [lastSubtitle, setLastSubtitle] = useState<string>('');
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [stats, setStats] = useState({ known: 0, learning: 0, mined: 0 });
  const activeTabIdRef = React.useRef<number | undefined>(undefined);
  const activeTabTitleRef = React.useRef<string>('');

  // Automatic Jimaku subtitle matching state
  const [searchQuery, setSearchQuery] = useState('');
  const [episodeInput, setEpisodeInput] = useState('');
  const [detectedRawTitle, setDetectedRawTitle] = useState('');
  const [activeTrackName, setActiveTrackName] = useState<string | null>(null);
  const [activeTrackLineCount, setActiveTrackLineCount] = useState<number | null>(null);
  const [showJimakuPicker, setShowJimakuPicker] = useState(false);
  const [jimakuEntries, setJimakuEntries] = useState<JimakuEntry[]>([]);
  const [selectedEntry, setSelectedEntry] = useState<JimakuEntry | null>(null);
  const [jimakuFiles, setJimakuFiles] = useState<JimakuFile[]>([]);
  const [subStatus, setSubStatus] = useState<string>('');
  const [subError, setSubError] = useState<string>('');
  const [isSearchingJimaku, setIsSearchingJimaku] = useState(false);
  const [loadingJimakuFiles, setLoadingJimakuFiles] = useState(false);
  const [captureBusy, setCaptureBusy] = useState(false);
  const [togglingExtension, setTogglingExtension] = useState(false);
  const [loadingFileUrl, setLoadingFileUrl] = useState<string | null>(null);
  const [jimakuKeyDraft, setJimakuKeyDraft] = useState<string>('');
  const [showJimakuKey, setShowJimakuKey] = useState(false);
  const [outboxCount, setOutboxCount] = useState(0);
  const [flushingOutbox, setFlushingOutbox] = useState(false);
  const [outboxError, setOutboxError] = useState('');
  const [buildingBooster, setBuildingBooster] = useState(false);
  const [boosterFeedback, setBoosterFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const jimakuReqSeqRef = React.useRef(0);

  const handleSaveJimakuKeyInline = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = jimakuKeyDraft.trim();
    if (!key || !settings) return;
    try {
      const updated: AppSettings = {
        ...settings,
        subtitles: { ...settings.subtitles, jimakuApiKey: key },
      };
      await saveSettings(updated);
      setSettings(updated);
      setJimakuKeyDraft('');
      setSubError('');
      if (searchQuery.trim()) {
        void runJimakuSearch(searchQuery, episodeInput);
      }
    } catch {
      setSubError('Failed to save Jimaku API key.');
    }
  };

  const loadFilesForEntry = async (entry: JimakuEntry, epStr: string, seqOverride?: number) => {
    const seq = seqOverride ?? ++jimakuReqSeqRef.current;
    setSelectedEntry(entry);
    setJimakuFiles([]);
    setLoadingJimakuFiles(true);
    setSubStatus(`Loading files for ${entry.name}…`);
    setSubError('');
    try {
      const parsedEp = Number(epStr.trim());
      const epNum = epStr.trim() && Number.isFinite(parsedEp) && parsedEp > 0 ? parsedEp : undefined;
      const res = (await chrome.runtime.sendMessage({
        type: 'JIMAKU_LIST_FILES',
        entryId: entry.id,
        episode: epNum,
      } satisfies ExtensionMessage)) as { files?: JimakuFile[]; error?: string };

      if (seq !== jimakuReqSeqRef.current) return;

      if (res?.error) {
        setSubError(res.error);
        setJimakuFiles([]);
      } else {
        const directFiles = (res?.files ?? []).filter((f) => /\.(srt|ass|vtt)$/i.test(f.name));
        setJimakuFiles(directFiles);
        setSubStatus(
          directFiles.length > 0
            ? `${directFiles.length} matching subtitle file${directFiles.length === 1 ? '' : 's'}`
            : 'No direct .srt/.ass files for this filter — try clearing Ep #'
        );
      }
    } catch {
      if (seq !== jimakuReqSeqRef.current) return;
      setSubError('Failed to fetch Jimaku files.');
    } finally {
      if (seq === jimakuReqSeqRef.current) {
        setLoadingJimakuFiles(false);
      }
    }
  };

  const runJimakuSearch = async (query: string, epStr: string) => {
    const q = query.trim();
    if (!q) return;
    const seq = ++jimakuReqSeqRef.current;
    setIsSearchingJimaku(true);
    setSubStatus(`Searching Jimaku for “${q}”…`);
    setSubError('');
    setJimakuEntries([]);
    setJimakuFiles([]);
    setSelectedEntry(null);

    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'JIMAKU_SEARCH',
        query: q,
      } satisfies ExtensionMessage)) as { entries?: JimakuEntry[]; error?: string };

      if (seq !== jimakuReqSeqRef.current) return;

      if (res?.error) {
        setSubError(res.error);
        setSubStatus('');
        return;
      }

      const entries = res?.entries ?? [];
      setJimakuEntries(entries);
      if (entries.length === 0) {
        setSubStatus(`No Jimaku matches for “${q}” — try editing the title above.`);
        return;
      }

      await loadFilesForEntry(entries[0], epStr, seq);
    } catch {
      if (seq !== jimakuReqSeqRef.current) return;
      setSubError('Jimaku search failed.');
      setSubStatus('');
    } finally {
      if (seq === jimakuReqSeqRef.current) {
        setIsSearchingJimaku(false);
      }
    }
  };

  const detectMediaForTab = async (
    targetTabId: number | undefined,
    targetUrl: string | undefined,
    targetTitle: string | undefined,
    jimakuApiKey: string
  ) => {
    let detectedShow = '';
    let detectedEp = '';
    let hasVideoPageInfo = false;
    if (targetTabId && !isRestrictedTabUrl(targetUrl)) {
      let info:
        | {
            rawTitle?: string;
            showName?: string;
            episodeNumber?: number;
            activeTrackName?: string | null;
          }
        | undefined;

      try {
        info = (await chrome.tabs.sendMessage(targetTabId, {
          type: 'GET_PAGE_MEDIA_INFO',
        } satisfies ExtensionMessage)) as typeof info;
      } catch {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: targetTabId },
            files: ['content.js'],
          });
          info = (await chrome.tabs.sendMessage(targetTabId, {
            type: 'GET_PAGE_MEDIA_INFO',
          } satisfies ExtensionMessage)) as typeof info;
        } catch {
          // Fall back to tab title below
        }
      }

      if (info?.rawTitle) {
        hasVideoPageInfo = true;
        setDetectedRawTitle(info.rawTitle);
      }
      if (info?.showName) detectedShow = info.showName;
      if (info?.episodeNumber) detectedEp = String(info.episodeNumber);
      if (info?.activeTrackName) setActiveTrackName(info.activeTrackName);

      if (!detectedShow && targetTitle && isKnownStreamingUrl(targetUrl)) {
        setDetectedRawTitle(targetTitle);
        const parsed = parseMediaTitle(targetTitle);
        detectedShow = parsed.showName;
        if (parsed.episodeNumber) detectedEp = String(parsed.episodeNumber);
      }

      setSearchQuery(detectedShow);
      setEpisodeInput(detectedEp);

      const ignoredTitles = new Set(['Amazon Prime Video', 'Prime Video', 'YouTube', 'Netflix', 'Crunchyroll', 'New Tab', '']);
      const shouldAutoSearch = hasVideoPageInfo || isKnownStreamingUrl(targetUrl);
      if (!info?.activeTrackName && shouldAutoSearch && jimakuApiKey.trim() && !ignoredTitles.has(detectedShow)) {
        void runJimakuSearch(detectedShow, detectedEp);
      }
      return;
    }

    setSearchQuery(detectedShow);
    setEpisodeInput(detectedEp);
  };

  useEffect(() => {
    let cancelled = false;

    const loadCloudStats = async () => {
      const [vocabStats, minedCount] = await Promise.all([getVocabStats(), getMinedCardCount()]);
      if (cancelled) return;
      setStats({
        known: vocabStats.known,
        learning: vocabStats.learning,
        mined: minedCount,
      });
    };

    const loadOutboxCount = async () => {
      try {
        if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
        const res = await chrome.runtime.sendMessage({
          type: 'ANKI_GET_OUTBOX_COUNT',
        } satisfies ExtensionMessage);
        if (cancelled) return;
        const parsed = parseOutboxCountResponse(res);
        if (parsed !== null) {
          setOutboxCount(parsed);
          if (parsed === 0) setOutboxError('');
        }
      } catch {
        // Safely ignore when outside extension context or service worker unavailable
      }
    };

    const load = async () => {
      // Load vocab, card counts & Anki outbox asynchronously so popup paint and controls are never blocked
      void loadCloudStats();
      void loadOutboxCount();

      const [tabs, loadedSettings] = await Promise.all([
        chrome.tabs.query({ active: true, currentWindow: true }),
        getSettings(),
      ]);
      if (cancelled) return;

      const activeTab = tabs[0];
      activeTabIdRef.current = activeTab?.id;
      activeTabTitleRef.current = activeTab?.title ?? '';
      setTabId(activeTab?.id);
      setTabUrl(activeTab?.url ?? '');
      setSiteLabel(detectSiteLabel(activeTab?.url));
      setSettings(loadedSettings);

      const capRes = (await chrome.runtime
        .sendMessage({
          type: 'GET_CAPTURE_STATE',
        } satisfies ExtensionMessage)
        .catch(() => undefined)) as { state?: CaptureState; activeTabId?: number | null } | undefined;
      if (cancelled) return;
      if (capRes?.state) {
        setCaptureState(capRes.state);
        setCaptureTabId(capRes.activeTabId ?? ('tabId' in capRes.state ? capRes.state.tabId : null));
      }

      const activeTabUrl = activeTab?.url ?? '';
      const activeTabRestricted =
        !activeTabUrl ||
        activeTabUrl.startsWith('chrome://') ||
        activeTabUrl.startsWith('chrome-extension://') ||
        activeTabUrl.startsWith('edge://') ||
        activeTabUrl.startsWith('about:');

      if (loadedSettings.enabled) {
        await detectMediaForTab(
          activeTab?.id,
          activeTab?.url,
          activeTab?.title,
          loadedSettings.subtitles.jimakuApiKey
        );

        // Auto-arm 48 kHz DRM-safe sentence audio buffer automatically on popup open
        // (opening the popup grants Chrome activeTab permission, so zero manual clicks needed!)
        const currentStatus = capRes?.state?.status ?? 'idle';
        const currentTab = capRes?.activeTabId ?? (capRes?.state && 'tabId' in capRes.state ? capRes.state.tabId : null);
        const alreadyActiveHere =
          currentTab === activeTab?.id &&
          (currentStatus === 'buffering' ||
            currentStatus === 'listening' ||
            currentStatus === 'transcribing' ||
            currentStatus === 'prescanning');
        const activeOnOtherTab =
          currentTab !== null &&
          currentTab !== activeTab?.id &&
          currentStatus !== 'idle' &&
          currentStatus !== 'error';

        if (
          !cancelled &&
          loadedSettings.anki.includeAudio &&
          activeTab?.id &&
          !activeTabRestricted &&
          !alreadyActiveHere &&
          !activeOnOtherTab
        ) {
          const autoBuf = (await chrome.runtime
            .sendMessage({
              type: 'START_AUDIO_BUFFER',
              tabId: activeTab.id,
              silent: true,
            } satisfies ExtensionMessage)
            .catch(() => undefined)) as CaptureState | undefined;
          if (!cancelled && autoBuf?.status && autoBuf.status !== 'idle' && autoBuf.status !== 'error') {
            setCaptureState(autoBuf);
            setCaptureTabId(activeTab.id);
          }
        }
      }
    };

    void load();

    const listener = (msg: ExtensionMessage) => {
      if (msg.type === 'CAPTURE_STATE_CHANGED') {
        setCaptureState(msg.state);
        setCaptureTabId(
          msg.tabId ?? ('tabId' in msg.state ? msg.state.tabId : null)
        );
      } else if (msg.type === 'SUBTITLE_RECEIVED') {
        if (msg.tabId === undefined || msg.tabId === activeTabIdRef.current) {
          setLastSubtitle(msg.subtitle.text);
        }
      } else if (msg.type === 'VOCAB_UPDATED' || msg.type === 'CARDS_UPDATED') {
        void loadCloudStats();
        if (msg.type === 'CARDS_UPDATED') {
          void loadOutboxCount();
        }
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => {
      cancelled = true;
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, []);

  const isRestrictedTab = isRestrictedTabUrl(tabUrl);

  const handleApplyJimakuFile = async (file: JimakuFile) => {
    setLoadingFileUrl(file.url);
    setSubError('');
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'JIMAKU_DOWNLOAD',
        url: file.url,
      } satisfies ExtensionMessage)) as { text?: string; error?: string };

      if (res?.error || !res?.text) {
        setSubError(res?.error || 'Failed to download subtitle file.');
        return;
      }

      const cues = parseSubtitleFile(res.text);
      if (cues.length === 0) {
        setSubError('Subtitle file had no readable cues.');
        return;
      }

      const canSyncToTab = Boolean(tabId) && !isRestrictedTab;
      const savedTrack = await saveSubtitleTrack({
        title: selectedEntry?.name || searchQuery || file.name,
        fileName: file.name,
        urlKey: canSyncToTab ? tabUrl || undefined : undefined,
        offsetSec: 0,
        source: 'jimaku',
        cues,
      });

      if (!canSyncToTab || !tabId) {
        setSubStatus(
          `Saved “${savedTrack.fileName}” (${cues.length} lines) to Subtitle Library — open a video tab to sync.`
        );
        return;
      }

      await chrome.scripting
        .executeScript({ target: { tabId }, files: ['content.js'] })
        .catch(() => {});
      let appliedToTab = false;
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'APPLY_SUBTITLE_TRACK',
          track: savedTrack,
        } satisfies ExtensionMessage);
        appliedToTab = true;
      } catch {
        appliedToTab = false;
      }

      if (!appliedToTab) {
        setSubStatus(
          `Saved “${savedTrack.fileName}” (${cues.length} lines) to Subtitle Library — open or reload the video tab to sync.`
        );
        return;
      }

      const bufState = (await chrome.runtime
        .sendMessage({
          type: 'START_AUDIO_BUFFER',
          tabId,
        } satisfies ExtensionMessage)
        .catch(() => undefined)) as CaptureState | undefined;
      if (bufState?.status) {
        setCaptureState(bufState);
        setCaptureTabId(bufState.status === 'idle' || bufState.status === 'error' ? null : tabId);
      }

      setActiveTrackName(savedTrack.fileName);
      setActiveTrackLineCount(cues.length);
      setShowJimakuPicker(false);
    } catch {
      setSubError('Failed to apply subtitle file.');
    } finally {
      setLoadingFileUrl(null);
    }
  };

  const stateBelongsToOtherTab =
    captureState.status !== 'idle' &&
    captureState.status !== 'error' &&
    captureTabId !== null &&
    tabId !== undefined &&
    captureTabId !== tabId;

  const effectiveCaptureState: CaptureState = stateBelongsToOtherTab
    ? { status: 'idle' }
    : captureState;

  const isCapturingLive =
    effectiveCaptureState.status === 'prescanning' ||
    effectiveCaptureState.status === 'listening' ||
    effectiveCaptureState.status === 'transcribing' ||
    effectiveCaptureState.status === 'starting';

  const isAudioBufferActive = effectiveCaptureState.status === 'buffering' || isCapturingLive;

  const handleStopOtherTabCapture = async () => {
    if (captureBusy) return;
    setCaptureBusy(true);
    try {
      const next = (await chrome.runtime.sendMessage({
        type: 'STOP_CAPTURE',
      } satisfies ExtensionMessage)) as CaptureState;
      if (next?.status) {
        setCaptureState(next);
        setCaptureTabId(null);
      }
    } catch (err) {
      setCaptureState({
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to stop audio capture.',
      });
    } finally {
      setCaptureBusy(false);
    }
  };

  const handleToggleAudioBuffer = async () => {
    if (captureBusy || isCapturingLive || isRestrictedTab) return;
    setCaptureBusy(true);
    try {
      const type = effectiveCaptureState.status === 'buffering' ? 'STOP_CAPTURE' : 'START_AUDIO_BUFFER';
      const next = (await chrome.runtime.sendMessage({
        type,
        tabId,
      } satisfies ExtensionMessage)) as CaptureState;
      if (next?.status) {
        setCaptureState(next);
        setCaptureTabId(next.status === 'idle' || next.status === 'error' ? null : (tabId ?? null));
      }
    } catch (err) {
      setCaptureState({
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to toggle sentence audio buffer.',
      });
    } finally {
      setCaptureBusy(false);
    }
  };

  const handleToggleCapture = async () => {
    if (captureBusy) return;
    setCaptureBusy(true);
    try {
      const type = isCapturingLive ? 'STOP_CAPTURE' : 'START_CAPTURE';
      const next = (await chrome.runtime.sendMessage({
        type,
        tabId,
      } satisfies ExtensionMessage)) as CaptureState;
      if (next?.status) {
        setCaptureState(next);
        setCaptureTabId(next.status === 'idle' || next.status === 'error' ? null : (tabId ?? null));
      }
    } catch (err) {
      setCaptureState({
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to toggle AI capture.',
      });
    } finally {
      setCaptureBusy(false);
    }
  };

  const isEnabled = settings?.enabled ?? true;

  const handleToggleExtension = async () => {
    if (!settings || togglingExtension) return;
    setTogglingExtension(true);
    try {
      const nextEnabled = !settings.enabled;
      const updated: AppSettings = { ...settings, enabled: nextEnabled };
      await saveSettings(updated);
      setSettings(updated);

      if (!nextEnabled) {
        if (isAudioBufferActive || stateBelongsToOtherTab) {
          const stopped = (await chrome.runtime.sendMessage({
            type: 'STOP_CAPTURE',
          } satisfies ExtensionMessage)) as CaptureState;
          if (stopped?.status) {
            setCaptureState(stopped);
            setCaptureTabId(null);
          }
        }
        if (tabId) {
          await chrome.tabs
            .sendMessage(tabId, { type: 'SET_ENABLED', enabled: false } satisfies ExtensionMessage)
            .catch(() => {
              chrome.scripting
                .executeScript({
                  target: { tabId },
                  func: () => {
                    document.querySelectorAll('#kotostream-overlay-host').forEach((el) => el.remove());
                  },
                })
                .catch(() => {});
            });
        }
      } else if (nextEnabled && tabId) {
        if (!isRestrictedTab) {
          await chrome.scripting
            .executeScript({ target: { tabId }, files: ['content.js'] })
            .catch(() => {});
          await chrome.tabs
            .sendMessage(tabId, { type: 'SET_ENABLED', enabled: true } satisfies ExtensionMessage)
            .catch(() => {});
        }
        if (searchQuery.trim()) {
          if (jimakuEntries.length === 0 && updated.subtitles.jimakuApiKey.trim()) {
            void runJimakuSearch(searchQuery, episodeInput);
          }
        } else {
          await detectMediaForTab(
            tabId,
            tabUrl,
            activeTabTitleRef.current,
            updated.subtitles.jimakuApiKey
          );
        }
      }
    } finally {
      setTogglingExtension(false);
    }
  };

  const openDashboard = (tab: 'vocab' | 'subtitles' | 'settings' | 'playground') => {
    chrome.runtime.sendMessage({ type: 'OPEN_DASHBOARD', tab } satisfies ExtensionMessage).catch(() => {});
  };

  const handleFlushOutbox = async () => {
    if (flushingOutbox || outboxCount <= 0) return;
    setFlushingOutbox(true);
    setOutboxError('');
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        setOutboxError('Extension runtime unavailable.');
        return;
      }
      const res = await chrome.runtime.sendMessage({
        type: 'ANKI_FLUSH_OUTBOX',
      } satisfies ExtensionMessage);
      const { remaining, error } = parseFlushOutboxResponse(res);
      if (typeof remaining === 'number') {
        setOutboxCount(Math.max(0, remaining));
      } else {
        const countRes = await chrome.runtime
          .sendMessage({ type: 'ANKI_GET_OUTBOX_COUNT' } satisfies ExtensionMessage)
          .catch(() => null);
        const parsed = parseOutboxCountResponse(countRes);
        if (parsed !== null) setOutboxCount(parsed);
      }
      if (error) {
        setOutboxError(
          /fetch|connect|network|unreachable|econnrefused|timeout/i.test(error)
            ? 'Anki is closed — open Anki with AnkiConnect and try again.'
            : error
        );
      }
    } catch {
      setOutboxError('Anki is closed — open Anki with AnkiConnect and try again.');
    } finally {
      setFlushingOutbox(false);
    }
  };

  const handleBuildAnkiBooster = async () => {
    if (buildingBooster) return;
    setBuildingBooster(true);
    setBoosterFeedback(null);
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        setBoosterFeedback({ type: 'error', text: 'Extension runtime unavailable.' });
        return;
      }
      const res = await chrome.runtime.sendMessage({
        type: 'PODCAST_PUBLISH_ANKI_BOOSTER',
        hoursBack: 72,
      } satisfies ExtensionMessage);
      const parsed = parseBoosterResponse(res);
      if (parsed.episode) {
        setBoosterFeedback({
          type: 'success',
          text: `Published to KotoFM RSS (${formatSecClock(parsed.episode.durationSec)} · ${parsed.episode.lineCount} lines)`,
        });
      } else if (parsed.localOnly && parsed.audio) {
        const fileName = downloadPopupLocalAudio(parsed.audio, parsed.title);
        setBoosterFeedback({
          type: 'success',
          text: `Downloaded ${fileName}`,
        });
      } else {
        setBoosterFeedback({
          type: 'error',
          text: parsed.error || 'No mined audio clips from the last 72h yet.',
        });
      }
    } catch (err) {
      setBoosterFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to build Anki Booster Mix.',
      });
    } finally {
      setBuildingBooster(false);
    }
  };

  if (!settings) {
    return (
      <div className="popup" aria-busy="true" aria-label="Loading KotoStream">
        <header className="header">
          <div className="brand">
            <div className="logo"><BrandMark size={19} /></div>
            <div>
              <h1 className="brand-title">KotoStream</h1>
              <div className="brand-sub">Loading…</div>
            </div>
          </div>
        </header>
        <div className="skeleton-card" />
        <div className="skeleton-card short" />
        <div className="skeleton-card short" />
      </div>
    );
  }

  return (
    <div className="popup">
      <header className="header">
        <div className="brand">
          <div className={`logo ${isEnabled ? '' : 'dim'}`}><BrandMark size={19} /></div>
          <div className="brand-meta">
            <h1 className="brand-title">KotoStream</h1>
            <div className="brand-sub" title={siteLabel}>{siteLabel}</div>
          </div>
        </div>
        <div className="header-actions">
          <button
            type="button"
            role="switch"
            aria-label="Enable KotoStream on video pages"
            aria-checked={isEnabled}
            disabled={togglingExtension}
            className={`power-toggle ${isEnabled ? 'on' : ''}`}
            onClick={() => void handleToggleExtension()}
            title={isEnabled ? 'Disable KotoStream on video pages' : 'Enable KotoStream on video pages'}
          >
            <span className="power-knob" aria-hidden="true" />
            <span>{isEnabled ? 'ON' : 'OFF'}</span>
          </button>
        </div>
      </header>

      <main className="popup-main">
      {!isEnabled ? (
        <div className="disabled-banner">
          <div className="disabled-banner-title">KotoStream is disabled</div>
          <div className="disabled-banner-sub">
            Subtitle overlays, word hover popups, and tab audio capture are turned off on all video pages.
          </div>
          <button
            type="button"
            className="btn btn-primary btn-inline"
            disabled={togglingExtension}
            onClick={() => void handleToggleExtension()}
          >
            Enable KotoStream
          </button>
        </div>
      ) : (
        <>
          <div className="card">
            <div className="section-title">
              <span>Subtitles (Jimaku)</span>
              {activeTrackName && (
                <span className="sync-actions">
                  <span className="sync-badge"><span className="sync-dot" aria-hidden="true" />Synced</span>
                  <button
                    type="button"
                    className="link-toggle"
                    onClick={() => {
                      const nextOpen = !showJimakuPicker;
                      setShowJimakuPicker(nextOpen);
                      if (
                        nextOpen &&
                        jimakuEntries.length === 0 &&
                        !isSearchingJimaku &&
                        searchQuery.trim() &&
                        settings.subtitles.jimakuApiKey.trim()
                      ) {
                        void runJimakuSearch(searchQuery, episodeInput);
                      }
                    }}
                    aria-expanded={showJimakuPicker}
                  >
                    {showJimakuPicker ? 'Hide' : 'Change'}
                    <ChevronDownIcon size={11} className={showJimakuPicker ? 'rotated' : ''} />
                  </button>
                </span>
              )}
            </div>

            {activeTrackName && (
              <div className={`ok-box ${!showJimakuPicker ? 'no-margin' : ''}`}>
                Active: <strong>{activeTrackName}</strong>
                {activeTrackLineCount !== null && <span> · {activeTrackLineCount} lines</span>}
                <div className="ok-sub">Use -0.5s / +0.5s on the video toolbar to fine-tune sync.</div>
              </div>
            )}

            {(!activeTrackName || showJimakuPicker) &&
              (!settings.subtitles.jimakuApiKey.trim() ? (
                <div>
                  <div className="key-hint">
                    Paste your free API key from{' '}
                    <a
                      className="inline-link"
                      href="https://jimaku.cc/account"
                      target="_blank"
                      rel="noreferrer"
                    >
                      jimaku.cc/account
                    </a>{' '}
                    to auto-find Japanese subtitles:
                  </div>
                  <form className="mini-search no-margin" onSubmit={handleSaveJimakuKeyInline}>
                    <div className="input-with-toggle input-grow">
                      <input
                        className="input-full"
                        type={showJimakuKey ? 'text' : 'password'}
                        aria-label="Jimaku API key"
                        placeholder="Paste Jimaku API key…"
                        value={jimakuKeyDraft}
                        onChange={(e) => setJimakuKeyDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="input-toggle-btn"
                        onClick={() => setShowJimakuKey((v) => !v)}
                        aria-label={showJimakuKey ? 'Hide Jimaku API key' : 'Show Jimaku API key'}
                        aria-pressed={showJimakuKey}
                      >
                        {showJimakuKey ? <EyeOffIcon size={13} /> : <EyeIcon size={13} />}
                      </button>
                    </div>
                    <button
                      type="submit"
                      className="btn btn-primary btn-xs"
                      disabled={!jimakuKeyDraft.trim()}
                    >
                      Save
                    </button>
                  </form>
                  {subError && <div className="error-box" role="alert">{subError}</div>}
                </div>
              ) : (
                <>
                  <form
                    className="mini-search"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void runJimakuSearch(searchQuery, episodeInput);
                    }}
                  >
                    <input
                      className="input-grow"
                      type="text"
                      aria-label="Show title"
                      placeholder="Show title…"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                    <input
                      className="input-ep"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      aria-label="Episode number"
                      placeholder="Ep"
                      value={episodeInput}
                      onChange={(e) => setEpisodeInput(e.target.value.replace(/[^\d]/g, ''))}
                    />
                    <button
                      type="submit"
                      className="btn btn-primary btn-xs"
                      aria-label={isSearchingJimaku ? 'Searching Jimaku' : 'Find subtitles'}
                      disabled={isSearchingJimaku || !searchQuery.trim()}
                    >
                      {isSearchingJimaku ? '…' : 'Find'}
                    </button>
                  </form>

                  {detectedRawTitle && (
                    <div className="detected-title" title={detectedRawTitle}>
                      Detected: {detectedRawTitle}
                    </div>
                  )}

                  {jimakuEntries.length > 0 && (
                    <div className="chip-row">
                      {jimakuEntries.slice(0, 4).map((entry) => (
                        <button
                          key={entry.id}
                          type="button"
                          className={`chip ${selectedEntry?.id === entry.id ? 'active' : ''}`}
                          aria-pressed={selectedEntry?.id === entry.id}
                          title={entry.name}
                          onClick={() => void loadFilesForEntry(entry, episodeInput)}
                        >
                          {entry.japanese_name || entry.name}
                        </button>
                      ))}
                    </div>
                  )}

                  {subStatus && <div className="status-note" role="status" aria-live="polite">{subStatus}</div>}

                  {subError && <div className="error-box tight" role="alert">{subError}</div>}

                  {jimakuFiles.length > 0 && (
                    <div className="sub-list">
                      {jimakuFiles.map((file) => (
                        <div className="sub-item" key={file.url}>
                          <span className="sub-name" title={file.name}>{file.name}</span>
                          <button
                            type="button"
                            className="btn btn-subtle-accent btn-xs"
                            aria-label={
                              loadingFileUrl === file.url
                                ? isRestrictedTab || !tabId
                                  ? `Saving ${file.name}`
                                  : `Loading ${file.name}`
                                : isRestrictedTab || !tabId
                                  ? `Save ${file.name} to library`
                                  : `Load ${file.name}`
                            }
                            disabled={loadingFileUrl !== null || loadingJimakuFiles || isSearchingJimaku}
                            onClick={() => void handleApplyJimakuFile(file)}
                          >
                            {loadingFileUrl === file.url ? '…' : isRestrictedTab || !tabId ? 'Save' : 'Load'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ))}
          </div>

          <div className="card">
            <div
              className="capture-status"
              aria-live={effectiveCaptureState.status === 'prescanning' ? 'off' : 'polite'}
            >
              <span
                aria-hidden="true"
                className={`dot ${
                  stateBelongsToOtherTab
                    ? 'other-tab'
                    : effectiveCaptureState.status === 'buffering'
                      ? 'listening'
                      : effectiveCaptureState.status === 'prescanning'
                        ? 'transcribing'
                        : effectiveCaptureState.status
                }`}
              />
              <span className="status-inline">
                {effectiveCaptureState.status === 'idle' &&
                  (stateBelongsToOtherTab
                    ? 'Audio capture active in another tab'
                    : isRestrictedTab
                      ? 'Audio capture unavailable on system pages'
                      : 'Sentence Audio Buffer: Off')}
                {effectiveCaptureState.status === 'buffering' && (
                  <>
                    <VolumeIcon size={13} /> Sentence Audio Buffer: Active (60s stereo)
                  </>
                )}
                {effectiveCaptureState.status === 'starting' && 'Starting silent AI pre-scan…'}
                {effectiveCaptureState.status === 'prescanning' &&
                  (effectiveCaptureState.phase === 'finalizing' ? (
                    `Finalizing AI subtitles… (${effectiveCaptureState.linesGenerated} lines)`
                  ) : (
                    <>
                      <VolumeMuteIcon size={13} /> Silent AI Pre-Scan ({effectiveCaptureState.playbackRate}x) ·{' '}
                      {Math.round(effectiveCaptureState.progress * 100)}%
                    </>
                  ))}
                {effectiveCaptureState.status === 'listening' && 'Live AI Subs + Audio Buffer: Active'}
                {effectiveCaptureState.status === 'transcribing' && 'Generating Japanese subtitles…'}
                {effectiveCaptureState.status === 'error' && 'Capture error'}
              </span>
            </div>

            {effectiveCaptureState.status === 'prescanning' && (
              <div className="prescan-box">
                <div
                  className="progress-track"
                  role="progressbar"
                  aria-label="AI Pre-Scan progress"
                  aria-valuenow={Math.round(effectiveCaptureState.progress * 100)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="progress-fill"
                    style={{
                      width: `${Math.min(100, Math.max(2, Math.round(effectiveCaptureState.progress * 100)))}%`,
                    }}
                  />
                </div>
                <div className="progress-meta">
                  <span>
                    {formatSecClock(effectiveCaptureState.currentTimeSec)} / {formatSecClock(effectiveCaptureState.durationSec)}
                  </span>
                  <span>{effectiveCaptureState.linesGenerated} lines pre-created</span>
                </div>
                <div className="progress-hint">
                  Sound is muted while scanning. You’ll get a notification as soon as subtitles are ready.
                </div>
              </div>
            )}

            {stateBelongsToOtherTab ? (
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-compact btn-primary"
                  disabled={captureBusy || isRestrictedTab}
                  onClick={handleToggleAudioBuffer}
                >
                  Move Audio Buffer Here
                </button>
                <button
                  type="button"
                  className="btn btn-compact btn-danger"
                  disabled={captureBusy}
                  onClick={handleStopOtherTabCapture}
                >
                  Stop Other Tab
                </button>
              </div>
            ) : (
              <div className="btn-row">
                <button
                  type="button"
                  className={`btn btn-compact ${
                    effectiveCaptureState.status === 'buffering' || isCapturingLive ? '' : 'btn-primary'
                  }`}
                  disabled={captureBusy || isCapturingLive || isRestrictedTab}
                  onClick={handleToggleAudioBuffer}
                >
                  {effectiveCaptureState.status === 'buffering'
                    ? 'Stop Audio Buffer'
                    : isCapturingLive
                      ? 'Audio Included'
                      : 'Enable Sentence Audio'}
                </button>
                <button
                  type="button"
                  className={`btn btn-compact ${isCapturingLive ? 'btn-danger' : ''}`}
                  disabled={captureBusy || isRestrictedTab}
                  onClick={handleToggleCapture}
                >
                  {effectiveCaptureState.status === 'prescanning'
                    ? 'Cancel AI Scan'
                    : isCapturingLive
                      ? 'Stop AI Subs'
                      : 'AI Pre-Scan Subs'}
                </button>
              </div>
            )}

            {isRestrictedTab && (
              <div className="progress-hint mt-hint">
                Open Prime Video, YouTube, Netflix, or Crunchyroll to capture sentence audio or pre-scan subtitles.
              </div>
            )}

            {effectiveCaptureState.status === 'error' && (
              <div className="error-box" role="alert">{effectiveCaptureState.message}</div>
            )}

            {lastSubtitle && isCapturingLive && (
              <div className="latest-sub">
                <div className="latest-sub-label">Latest Subtitle:</div>
                {lastSubtitle}
              </div>
            )}
          </div>
        </>
      )}

      {outboxCount > 0 && (
        <div
          role="status"
          aria-live="polite"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '5px',
            padding: '8px 10px',
            borderRadius: '11px',
            background: 'var(--ks-learning-bg)',
            border: '1px solid var(--ks-learning-border)',
            color: 'var(--ks-learning-text)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
            }}
          >
            <span
              style={{
                fontSize: '11.5px',
                fontWeight: 600,
                fontVariantNumeric: 'tabular-nums',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              📥 {outboxCount} queued for Anki
            </span>
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={flushingOutbox}
              onClick={() => void handleFlushOutbox()}
              style={{ minHeight: '24px', padding: '3px 10px', fontSize: '11px' }}
            >
              {flushingOutbox ? '…' : 'Flush'}
            </button>
          </div>
          {outboxError && (
            <div
              role="alert"
              style={{
                fontSize: '10.5px',
                lineHeight: 1.35,
                color: 'var(--ks-danger-text)',
              }}
            >
              {outboxError}
            </div>
          )}
        </div>
      )}

      <div className="stats-card">
        <div className="stats-grid">
          <div className="stat-tile">
            <div className="stat-val known">{stats.known.toLocaleString()}</div>
            <div className="stat-label">Known</div>
          </div>
          <div className="stat-tile">
            <div className="stat-val learning">{stats.learning.toLocaleString()}</div>
            <div className="stat-label">Learning</div>
          </div>
          <div className="stat-tile">
            <div className="stat-val mined">{stats.mined.toLocaleString()}</div>
            <div className="stat-label">Mined</div>
          </div>
        </div>
        {stats.known + stats.learning > 0 && (
          <div className="mastery-bar" aria-hidden="true">
            <div
              className="mastery-seg known"
              style={{
                width: `${(stats.known / Math.max(1, stats.known + stats.learning)) * 100}%`,
              }}
            />
            <div
              className="mastery-seg learning"
              style={{
                width: `${(stats.learning / Math.max(1, stats.known + stats.learning)) * 100}%`,
              }}
            />
          </div>
        )}
      </div>

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
          padding: '8px 10px',
          borderRadius: '12px',
          background: 'var(--ks-surface)',
          border: '1px solid var(--ks-border)',
          boxShadow: 'var(--ks-specular)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <span
              className="nav-tile-icon"
              style={{ width: '26px', height: '26px', borderRadius: '8px' }}
              aria-hidden="true"
            >
              <VolumeIcon size={13} />
            </span>
            <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
              <span
                style={{
                  fontSize: '12px',
                  fontWeight: 600,
                  color: 'var(--ks-text)',
                  lineHeight: 1.2,
                }}
              >
                Anki Booster Mix
              </span>
              <span
                style={{
                  fontSize: '10.5px',
                  color: 'var(--ks-text-muted)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                72h mined + leeches · KotoFM / local audio
              </span>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-subtle-accent btn-xs"
            disabled={buildingBooster}
            onClick={() => void handleBuildAnkiBooster()}
            title="Build a 72h Anki Booster commute audio mix (publishes to KotoFM RSS when signed in, or downloads locally)"
            style={{ minHeight: '26px', padding: '4px 10px', fontSize: '11px' }}
          >
            {buildingBooster ? 'Building…' : 'Build Mix'}
          </button>
        </div>
        {boosterFeedback && (
          <div
            role={boosterFeedback.type === 'error' ? 'alert' : 'status'}
            aria-live="polite"
            style={{
              fontSize: '10.5px',
              lineHeight: 1.35,
              padding: '5px 8px',
              borderRadius: '7px',
              background:
                boosterFeedback.type === 'success' ? 'var(--ks-known-bg)' : 'var(--ks-danger-bg)',
              border: `1px solid ${
                boosterFeedback.type === 'success'
                  ? 'var(--ks-known-border)'
                  : 'var(--ks-danger-border)'
              }`,
              color:
                boosterFeedback.type === 'success'
                  ? 'var(--ks-known-text)'
                  : 'var(--ks-danger-text)',
              overflowWrap: 'anywhere',
            }}
          >
            {boosterFeedback.text}
          </div>
        )}
      </div>

      <div className="nav-grid">
        <button type="button" className="nav-tile" onClick={() => openDashboard('subtitles')}>
          <span className="nav-tile-icon"><SubtitlesIcon size={15} /></span>
          <span className="nav-tile-text">
            <span className="nav-tile-title">Subtitles</span>
            <span className="nav-tile-sub">Jimaku &amp; Library</span>
          </span>
        </button>
        <button type="button" className="nav-tile" onClick={() => openDashboard('vocab')}>
          <span className="nav-tile-icon"><BookIcon size={15} /></span>
          <span className="nav-tile-text">
            <span className="nav-tile-title">Vocab &amp; Cards</span>
            <span className="nav-tile-sub">{stats.mined.toLocaleString()} mined</span>
          </span>
        </button>
        <button type="button" className="nav-tile" onClick={() => openDashboard('playground')}>
          <span className="nav-tile-icon"><SparklesIcon size={15} /></span>
          <span className="nav-tile-text">
            <span className="nav-tile-title">Playground</span>
            <span className="nav-tile-sub">Test &amp; Preview</span>
          </span>
        </button>
        <button type="button" className="nav-tile" onClick={() => openDashboard('settings')}>
          <span className="nav-tile-icon"><SlidersIcon size={15} /></span>
          <span className="nav-tile-text">
            <span className="nav-tile-title">Settings</span>
            <span className="nav-tile-sub">AI &amp; AnkiConnect</span>
          </span>
        </button>
      </div>

      <footer
        aria-label="Keyboard shortcuts"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexWrap: 'wrap',
          gap: '5px 6px',
          padding: '7px 9px',
          borderRadius: '10px',
          background: 'var(--ks-surface)',
          border: '1px solid var(--ks-border)',
          fontSize: '10.5px',
          color: 'var(--ks-text-muted)',
          lineHeight: 1.35,
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          <kbd style={HOTKEY_KBD_STYLE}>M</kbd> Ghost-Mine
        </span>
        <span aria-hidden="true" style={{ opacity: 0.45 }}>·</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          <kbd style={HOTKEY_KBD_STYLE}>X</kbd> Subtext
        </span>
        <span aria-hidden="true" style={{ opacity: 0.45 }}>·</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          <kbd style={HOTKEY_KBD_STYLE}>Alt+X</kbd> OCR
        </span>
        <span aria-hidden="true" style={{ opacity: 0.45 }}>·</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          <kbd style={HOTKEY_KBD_STYLE}>Alt+A</kbd> Audio
        </span>
        <span aria-hidden="true" style={{ opacity: 0.45 }}>·</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          <kbd style={HOTKEY_KBD_STYLE}>1-4</kbd> Vocab
        </span>
      </footer>
      </main>
    </div>
  );
};
