import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AnkiFieldMapping,
  AnkiSyncSummary,
  AppSettings,
  CardType,
  ExtensionMessage,
  FuriganaFormat,
  PodcastEpisodeSummary,
  PodcastFeedInfo,
  ScreenshotFormat,
  TargetLanguage,
  TranslationProvider,
  YomitanDictMeta,
} from '../../types';
import {
  buildAnkiFieldPreview,
  getAnkiDecks,
  getAnkiModelFields,
  getAnkiModels,
  testAnkiConnection,
} from '../../core/anki';
import { getAnkiOutboxCount, getLastAnkiSyncSummary } from '../../core/anki-sync';
import { base64ToUint8 } from '../../core/audio-dsp';
import { saveSettings } from '../../core/storage';
import {
  deleteYomitanDict,
  importYomitanZip,
  listYomitanDicts,
} from '../../core/yomitan-dict';
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  UploadIcon,
} from '../../components/Icons';
import { AccountSection } from './AccountSection';

const MIGAKU_FIELD_LABELS: Array<{ key: keyof AnkiFieldMapping; label: string; placeholder: string }> = [
  { key: 'targetWord', label: 'Target Word', placeholder: 'Target Word' },
  { key: 'reading', label: 'Reading (Furigana)', placeholder: 'Reading' },
  { key: 'sentence', label: 'Sentence', placeholder: 'Sentence' },
  { key: 'translation', label: 'Sentence Translation', placeholder: 'Translation' },
  { key: 'definitions', label: 'Definitions', placeholder: 'Definitions' },
  { key: 'image', label: 'Screenshot Image', placeholder: 'Image' },
  { key: 'sentenceAudio', label: 'Sentence Audio', placeholder: 'Sentence Audio' },
  { key: 'notes', label: 'Notes', placeholder: 'Notes' },
  { key: 'source', label: 'Source / Show Title', placeholder: '(optional)' },
];


interface SettingsTabProps {
  savedSettings: AppSettings;
  onSettingsSaved: (next: AppSettings) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onNotice: (type: 'success' | 'error', text: string) => void;
}

const SAMPLE_PREVIEW_SHOT =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='180' viewBox='0 0 320 180'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0%25' stop-color='%231d2542'/%3E%3Cstop offset='55%25' stop-color='%232e274a'/%3E%3Cstop offset='100%25' stop-color='%234f3644'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='320' height='180' fill='url(%23g)'/%3E%3Ccircle cx='248' cy='58' r='26' fill='%23f5b942' fill-opacity='0.38'/%3E%3Crect x='0' y='126' width='320' height='54' fill='%23080a0f' fill-opacity='0.52'/%3E%3Ctext x='16' y='158' fill='%23cdd5e4' font-family='system-ui,sans-serif' font-size='12' font-weight='600'%3EClean 16:9 Video Screenshot Preview%3C/text%3E%3C/svg%3E";

const PREVIEW_TOKENS = [
  { surface: '絶対', reading: 'ぜったい', isKanji: true, status: 'learning' as const },
  { surface: 'に', reading: '', isKanji: false, status: 'known' as const },
  { surface: 'あの', reading: '', isKanji: false, status: 'known' as const },
  { surface: '約束', reading: 'やくそく', isKanji: true, status: 'unknown' as const },
  { surface: 'を', reading: '', isKanji: false, status: 'known' as const },
  { surface: '守', reading: 'まも', isKanji: true, status: 'known' as const },
  { surface: 'る。', reading: '', isKanji: false, status: 'known' as const },
];

function clampNumber(val: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, val));
}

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

function parseSyncResponse(res: unknown): { summary?: AnkiSyncSummary; error?: string } {
  if (!res || typeof res !== 'object') {
    return { error: 'No response from KotoStream background service.' };
  }
  const obj = res as Record<string, unknown>;
  if (obj.summary && typeof obj.summary === 'object') {
    const summary = obj.summary as AnkiSyncSummary;
    return {
      summary,
      error: summary.error ?? (typeof obj.error === 'string' ? obj.error : undefined),
    };
  }
  if (typeof obj.syncedAt === 'number' || typeof obj.graduatedKnown === 'number') {
    const summary = obj as unknown as AnkiSyncSummary;
    return { summary, error: summary.error };
  }
  if (typeof obj.error === 'string') {
    return { error: obj.error };
  }
  return { error: 'Unexpected response from AnkiConnect sync.' };
}

function parseFlushResponse(res: unknown): {
  flushed: number;
  remaining?: number;
  errors: string[];
} {
  if (!res || typeof res !== 'object') {
    return { flushed: 0, errors: ['No response from KotoStream background service.'] };
  }
  const obj = res as Record<string, unknown>;
  const target = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as Record<
    string,
    unknown
  >;
  const flushed = typeof target.flushed === 'number' ? target.flushed : 0;
  const remaining = typeof target.remaining === 'number' ? target.remaining : undefined;
  const errors: string[] = [];
  if (Array.isArray(target.errors)) {
    for (const item of target.errors) {
      if (typeof item === 'string' && item) errors.push(item);
    }
  }
  if (typeof obj.error === 'string' && obj.error && !errors.includes(obj.error)) {
    errors.push(obj.error);
  }
  if (typeof target.error === 'string' && target.error && !errors.includes(target.error)) {
    errors.push(target.error);
  }
  return { flushed, remaining, errors };
}

function formatFriendlyAnkiError(raw: string): string {
  const lower = raw.toLowerCase();
  if (
    lower.includes('failed to fetch') ||
    lower.includes('fetch failed') ||
    lower.includes('econnrefused') ||
    lower.includes('network') ||
    lower.includes('unreachable') ||
    lower.includes('connect') ||
    lower.includes('timeout')
  ) {
    return 'Anki appears to be closed or unreachable. Open Anki with AnkiConnect (code 2055492159) and try again.';
  }
  return raw;
}

function formatSyncTimestamp(ts: number): string {
  try {
    return new Date(ts).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatEpisodeDuration(durationSec: number): string {
  const totalSec = Number.isFinite(durationSec) ? Math.max(0, Math.round(durationSec)) : 0;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

interface LocalPodcastAudio {
  base64: string;
  mimeType: string;
  bytes?: number;
  codec?: 'opus' | 'wav';
  durationSec?: number;
  lineCount?: number;
  title?: string;
  fileName?: string;
}

function extractLocalPodcastAudio(raw: unknown): LocalPodcastAudio | null {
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
    bytes: typeof obj.bytes === 'number' && Number.isFinite(obj.bytes) ? obj.bytes : undefined,
    codec,
    durationSec:
      typeof obj.durationSec === 'number' && Number.isFinite(obj.durationSec)
        ? obj.durationSec
        : undefined,
    lineCount:
      typeof obj.lineCount === 'number' && Number.isFinite(obj.lineCount)
        ? obj.lineCount
        : undefined,
    title: typeof obj.title === 'string' ? obj.title : undefined,
    fileName: typeof obj.fileName === 'string' ? obj.fileName : undefined,
  };
}

function triggerLocalAudioDownload(audio: LocalPodcastAudio, fallbackTitle = 'kotostream-anki-booster-72h'): string {
  const isOgg = audio.codec === 'opus' || /ogg|opus/i.test(audio.mimeType);
  const ext = isOgg ? 'ogg' : 'wav';
  const safeBase = (audio.fileName || audio.title || fallbackTitle)
    .toLowerCase()
    .replace(/\.(ogg|wav|opus)$/i, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'kotostream-anki-booster-72h';
  const fileName = audio.fileName && /\.(ogg|wav|opus)$/i.test(audio.fileName)
    ? audio.fileName
    : `${safeBase}-${new Date().toISOString().slice(0, 10)}.${ext}`;

  const bytes = base64ToUint8(audio.base64);
  if (!bytes || bytes.length === 0) {
    throw new Error('Audio payload was empty or malformed.');
  }
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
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

function parsePodcastFeedResponse(res: unknown): {
  feed: PodcastFeedInfo | null;
  signedIn: boolean;
  error?: string;
} {
  if (!res || typeof res !== 'object') {
    return { feed: null, signedIn: false };
  }
  const obj = res as Record<string, unknown>;
  const candidate =
    obj.feed && typeof obj.feed === 'object' ? (obj.feed as Record<string, unknown>) : obj;

  if (typeof candidate.rssUrl === 'string' && candidate.rssUrl.trim()) {
    const episodes = Array.isArray(candidate.episodes)
      ? (candidate.episodes as PodcastEpisodeSummary[])
      : [];
    return {
      feed: {
        token: typeof candidate.token === 'string' ? candidate.token : '',
        rssUrl: candidate.rssUrl.trim(),
        episodes,
      },
      signedIn: true,
    };
  }

  const rawErr = typeof obj.error === 'string' ? obj.error.trim() : '';
  if (
    obj.signedIn === false ||
    obj.requiresAuth === true ||
    /sign\s*in|unauth|not\s*signed|logged\s*out/i.test(rawErr)
  ) {
    return { feed: null, signedIn: false };
  }

  if (rawErr) {
    return { feed: null, signedIn: false, error: rawErr };
  }

  return { feed: null, signedIn: false };
}

function parsePodcastBoosterResponse(res: unknown): {
  episode?: PodcastEpisodeSummary;
  localOnly?: boolean;
  audio?: LocalPodcastAudio;
  title?: string;
  error?: string;
} {
  if (!res || typeof res !== 'object') {
    return { error: 'No response from KotoStream background service.' };
  }
  const obj = res as Record<string, unknown>;
  const episode =
    obj.episode && typeof obj.episode === 'object' && typeof (obj.episode as Record<string, unknown>).id === 'string'
      ? (obj.episode as PodcastEpisodeSummary)
      : undefined;
  const localOnly = Boolean(obj.localOnly);
  const audio = extractLocalPodcastAudio(obj.audio) ?? (localOnly ? extractLocalPodcastAudio(obj) : null) ?? undefined;
  const title = typeof obj.title === 'string' ? obj.title : audio?.title;
  const error = typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim() : undefined;
  return { episode, localOnly, audio, title, error };
}

const CODE_BADGE_STYLE: React.CSSProperties = {
  fontFamily: 'var(--ks-font-mono, ui-monospace, monospace)',
  fontSize: '11.5px',
  fontWeight: 600,
  padding: '1px 5px',
  borderRadius: '5px',
  background: 'var(--ks-surface-elevated)',
  border: '1px solid var(--ks-border-strong)',
  color: 'var(--ks-text)',
};

export const SettingsTab: React.FC<SettingsTabProps> = ({
  savedSettings,
  onSettingsSaved,
  onDirtyChange,
  onNotice,
}) => {
  const [draft, setDraft] = useState<AppSettings>(savedSettings);
  const [tagsInput, setTagsInput] = useState<string>(savedSettings.anki.tags.join(', '));
  const [showJimakuKey, setShowJimakuKey] = useState(false);
  const modelFieldReqSeqRef = React.useRef(0);
  const [ankiDecks, setAnkiDecks] = useState<string[]>([]);
  const [ankiModels, setAnkiModels] = useState<string[]>([]);
  const [ankiFields, setAnkiFields] = useState<string[]>([]);
  const [ankiStatus, setAnkiStatus] = useState<string>('');
  const [ankiStatusState, setAnkiStatusState] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [saving, setSaving] = useState(false);
  const [syncingAnki, setSyncingAnki] = useState(false);
  const [lastSyncSummary, setLastSyncSummary] = useState<AnkiSyncSummary | null>(null);
  const [syncError, setSyncError] = useState<string>('');
  const [outboxCount, setOutboxCount] = useState<number>(0);
  const [flushingOutbox, setFlushingOutbox] = useState(false);

  // Local Yomitan Dictionaries state
  const [yomitanDicts, setYomitanDicts] = useState<YomitanDictMeta[]>([]);
  const [yomitanLoading, setYomitanLoading] = useState(true);
  const [yomitanImporting, setYomitanImporting] = useState(false);
  const [yomitanImportName, setYomitanImportName] = useState('');
  const [yomitanProgress, setYomitanProgress] = useState(0);
  const [yomitanDragOver, setYomitanDragOver] = useState(false);
  const [yomitanStatus, setYomitanStatus] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [deletingDictId, setDeletingDictId] = useState<string | null>(null);
  const yomitanInputRef = useRef<HTMLInputElement | null>(null);

  // KotoCast & KotoFM Private Commute RSS state
  const [podcastFeed, setPodcastFeed] = useState<PodcastFeedInfo | null>(null);
  const [podcastLoading, setPodcastLoading] = useState(true);
  const [podcastError, setPodcastError] = useState('');
  const [copiedRssUrl, setCopiedRssUrl] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [buildingBooster, setBuildingBooster] = useState(false);
  const [boosterNotice, setBoosterNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [deletingEpisodeId, setDeletingEpisodeId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const loadYomitanDicts = useCallback(async () => {
    try {
      const dicts = await listYomitanDicts();
      setYomitanDicts(dicts);
    } catch {
      // Ignore if IndexedDB is unavailable
    } finally {
      setYomitanLoading(false);
    }
  }, []);

  const loadPodcastFeed = useCallback(async () => {
    setPodcastLoading(true);
    setPodcastError('');
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        setPodcastFeed(null);
        return;
      }
      const res = await chrome.runtime.sendMessage({
        type: 'PODCAST_GET_FEED',
      } satisfies ExtensionMessage);
      const parsed = parsePodcastFeedResponse(res);
      setPodcastFeed(parsed.feed);
      if (parsed.error) {
        setPodcastError(parsed.error);
      }
    } catch {
      setPodcastFeed(null);
    } finally {
      setPodcastLoading(false);
    }
  }, []);

  const refreshOutboxCount = useCallback(async () => {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        const res = await chrome.runtime.sendMessage({
          type: 'ANKI_GET_OUTBOX_COUNT',
        } satisfies ExtensionMessage);
        const parsed = parseOutboxCountResponse(res);
        if (parsed !== null) {
          setOutboxCount(parsed);
          return;
        }
      }
    } catch {
      // Fall back to direct IDB read if runtime messaging is unavailable
    }
    try {
      const count = await getAnkiOutboxCount();
      setOutboxCount(count);
    } catch {
      // Ignore if IndexedDB is unavailable
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
          const res = await chrome.runtime.sendMessage({
            type: 'ANKI_GET_OUTBOX_COUNT',
          } satisfies ExtensionMessage);
          const parsed = parseOutboxCountResponse(res);
          if (!cancelled && parsed !== null) {
            setOutboxCount(parsed);
          }
        }
      } catch {
        try {
          const count = await getAnkiOutboxCount();
          if (!cancelled) setOutboxCount(count);
        } catch {
          // Ignore outside extension context
        }
      }

      try {
        const savedSummary = await getLastAnkiSyncSummary();
        if (!cancelled && savedSummary) {
          setLastSyncSummary(savedSummary);
          if (savedSummary.error) {
            setSyncError(formatFriendlyAnkiError(savedSummary.error));
          }
        }
      } catch {
        // Ignore if IndexedDB is unavailable
      }
    })();

    void loadYomitanDicts();
    void loadPodcastFeed();

    const onStorageChange = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string
    ) => {
      if (areaName === 'local' && 'kotostream_convex_auth' in changes) {
        const prevToken = (changes.kotostream_convex_auth.oldValue as { sessionToken?: string } | undefined)
          ?.sessionToken;
        const nextToken = (changes.kotostream_convex_auth.newValue as { sessionToken?: string } | undefined)
          ?.sessionToken;
        if (prevToken !== nextToken) {
          void loadPodcastFeed();
        }
      }
    };
    const onRuntimeMessage = (msg: { type?: string }) => {
      if (msg?.type === 'CARDS_UPDATED') {
        void refreshOutboxCount();
      }
    };
    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener(onStorageChange);
    }
    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
    }

    return () => {
      cancelled = true;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
        chrome.storage.onChanged.removeListener(onStorageChange);
      }
      if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
        chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      }
    };
  }, [loadYomitanDicts, loadPodcastFeed, refreshOutboxCount]);

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(savedSettings),
    [draft, savedSettings]
  );
  const isDirtyRef = React.useRef(isDirty);
  isDirtyRef.current = isDirty;

  React.useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  // Keep draft synced when savedSettings reloads from storage, without clobbering unsaved edits
  React.useEffect(() => {
    if (isDirtyRef.current) return;
    setDraft(savedSettings);
    setTagsInput(savedSettings.anki.tags.join(', '));
  }, [savedSettings]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (draft.anki.enabled && (!draft.anki.deckName.trim() || !draft.anki.modelName.trim())) {
      onNotice('error', 'Target Deck and Note Type are required when auto-sending cards to AnkiConnect.');
      scrollToSection('ks-sec-anki');
      const missingId = !draft.anki.deckName.trim() ? 'ks-set-anki-deck' : 'ks-set-anki-model';
      document.getElementById(missingId)?.focus();
      return;
    }
    setSaving(true);
    try {
      const parsedTags = tagsInput
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const cleaned: AppSettings = {
        ...draft,
        overlay: {
          ...draft.overlay,
          fontSizePx: clampNumber(draft.overlay.fontSizePx, 16, 52, 28),
          bottomOffsetPx: clampNumber(draft.overlay.bottomOffsetPx, 16, 240, 68),
          backgroundOpacity: clampNumber(draft.overlay.backgroundOpacity, 0, 1, 0.78),
        },
        anki: {
          ...draft.anki,
          url: draft.anki.url.trim() || 'http://127.0.0.1:8765',
          deckName: draft.anki.deckName.trim(),
          modelName: draft.anki.modelName.trim(),
          tags: parsedTags,
          screenshotQuality: clampNumber(draft.anki.screenshotQuality, 0.3, 1, 0.82),
          matureIntervalDays: Math.round(clampNumber(draft.anki.matureIntervalDays, 1, 365, 21)),
          leechLapseThreshold: Math.round(clampNumber(draft.anki.leechLapseThreshold, 1, 20, 2)),
        },
      };
      await saveSettings(cleaned);
      setDraft(cleaned);
      setTagsInput(parsedTags.join(', '));
      onSettingsSaved(cleaned);
      onNotice('success', 'Settings saved! Changes apply immediately to active video tabs.');
    } catch {
      onNotice('error', 'Failed to save settings. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const applyFieldPreset = (preset: 'migaku' | 'basic') => {
    const nextModel = preset === 'migaku' ? 'Migaku Japanese' : 'Basic';
    if (preset === 'migaku') {
      setDraft((s) => ({
        ...s,
        anki: {
          ...s.anki,
          modelName: nextModel,
          fieldMapping: {
            targetWord: 'Target Word',
            reading: 'Reading',
            sentence: 'Sentence',
            translation: 'Translation',
            definitions: 'Definitions',
            image: 'Image',
            sentenceAudio: 'Sentence Audio',
            notes: 'Notes',
            source: '',
          },
        },
      }));
    } else {
      setDraft((s) => ({
        ...s,
        anki: {
          ...s.anki,
          modelName: nextModel,
          fieldMapping: {
            targetWord: 'Front',
            reading: '',
            sentence: 'Front',
            translation: 'Back',
            definitions: 'Back',
            image: 'Back',
            sentenceAudio: 'Back',
            notes: 'Back',
            source: '',
          },
        },
      }));
    }
    const fieldSeq = ++modelFieldReqSeqRef.current;
    if (ankiModels.includes(nextModel)) {
      void getAnkiModelFields(nextModel, draft.anki.url)
        .then((fields) => {
          if (fieldSeq === modelFieldReqSeqRef.current) {
            setAnkiFields(fields);
          }
        })
        .catch(() => {});
    } else if (ankiFields.length > 0) {
      setAnkiFields([]);
    }
  };

  const handleTestAnki = async () => {
    const fieldSeq = ++modelFieldReqSeqRef.current;
    setAnkiStatusState('loading');
    setAnkiStatus('Connecting…');
    try {
      const version = await testAnkiConnection(draft.anki.url);
      const [decks, models] = await Promise.all([
        getAnkiDecks(draft.anki.url),
        getAnkiModels(draft.anki.url),
      ]);
      setAnkiDecks(decks);
      setAnkiModels(models);

      const hasModel = models.includes(draft.anki.modelName);
      if (hasModel) {
        const fields = await getAnkiModelFields(draft.anki.modelName, draft.anki.url);
        if (fieldSeq === modelFieldReqSeqRef.current) {
          setAnkiFields(fields);
        }
        setAnkiStatusState('success');
        setAnkiStatus(`Connected (AnkiConnect v${version}) — ${decks.length} decks, ${models.length} note types.`);
      } else {
        if (fieldSeq === modelFieldReqSeqRef.current) {
          setAnkiFields([]);
        }
        setAnkiStatusState('success');
        setAnkiStatus(
          `Connected (AnkiConnect v${version}) — ${decks.length} decks, ${models.length} note types. Select an existing Note Type below to load its fields.`
        );
      }
      onNotice('success', `Connected to AnkiConnect v${version}!`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAnkiStatusState('error');
      setAnkiStatus(`Failed: ${msg}. Make sure Anki is open with AnkiConnect (code 2055492159) installed.`);
      onNotice('error', `AnkiConnect error: ${msg}`);
    }
  };

  const handleModelChange = async (modelName: string) => {
    const fieldSeq = ++modelFieldReqSeqRef.current;
    setDraft((s) => ({ ...s, anki: { ...s.anki, modelName } }));
    try {
      const fields = await getAnkiModelFields(modelName, draft.anki.url);
      if (fieldSeq === modelFieldReqSeqRef.current) {
        setAnkiFields(fields);
      }
    } catch {
      // Ignore if Anki isn't currently connected
    }
  };

  const handleSyncNowWithAnki = async () => {
    if (syncingAnki) return;
    setSyncingAnki(true);
    setSyncError('');
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        const msg = 'Extension runtime is unavailable in this context.';
        setSyncError(msg);
        onNotice('error', msg);
        return;
      }
      const res = await chrome.runtime.sendMessage({
        type: 'ANKI_SYNC_NOW',
      } satisfies ExtensionMessage);
      const { summary, error } = parseSyncResponse(res);
      if (summary) {
        setLastSyncSummary(summary);
      }
      if (error) {
        const friendly = formatFriendlyAnkiError(error);
        setSyncError(friendly);
        onNotice('error', friendly);
      } else if (summary) {
        onNotice(
          'success',
          `Anki sync complete: ${summary.graduatedKnown} Known, ${summary.markedLearning} Learning, ${summary.leechesDetected} leeches, ${summary.flushedOutbox} outbox flushed.`
        );
      }
      await refreshOutboxCount();
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const friendly = formatFriendlyAnkiError(raw);
      setSyncError(friendly);
      onNotice('error', friendly);
    } finally {
      setSyncingAnki(false);
    }
  };

  const handleFlushOutbox = async () => {
    if (flushingOutbox || outboxCount <= 0) return;
    setFlushingOutbox(true);
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        onNotice('error', 'Extension runtime is unavailable in this context.');
        return;
      }
      const res = await chrome.runtime.sendMessage({
        type: 'ANKI_FLUSH_OUTBOX',
      } satisfies ExtensionMessage);
      const { flushed, remaining, errors } = parseFlushResponse(res);
      if (typeof remaining === 'number') {
        setOutboxCount(Math.max(0, remaining));
      } else {
        await refreshOutboxCount();
      }
      if (flushed > 0 && errors.length === 0) {
        onNotice('success', `Flushed ${flushed} queued card${flushed === 1 ? '' : 's'} to Anki!`);
      } else if (flushed > 0 && errors.length > 0) {
        onNotice(
          'error',
          `Flushed ${flushed} card${flushed === 1 ? '' : 's'}, ${remaining ?? 'some'} still queued: ${formatFriendlyAnkiError(errors[0])}`
        );
      } else if (errors.length > 0) {
        onNotice('error', formatFriendlyAnkiError(errors[0]));
      } else {
        onNotice('success', 'Anki outbox is empty.');
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      onNotice('error', formatFriendlyAnkiError(raw));
    } finally {
      setFlushingOutbox(false);
    }
  };

  const handleImportYomitanFile = async (file: File) => {
    if (yomitanImporting) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      const msg = 'Please select a valid Yomitan/Yomichan .zip dictionary archive.';
      setYomitanStatus({ type: 'error', text: msg });
      onNotice('error', msg);
      return;
    }

    setYomitanImporting(true);
    setYomitanImportName(file.name);
    setYomitanProgress(0);
    setYomitanStatus(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const imported = await importYomitanZip(bytes, (pct) => {
        setYomitanProgress(pct);
      });
      await loadYomitanDicts();
      const msg = `Imported ${imported.title} (${imported.entryCount.toLocaleString()} entries)`;
      setYomitanStatus({ type: 'success', text: msg });
      onNotice('success', msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to import Yomitan dictionary archive.';
      setYomitanStatus({ type: 'error', text: msg });
      onNotice('error', msg);
    } finally {
      setYomitanImporting(false);
      setYomitanImportName('');
      if (yomitanInputRef.current) {
        yomitanInputRef.current.value = '';
      }
    }
  };

  const handleDeleteYomitanDict = async (dict: YomitanDictMeta) => {
    if (deletingDictId || yomitanImporting) return;
    setDeletingDictId(dict.id);
    setYomitanStatus(null);
    try {
      await deleteYomitanDict(dict.id);
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        await chrome.runtime
          .sendMessage({
            type: 'YOMITAN_DELETE_DICT',
            dictId: dict.id,
          } satisfies ExtensionMessage)
          .catch(() => {});
      }
      await loadYomitanDicts();
      const msg = `Deleted dictionary "${dict.title}".`;
      setYomitanStatus({ type: 'success', text: msg });
      onNotice('success', msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete dictionary.';
      setYomitanStatus({ type: 'error', text: msg });
      onNotice('error', msg);
    } finally {
      setDeletingDictId(null);
    }
  };

  const handleCopyRssUrl = async () => {
    if (!podcastFeed?.rssUrl) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(podcastFeed.rssUrl);
      } else {
        const ta = document.createElement('textarea');
        ta.value = podcastFeed.rssUrl;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedRssUrl(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedRssUrl(false);
      }, 2200);
      onNotice('success', 'Copied private KotoFM RSS URL to clipboard!');
    } catch {
      onNotice('error', 'Could not copy to clipboard — select the RSS URL field and copy manually.');
    }
  };

  const handleRotateRssToken = async () => {
    if (rotatingToken) return;
    setRotatingToken(true);
    setPodcastError('');
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        onNotice('error', 'Extension runtime is unavailable in this context.');
        return;
      }
      const res = await chrome.runtime.sendMessage({
        type: 'PODCAST_ROTATE_TOKEN',
      } satisfies ExtensionMessage);
      const parsed = parsePodcastFeedResponse(res);
      if (parsed.feed) {
        setPodcastFeed((prev) => ({
          token: parsed.feed!.token,
          rssUrl: parsed.feed!.rssUrl,
          episodes: parsed.feed!.episodes.length > 0 ? parsed.feed!.episodes : (prev?.episodes ?? []),
        }));
        setCopiedRssUrl(false);
        onNotice('success', 'Rotated private RSS token — previous feed links have been invalidated.');
      } else {
        const msg = parsed.error || 'Failed to rotate RSS feed token.';
        setPodcastError(msg);
        onNotice('error', msg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to rotate RSS feed token.';
      setPodcastError(msg);
      onNotice('error', msg);
    } finally {
      setRotatingToken(false);
    }
  };

  const handleBuildAnkiBooster = async () => {
    if (buildingBooster) return;
    setBuildingBooster(true);
    setBoosterNotice(null);
    setPodcastError('');
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        const msg = 'Extension runtime is unavailable in this context.';
        setBoosterNotice({ type: 'error', text: msg });
        onNotice('error', msg);
        return;
      }
      const res = await chrome.runtime.sendMessage({
        type: 'PODCAST_PUBLISH_ANKI_BOOSTER',
        hoursBack: 72,
      } satisfies ExtensionMessage);
      const parsed = parsePodcastBoosterResponse(res);
      if (parsed.episode) {
        setPodcastFeed((prev) => {
          if (!prev) return prev;
          const remaining = prev.episodes.filter((e) => e.id !== parsed.episode!.id);
          return { ...prev, episodes: [parsed.episode!, ...remaining] };
        });
        await loadPodcastFeed();
        const msg = `Published "${parsed.episode.title}" (${formatEpisodeDuration(parsed.episode.durationSec)} · ${parsed.episode.lineCount} lines) to KotoFM RSS!`;
        setBoosterNotice({ type: 'success', text: msg });
        onNotice('success', msg);
      } else if (parsed.localOnly && parsed.audio) {
        const fileName = triggerLocalAudioDownload(parsed.audio, parsed.title);
        const durLabel =
          typeof parsed.audio.durationSec === 'number'
            ? ` (${formatEpisodeDuration(parsed.audio.durationSec)})`
            : '';
        const msg = `Downloaded Anki Booster Mix${durLabel} as ${fileName}.`;
        setBoosterNotice({ type: 'success', text: msg });
        onNotice('success', msg);
      } else {
        const msg =
          parsed.error ||
          'No mined sentence audio clips found in the last 72 hours. Mine a few cards with audio enabled first!';
        setBoosterNotice({ type: 'error', text: msg });
        onNotice('error', msg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to build Anki Booster Mix.';
      setBoosterNotice({ type: 'error', text: msg });
      onNotice('error', msg);
    } finally {
      setBuildingBooster(false);
    }
  };

  const handleDeletePodcastEpisode = async (ep: PodcastEpisodeSummary) => {
    if (deletingEpisodeId) return;
    setDeletingEpisodeId(ep.id);
    setPodcastError('');
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        onNotice('error', 'Extension runtime is unavailable in this context.');
        return;
      }
      const res = (await chrome.runtime.sendMessage({
        type: 'PODCAST_DELETE_EPISODE',
        episodeId: ep.id,
      } satisfies ExtensionMessage)) as { ok?: boolean; deleted?: boolean; error?: string } | undefined;

      if (res?.error) {
        setPodcastError(res.error);
        onNotice('error', res.error);
        return;
      }
      if (res?.deleted === false) {
        const msg = 'Episode could not be deleted (it may already have been removed).';
        setPodcastError(msg);
        onNotice('error', msg);
        await loadPodcastFeed();
        return;
      }
      setPodcastFeed((prev) =>
        prev ? { ...prev, episodes: prev.episodes.filter((item) => item.id !== ep.id) } : prev
      );
      onNotice('success', `Deleted episode "${ep.title}".`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete podcast episode.';
      setPodcastError(msg);
      onNotice('error', msg);
    } finally {
      setDeletingEpisodeId(null);
    }
  };

  const settingsPreviewFields = useMemo(
    () =>
      buildAnkiFieldPreview(
        {
          word: '約束',
          surfaceWord: '約束',
          reading: 'やくそく',
          meaning: 'promise; agreement; appointment',
          sentence: '絶対にあの約束を守ってみせるから、信じてほしい。',
          translation: 'I will definitely keep that promise, so please believe me.',
          notes: '～てみせる = show that one will do something',
          sourceTitle: 'Amazon Prime Video — Episode 4',
          screenshotDataUrl: draft.anki.includeScreenshot ? SAMPLE_PREVIEW_SHOT : undefined,
          audioBase64: draft.anki.includeAudio ? 'demo' : undefined,
        },
        draft.anki
      ),
    [draft.anki]
  );

  const scrollToSection = (id: string) => {
    const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 'auto'
      : 'smooth';
    document.getElementById(id)?.scrollIntoView({ behavior, block: 'start' });
  };

  return (
    <>
      <nav className="settings-jump-nav" aria-label="Settings sections">
        <button type="button" className="jump-pill" onClick={() => scrollToSection('ks-sec-account')}>
          Account
        </button>
        <button type="button" className="jump-pill" onClick={() => scrollToSection('ks-sec-apis')}>
          APIs &amp; Speech-to-Text
        </button>
        <button type="button" className="jump-pill" onClick={() => scrollToSection('ks-sec-overlay')}>
          Subtitle Overlay
        </button>
        <button type="button" className="jump-pill" onClick={() => scrollToSection('ks-sec-creator')}>
          Card Creator &amp; Translation
        </button>
        <button type="button" className="jump-pill" onClick={() => scrollToSection('ks-sec-anki')}>
          AnkiConnect &amp; Field Mapping
        </button>
        <button type="button" className="jump-pill" onClick={() => scrollToSection('ks-sec-yomitan')}>
          Yomitan Dictionaries
        </button>
        <button type="button" className="jump-pill" onClick={() => scrollToSection('ks-sec-kotofm')}>
          KotoCast &amp; KotoFM RSS
        </button>
        <button type="button" className="jump-pill" onClick={() => scrollToSection('ks-sec-shortcuts')}>
          Keyboard Shortcuts
        </button>
      </nav>

      <AccountSection onNotice={onNotice} />

      <form onSubmit={handleSave}>

      {/* OpenRouter STT & API Keys */}
      <div className="panel" id="ks-sec-apis">
        <h2>OpenRouter Speech-to-Text &amp; API Keys</h2>
        <p className="panel-desc">
          Transcribes streaming audio into Japanese subtitles via OpenRouter.
          Whisper Large v3 Turbo is routed to Groq for ~250ms latency; MAI-Transcribe 2 &amp; Scribe v2 add native 2-speaker diarization.
        </p>

        <div className="grid-2">
          <div className="field">
            <label htmlFor="ks-set-jimaku-key">Jimaku.cc API Key (for Anime/Drama Subtitles)</label>
            <div className="input-with-toggle">
              <input
                id="ks-set-jimaku-key"
                type={showJimakuKey ? 'text' : 'password'}
                placeholder="Free key from jimaku.cc/account"
                value={draft.subtitles.jimakuApiKey}
                onChange={(e) =>
                  setDraft((s) => ({ ...s, subtitles: { ...s.subtitles, jimakuApiKey: e.target.value } }))
                }
              />
              <button
                type="button"
                className="input-toggle-btn"
                onClick={() => setShowJimakuKey((v) => !v)}
                aria-label={showJimakuKey ? 'Hide Jimaku API key' : 'Show Jimaku API key'}
                aria-pressed={showJimakuKey}
              >
                {showJimakuKey ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
              </button>
            </div>
          </div>

          <div className="field field-span-2">
            <label htmlFor="ks-set-context-prompt">Context Prompt (optional show/character names)</label>
            <input
              id="ks-set-context-prompt"
              type="text"
              placeholder="e.g. 呪術廻戦、虎杖悠仁、五条悟"
              value={draft.stt.contextPrompt}
              onChange={(e) =>
                setDraft((s) => ({ ...s, stt: { ...s.stt, contextPrompt: e.target.value } }))
              }
            />
          </div>
        </div>

        <div className="checkbox-grid">
          <label className="checkbox-row">
            <input
              id="ks-set-share-kotomesh"
              type="checkbox"
              checked={draft.subtitles.shareKotoMesh ?? true}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  subtitles: { ...s.subtitles, shareKotoMesh: e.target.checked },
                }))
              }
            />
            <span>
              <strong>KotoMesh Commons</strong> — auto-load &amp; contribute community AI-STT transcripts and acoustic sync offsets (strictly AI transcripts only; never shares DRM/Netflix tracks)
            </span>
          </label>
        </div>
      </div>

      {/* Overlay Preferences */}
      <div className="panel" id="ks-sec-overlay">
        <h2>Subtitle Overlay &amp; Reading Preferences</h2>
        <p className="panel-desc">Customize how interactive Japanese subtitles look and behave on video players.</p>

        <div className="settings-sub-preview" role="region" aria-label="Live subtitle style preview">
          <div className="settings-sub-preview-label">
            <span>Live Overlay Preview</span>
            <span>{draft.overlay.fontSizePx}px · {Math.round(draft.overlay.backgroundOpacity * 100)}% backdrop · {draft.overlay.bottomOffsetPx}px offset</span>
          </div>
          <div
            className={`settings-sub-preview-box ${draft.overlay.backgroundOpacity <= 0.02 ? 'ks-transparent-bg' : ''}`}
            style={{
              fontSize: `${Math.min(52, Math.max(16, draft.overlay.fontSizePx))}px`,
              background: `rgba(7, 9, 14, ${draft.overlay.backgroundOpacity})`,
            }}
          >
            {PREVIEW_TOKENS.map((tok, i) => {
              const showFuri =
                tok.isKanji &&
                (draft.overlay.furiganaMode === 'all' ||
                  (draft.overlay.furiganaMode === 'unknown_and_learning' && tok.status !== 'known'));
              const underlineClass =
                tok.status === 'unknown' && draft.overlay.highlightUnknown
                  ? 'status-unknown'
                  : tok.status === 'learning' && draft.overlay.highlightLearning
                    ? 'status-learning'
                    : 'status-known';
              return (
                <span key={i} className={`pg-token ${underlineClass}`}>
                  {showFuri ? (
                    <ruby>
                      {tok.surface}
                      <rt>{tok.reading}</rt>
                    </ruby>
                  ) : (
                    tok.surface
                  )}
                </span>
              );
            })}
          </div>
        </div>

        <div className="grid-2">
          <div className="field field-span-2">
            <label htmlFor="ks-set-target-language">Target Immersion Language</label>
            <select
              id="ks-set-target-language"
              value={draft.targetLanguage ?? 'ja'}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  targetLanguage: e.target.value as TargetLanguage,
                }))
              }
            >
              <option value="ja">Japanese (日本語) — Full MeCab + MWE + Furigana</option>
              <option value="ko">Korean (한국어) — Hangul Particle Tokenizer</option>
              <option value="zh">Mandarin Chinese (中文) — Hanzi Word Segmenter</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="ks-set-furigana-mode">Furigana Mode</label>
            <select
              id="ks-set-furigana-mode"
              value={draft.overlay.furiganaMode}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: {
                    ...s.overlay,
                    furiganaMode: e.target.value as AppSettings['overlay']['furiganaMode'],
                  },
                }))
              }
            >
              <option value="unknown_and_learning">Smart (Unknown &amp; Learning only)</option>
              <option value="all">Always show Furigana</option>
              <option value="off">Off</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="ks-set-font-size">
              <span>Subtitle Font Size</span>
              <span className="range-val">{draft.overlay.fontSizePx}px</span>
            </label>
            <div className="range-row">
              <input
                id="ks-set-font-size"
                type="range"
                className="range-slider"
                min={16}
                max={52}
                step={1}
                value={draft.overlay.fontSizePx}
                aria-valuetext={`${draft.overlay.fontSizePx} pixels`}
                onChange={(e) =>
                  setDraft((s) => ({
                    ...s,
                    overlay: { ...s.overlay, fontSizePx: Number(e.target.value) },
                  }))
                }
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="ks-set-bottom-offset">
              <span>Bottom Offset</span>
              <span className="range-val">{draft.overlay.bottomOffsetPx}px</span>
            </label>
            <div className="range-row">
              <input
                id="ks-set-bottom-offset"
                type="range"
                className="range-slider"
                min={16}
                max={240}
                step={2}
                value={draft.overlay.bottomOffsetPx}
                aria-valuetext={`${draft.overlay.bottomOffsetPx} pixels`}
                onChange={(e) =>
                  setDraft((s) => ({
                    ...s,
                    overlay: { ...s.overlay, bottomOffsetPx: Number(e.target.value) },
                  }))
                }
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="ks-set-bg-opacity">
              <span>Background Opacity</span>
              <span className="range-val">{Math.round(draft.overlay.backgroundOpacity * 100)}%</span>
            </label>
            <div className="range-row">
              <input
                id="ks-set-bg-opacity"
                type="range"
                className="range-slider"
                min={0}
                max={1}
                step={0.02}
                value={draft.overlay.backgroundOpacity}
                aria-valuetext={`${Math.round(draft.overlay.backgroundOpacity * 100)}%`}
                onChange={(e) =>
                  setDraft((s) => ({
                    ...s,
                    overlay: { ...s.overlay, backgroundOpacity: Number(e.target.value) },
                  }))
                }
              />
            </div>
          </div>
        </div>

        <div className="checkbox-grid">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => setDraft((s) => ({ ...s, enabled: e.target.checked }))}
            />
            <span><strong>Extension enabled</strong> (show overlay on video pages)</span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.overlay.autoPauseOnHover}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: { ...s.overlay, autoPauseOnHover: e.target.checked },
                }))
              }
            />
            <span>Auto-pause video when hovering a word</span>
          </label>

          <label className={`checkbox-row ${!draft.overlay.autoPauseOnHover ? 'disabled' : ''}`}>
            <input
              type="checkbox"
              disabled={!draft.overlay.autoPauseOnHover}
              checked={draft.overlay.autoResumeOnLeave}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: { ...s.overlay, autoResumeOnLeave: e.target.checked },
                }))
              }
            />
            <span>Auto-resume when leaving popover</span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.overlay.highlightUnknown}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: { ...s.overlay, highlightUnknown: e.target.checked },
                }))
              }
            />
            <span>Underline unknown words (solid coral)</span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.overlay.highlightLearning}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: { ...s.overlay, highlightLearning: e.target.checked },
                }))
              }
            />
            <span>Underline learning words (dashed amber)</span>
          </label>
        </div>

        <div className="subsection-heading">Adaptive Subtitles &amp; Mining Radar</div>
        <div
          className="checkbox-grid"
          style={{ marginTop: 0, paddingTop: 0, borderTop: 'none' }}
        >
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.overlay.fadeKnownLines}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: { ...s.overlay, fadeKnownLines: e.target.checked },
                }))
              }
            />
            <span>
              <strong>Disappearing Subtitles</strong> — softly fade lines where every word is Known; hover to reveal
            </span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.overlay.highlightOneTarget}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: { ...s.overlay, highlightOneTarget: e.target.checked },
                }))
              }
            />
            <span>
              <strong>Highlight 1T Lines</strong> — subtly mark single-unknown target words for{' '}
              <kbd
                style={{
                  fontFamily: 'inherit',
                  fontSize: '11px',
                  fontWeight: 700,
                  padding: '1px 5px',
                  borderRadius: '5px',
                  background: 'var(--ks-surface-elevated)',
                  border: '1px solid var(--ks-border-strong)',
                  color: 'var(--ks-text)',
                }}
              >
                M
              </kbd>{' '}
              Ghost-Mining
            </span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.overlay.highlightAnkiLeeches}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: { ...s.overlay, highlightAnkiLeeches: e.target.checked },
                }))
              }
            />
            <span>
              <strong>Anki Leech Radar</strong> — highlight words that recently lapsed in Anki
            </span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={Boolean(draft.overlay.showBrowseRadar)}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: { ...s.overlay, showBrowseRadar: e.target.checked },
                }))
              }
            />
            <span>
              <strong>Netflix &amp; YouTube Browse Radar</strong> — stamp live{' '}
              <code style={CODE_BADGE_STYLE}>% Known · 1T</code> pills onto browse grid thumbnails
            </span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={Boolean(draft.overlay.monolingualGlossDefault)}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  overlay: { ...s.overlay, monolingualGlossDefault: e.target.checked },
                }))
              }
            />
            <span>
              <strong>
                Default Popover to <code style={CODE_BADGE_STYLE}>i+0</code> Japanese-Only Glosses
              </strong>{' '}
              — toggle <code style={CODE_BADGE_STYLE}>EN | JP</code> anytime in popover
            </span>
          </label>
        </div>
      </div>

      {/* Card Creator, Screenshots & Translation */}
      <div className="panel" id="ks-sec-creator">
        <h2>Migaku-Style Card Creator, Screenshots &amp; Translation</h2>
        <p className="panel-desc">
          Configure how cards are built, translated, and screenshotted (clean video-only crop, WebP/JPEG) when you mine a sentence.
        </p>

        <div className="grid-2">
          <div className="field">
            <label htmlFor="ks-set-card-type">Default Card Type</label>
            <select
              id="ks-set-card-type"
              value={draft.anki.cardType}
              onChange={(e) =>
                setDraft((s) => ({ ...s, anki: { ...s.anki, cardType: e.target.value as CardType } }))
              }
            >
              <option value="sentence">Sentence Card (Migaku default)</option>
              <option value="word">Word Card</option>
              <option value="audio_sentence">Audio Sentence Card</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="ks-set-furigana-syntax">Furigana Syntax in Anki</label>
            <select
              id="ks-set-furigana-syntax"
              value={draft.anki.furiganaFormat}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  anki: { ...s.anki, furiganaFormat: e.target.value as FuriganaFormat },
                }))
              }
            >
              <option value="ruby_html">HTML Ruby (&lt;ruby&gt;約束&lt;rt&gt;やくそく&lt;/rt&gt;&lt;/ruby&gt;)</option>
              <option value="migaku_brackets">Migaku Brackets (約束[やくそく])</option>
              <option value="none">Plain Kanji Only</option>
            </select>
          </div>

          <div className={`field ${!draft.anki.autoTranslate ? 'field-dim' : ''}`}>
            <label htmlFor="ks-set-trans-provider">
              <span>Sentence Translation Engine</span>
              {!draft.anki.autoTranslate && <span className="field-hint">Auto-translate is off</span>}
            </label>
            <select
              id="ks-set-trans-provider"
              disabled={!draft.anki.autoTranslate}
              value={draft.anki.translationProvider}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  anki: { ...s.anki, translationProvider: e.target.value as TranslationProvider },
                }))
              }
            >
              <option value="openrouter">OpenRouter AI (Context-aware — falls back to Google if no key)</option>
              <option value="google_free">Free Google Translate (No API key needed)</option>
              <option value="off">Off</option>
            </select>
          </div>
        </div>

        <div className="checkbox-grid">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.anki.openPreviewBeforeSaving}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  anki: { ...s.anki, openPreviewBeforeSaving: e.target.checked },
                }))
              }
            />
            <span>Open Card Creator preview before saving (recommended)</span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.anki.autoTranslate}
              onChange={(e) =>
                setDraft((s) => ({ ...s, anki: { ...s.anki, autoTranslate: e.target.checked } }))
              }
            />
            <span>Auto-translate mined sentences</span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.anki.highlightTargetInSentence}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  anki: { ...s.anki, highlightTargetInSentence: e.target.checked },
                }))
              }
            />
            <span>Bold/highlight target word in sentence</span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.anki.includeScreenshot}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  anki: { ...s.anki, includeScreenshot: e.target.checked },
                }))
              }
            />
            <span>Capture clean video screenshot</span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.anki.includeAudio}
              onChange={(e) =>
                setDraft((s) => ({ ...s, anki: { ...s.anki, includeAudio: e.target.checked } }))
              }
            />
            <span>Capture sentence audio clip (48 kHz stereo WAV)</span>
          </label>
        </div>

        <details className="advanced-section">
          <summary className="advanced-summary">
            <span>Advanced Screenshot, Language &amp; Tag Options</span>
            <ChevronDownIcon size={15} className="advanced-chevron" />
          </summary>
          <div className="advanced-body">
            <div className="grid-2">
              <div className={`field ${!draft.anki.autoTranslate ? 'field-dim' : ''}`}>
                <label htmlFor="ks-set-trans-lang">
                  <span>Translation Target Language</span>
                  {!draft.anki.autoTranslate && <span className="field-hint">Auto-translate is off</span>}
                </label>
                <input
                  id="ks-set-trans-lang"
                  type="text"
                  disabled={!draft.anki.autoTranslate}
                  value={draft.anki.translationTargetLang}
                  placeholder="en"
                  onChange={(e) =>
                    setDraft((s) => ({
                      ...s,
                      anki: { ...s.anki, translationTargetLang: e.target.value },
                    }))
                  }
                />
              </div>

              <div className={`field ${!draft.anki.includeScreenshot ? 'field-dim' : ''}`}>
                <label htmlFor="ks-set-shot-format">
                  <span>Screenshot Format (Migaku-style clean video crop)</span>
                  {!draft.anki.includeScreenshot && <span className="field-hint">Screenshots off</span>}
                </label>
                <select
                  id="ks-set-shot-format"
                  disabled={!draft.anki.includeScreenshot}
                  value={draft.anki.screenshotFormat}
                  onChange={(e) =>
                    setDraft((s) => ({
                      ...s,
                      anki: { ...s.anki, screenshotFormat: e.target.value as ScreenshotFormat },
                    }))
                  }
                >
                  <option value="webp">WebP (Migaku default — crisp &amp; tiny)</option>
                  <option value="jpeg">JPEG</option>
                  <option value="png">PNG (Lossless)</option>
                </select>
              </div>

              <div className={`field ${!draft.anki.includeScreenshot ? 'field-dim' : ''}`}>
                <label htmlFor="ks-set-shot-height">Screenshot Max Height (px)</label>
                <select
                  id="ks-set-shot-height"
                  disabled={!draft.anki.includeScreenshot}
                  value={draft.anki.screenshotMaxHeight}
                  onChange={(e) =>
                    setDraft((s) => ({
                      ...s,
                      anki: { ...s.anki, screenshotMaxHeight: Number(e.target.value) },
                    }))
                  }
                >
                  <option value={360}>360p (Compact)</option>
                  <option value={480}>480p (Migaku recommended)</option>
                  <option value={720}>720p (HD)</option>
                  <option value={0}>Original Resolution</option>
                </select>
              </div>

              <div className={`field ${!draft.anki.includeScreenshot ? 'field-dim' : ''}`}>
                <label htmlFor="ks-set-shot-quality">
                  <span>Screenshot Quality</span>
                  <span className="range-val">{Math.round(draft.anki.screenshotQuality * 100)}%</span>
                </label>
                <div className="range-row">
                  <input
                    id="ks-set-shot-quality"
                    type="range"
                    className="range-slider"
                    disabled={!draft.anki.includeScreenshot}
                    min={0.3}
                    max={1}
                    step={0.02}
                    value={draft.anki.screenshotQuality}
                    aria-valuetext={`${Math.round(draft.anki.screenshotQuality * 100)}%`}
                    onChange={(e) =>
                      setDraft((s) => ({
                        ...s,
                        anki: { ...s.anki, screenshotQuality: Number(e.target.value) },
                      }))
                    }
                  />
                </div>
              </div>

              <div className="field">
                <label htmlFor="ks-set-card-tags">Card Tags (comma-separated)</label>
                <input
                  id="ks-set-card-tags"
                  type="text"
                  value={tagsInput}
                  placeholder="kotostream, prime-video"
                  onChange={(e) => {
                    const raw = e.target.value;
                    setTagsInput(raw);
                    setDraft((s) => ({
                      ...s,
                      anki: {
                        ...s.anki,
                        tags: raw
                          .split(',')
                          .map((t) => t.trim())
                          .filter(Boolean),
                      },
                    }));
                  }}
                />
              </div>
            </div>

            <div className="row spaced">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.anki.allowDuplicate}
                  onChange={(e) =>
                    setDraft((s) => ({ ...s, anki: { ...s.anki, allowDuplicate: e.target.checked } }))
                  }
                />
                Allow duplicate Anki notes
              </label>
            </div>
          </div>
        </details>
      </div>

      {/* AnkiConnect & Field Mapping */}
      <div className="panel" id="ks-sec-anki">
        <div className="row between mb-sm">
          <div>
            <h2>AnkiConnect &amp; Migaku Field Mapping</h2>
            <p className="panel-desc no-margin">
              Map KotoStream fields to your Anki Note Type (supports Migaku Japanese, Lapis, Kaishi, or Basic).
            </p>
          </div>
          <div className="row tight">
            <button type="button" className="btn btn-sm" onClick={() => applyFieldPreset('migaku')}>
              Migaku Preset
            </button>
            <button type="button" className="btn btn-sm" onClick={() => applyFieldPreset('basic')}>
              Basic Preset
            </button>
          </div>
        </div>

        <div className="row mb-md">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.anki.enabled}
              onChange={(e) =>
                setDraft((s) => ({ ...s, anki: { ...s.anki, enabled: e.target.checked } }))
              }
            />
            Auto-send mined cards to AnkiConnect
          </label>

          <button
            type="button"
            className="btn btn-sm"
            disabled={ankiStatusState === 'loading'}
            onClick={() => void handleTestAnki()}
          >
            {ankiStatusState === 'loading' ? 'Connecting…' : 'Test Connection & Load Decks'}
          </button>
          {ankiStatus && (
            <span
              className={`status-note ${ankiStatusState}`}
              role={ankiStatusState === 'error' ? 'alert' : 'status'}
            >
              {ankiStatus}
            </span>
          )}
        </div>

        {draft.anki.enabled && (!draft.anki.deckName.trim() || !draft.anki.modelName.trim()) && (
          <div className="inline-notice error mb-md" role="alert">
            Target Deck and Note Type are required when auto-sending cards to AnkiConnect.
          </div>
        )}

        <div className="grid-3">
          <div className="field">
            <label htmlFor="ks-set-anki-url">AnkiConnect URL</label>
            <input
              id="ks-set-anki-url"
              type="text"
              value={draft.anki.url}
              onChange={(e) => setDraft((s) => ({ ...s, anki: { ...s.anki, url: e.target.value } }))}
            />
          </div>

          <div className="field">
            <label htmlFor="ks-set-anki-deck">Target Deck</label>
            {ankiDecks.length > 0 ? (
              <select
                id="ks-set-anki-deck"
                value={draft.anki.deckName}
                onChange={(e) =>
                  setDraft((s) => ({ ...s, anki: { ...s.anki, deckName: e.target.value } }))
                }
              >
                {!draft.anki.deckName && <option value="">Select a deck…</option>}
                {draft.anki.deckName && !ankiDecks.includes(draft.anki.deckName) && (
                  <option value={draft.anki.deckName}>{draft.anki.deckName} (not found in Anki)</option>
                )}
                {ankiDecks.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            ) : (
              <input
                id="ks-set-anki-deck"
                type="text"
                value={draft.anki.deckName}
                onChange={(e) =>
                  setDraft((s) => ({ ...s, anki: { ...s.anki, deckName: e.target.value } }))
                }
              />
            )}
          </div>

          <div className="field">
            <label htmlFor="ks-set-anki-model">Note Type (Model)</label>
            {ankiModels.length > 0 ? (
              <select
                id="ks-set-anki-model"
                value={draft.anki.modelName}
                onChange={(e) => void handleModelChange(e.target.value)}
              >
                {!draft.anki.modelName && <option value="">Select a note type…</option>}
                {draft.anki.modelName && !ankiModels.includes(draft.anki.modelName) && (
                  <option value={draft.anki.modelName}>{draft.anki.modelName} (not found in Anki)</option>
                )}
                {ankiModels.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            ) : (
              <input
                id="ks-set-anki-model"
                type="text"
                value={draft.anki.modelName}
                onChange={(e) =>
                  setDraft((s) => ({ ...s, anki: { ...s.anki, modelName: e.target.value } }))
                }
              />
            )}
          </div>
        </div>

        <div className="subsection-heading">Two-Way Sync &amp; Ghost-Mining</div>

        <div
          className="checkbox-grid"
          style={{ marginTop: 0, paddingTop: 0, borderTop: 'none' }}
        >
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.anki.autoUpgradeDuplicates}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  anki: { ...s.anki, autoUpgradeDuplicates: e.target.checked },
                }))
              }
            />
            <span>
              <strong>Auto-upgrade duplicate cards</strong> — enrich existing Core/text notes with screenshot &amp; 48 kHz audio
            </span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.anki.twoWaySyncEnabled}
              onChange={(e) =>
                setDraft((s) => ({
                  ...s,
                  anki: { ...s.anki, twoWaySyncEnabled: e.target.checked },
                }))
              }
            />
            <span>
              <strong>Two-Way AnkiConnect Sync</strong> — auto-graduate mature cards &amp; flag leeches
            </span>
          </label>
        </div>

        <div className="grid-2 mt-md">
          <div className={`field ${!draft.anki.twoWaySyncEnabled ? 'field-dim' : ''}`}>
            <label htmlFor="ks-set-anki-mature-days">
              <span>Mature Interval (days)</span>
              {!draft.anki.twoWaySyncEnabled && <span className="field-hint">Two-way sync is off</span>}
            </label>
            <input
              id="ks-set-anki-mature-days"
              type="number"
              min={1}
              max={365}
              step={1}
              disabled={!draft.anki.twoWaySyncEnabled}
              value={draft.anki.matureIntervalDays || ''}
              onChange={(e) => {
                const raw = e.target.value;
                setDraft((s) => ({
                  ...s,
                  anki: {
                    ...s.anki,
                    matureIntervalDays: raw === '' ? 0 : Math.round(Number(raw)),
                  },
                }));
              }}
              onBlur={() =>
                setDraft((s) => ({
                  ...s,
                  anki: {
                    ...s.anki,
                    matureIntervalDays: Math.round(
                      clampNumber(s.anki.matureIntervalDays, 1, 365, 21)
                    ),
                  },
                }))
              }
            />
            <span className="field-hint">
              Auto-graduate cards to Known once interval reaches this many days (default 21).
            </span>
          </div>

          <div className={`field ${!draft.anki.twoWaySyncEnabled ? 'field-dim' : ''}`}>
            <label htmlFor="ks-set-anki-leech-lapses">
              <span>Leech Lapse Threshold</span>
              {!draft.anki.twoWaySyncEnabled && <span className="field-hint">Two-way sync is off</span>}
            </label>
            <input
              id="ks-set-anki-leech-lapses"
              type="number"
              min={1}
              max={20}
              step={1}
              disabled={!draft.anki.twoWaySyncEnabled}
              value={draft.anki.leechLapseThreshold || ''}
              onChange={(e) => {
                const raw = e.target.value;
                setDraft((s) => ({
                  ...s,
                  anki: {
                    ...s.anki,
                    leechLapseThreshold: raw === '' ? 0 : Math.round(Number(raw)),
                  },
                }));
              }}
              onBlur={() =>
                setDraft((s) => ({
                  ...s,
                  anki: {
                    ...s.anki,
                    leechLapseThreshold: Math.round(
                      clampNumber(s.anki.leechLapseThreshold, 1, 20, 2)
                    ),
                  },
                }))
              }
            />
            <span className="field-hint">
              Flag words on Anki Leech Radar at or above this lapse count (default 2).
            </span>
          </div>
        </div>

        <div
          className="mt-md"
          style={{
            background: 'var(--ks-bg)',
            border: '1px solid var(--ks-border)',
            borderRadius: '11px',
            padding: '12px 14px',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          <div className="row between">
            <div className="row tight">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={syncingAnki || flushingOutbox}
                onClick={() => void handleSyncNowWithAnki()}
              >
                {syncingAnki ? 'Syncing…' : 'Sync Now with Anki'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={flushingOutbox || syncingAnki || outboxCount <= 0}
                onClick={() => void handleFlushOutbox()}
                title={
                  outboxCount > 0
                    ? `Send ${outboxCount} queued offline card${outboxCount === 1 ? '' : 's'} to AnkiConnect`
                    : 'No queued cards waiting in the Anki outbox'
                }
              >
                {flushingOutbox ? 'Flushing…' : `Flush Outbox (${outboxCount})`}
              </button>
            </div>
            {lastSyncSummary?.syncedAt && (
              <span className="muted-note" style={{ fontVariantNumeric: 'tabular-nums' }}>
                Last sync: {formatSyncTimestamp(lastSyncSummary.syncedAt)}
              </span>
            )}
          </div>

          {syncError ? (
            <div className="status-note error" role="alert">
              {syncError}
            </div>
          ) : lastSyncSummary ? (
            <div className="row tight" role="status" aria-live="polite">
              <span className="pill known">
                +{lastSyncSummary.graduatedKnown} Known
              </span>
              <span className="pill learning">
                +{lastSyncSummary.markedLearning} Learning
              </span>
              <span className="pill unknown">
                {lastSyncSummary.leechesDetected} Leech{lastSyncSummary.leechesDetected === 1 ? '' : 'es'}
              </span>
              <span
                className="pill"
                style={{
                  background: 'var(--ks-accent-soft)',
                  color: 'var(--ks-accent-light)',
                  border: '1px solid rgba(148, 155, 255, 0.28)',
                }}
              >
                {lastSyncSummary.flushedOutbox} Outbox Flushed
              </span>
              {lastSyncSummary.cardsScanned > 0 && (
                <span className="muted-note" style={{ marginLeft: '4px' }}>
                  ({lastSyncSummary.cardsScanned.toLocaleString()} cards scanned)
                </span>
              )}
            </div>
          ) : (
            <span className="muted-note">
              Pull Anki maturity &amp; leech status into KotoStream and flush any offline ghost-mined cards.
            </span>
          )}
        </div>

        <div className="subsection-heading">Field Mapping</div>

        <div className="grid-3">
          {MIGAKU_FIELD_LABELS.map(({ key, label, placeholder }) => {
            const fieldId = `ks-set-anki-field-${key}`;
            const curVal = draft.anki.fieldMapping[key];
            return (
              <div className="field" key={key}>
                <label htmlFor={fieldId}>{label}</label>
                {ankiFields.length > 0 ? (
                  <select
                    id={fieldId}
                    value={curVal}
                    onChange={(e) =>
                      setDraft((s) => ({
                        ...s,
                        anki: {
                          ...s.anki,
                          fieldMapping: { ...s.anki.fieldMapping, [key]: e.target.value },
                        },
                      }))
                    }
                  >
                    <option value="">(Skip)</option>
                    {curVal && !ankiFields.includes(curVal) && (
                      <option value={curVal}>{curVal} (not in Note Type)</option>
                    )}
                    {ankiFields.map((f) => (
                      <option key={f} value={f}>{f}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={fieldId}
                    type="text"
                    placeholder={placeholder}
                    value={curVal}
                    onChange={(e) =>
                      setDraft((s) => ({
                        ...s,
                        anki: {
                          ...s.anki,
                          fieldMapping: { ...s.anki.fieldMapping, [key]: e.target.value },
                        },
                      }))
                    }
                  />
                )}
              </div>
            );
          })}
        </div>

        <div className="mt-lg">
          <div className="preview-heading">Live Field Mapping Preview (Sample Card)</div>
          {settingsPreviewFields.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-title">No Anki fields mapped</div>
              <p className="panel-desc no-margin">
                Map at least one field above or apply the Migaku / Basic preset to preview how your cards will export.
              </p>
            </div>
          ) : (
            <div className="grid-2">
              {settingsPreviewFields.map((f) => (
                <div key={f.fieldName} className="preview-card">
                  <div className="preview-field-label">{f.fieldName}</div>
                  <div className="preview-field-val" dangerouslySetInnerHTML={{ __html: f.html }} />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Local Yomitan Dictionaries (Offline 0ms) */}
      <div className="panel" id="ks-sec-yomitan">
        <div className="row between mb-sm">
          <div>
            <h2>Local Yomitan Dictionaries (Offline 0ms)</h2>
            <p className="panel-desc no-margin">
              Import JMdict, Jitendex, or monolingual Yomitan/Yomichan <code style={CODE_BADGE_STYLE}>.zip</code> archives into IndexedDB for instant offline dictionary lookups.
            </p>
          </div>
          {yomitanDicts.length > 0 && (
            <span className="pill known" style={{ fontVariantNumeric: 'tabular-nums' }}>
              {yomitanDicts.length} installed ·{' '}
              {yomitanDicts.reduce((sum, d) => sum + d.entryCount, 0).toLocaleString()} entries
            </span>
          )}
        </div>

        <div
          className={`dropzone mt-md ${yomitanDragOver ? 'drag-over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            if (!yomitanImporting) setYomitanDragOver(true);
          }}
          onDragLeave={() => setYomitanDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setYomitanDragOver(false);
            if (yomitanImporting) return;
            const file = e.dataTransfer.files?.[0];
            if (file) void handleImportYomitanFile(file);
          }}
        >
          <div className="dropzone-title">
            Drop a Yomitan <code style={CODE_BADGE_STYLE}>.zip</code> dictionary archive here (e.g. JMdict, Jitendex, Daijisen)
          </div>
          <label className={`btn btn-sm btn-primary file-btn ${yomitanImporting ? 'disabled' : ''}`}>
            <UploadIcon size={14} />
            <span>{yomitanImporting ? 'Importing…' : 'Choose Yomitan .zip File'}</span>
            <input
              ref={yomitanInputRef}
              type="file"
              accept=".zip"
              disabled={yomitanImporting}
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleImportYomitanFile(file);
              }}
            />
          </label>
        </div>

        {yomitanImporting && (
          <div className="pending-import-bar" role="status" aria-live="polite">
            <div className="row between mb-sm" style={{ fontSize: '12px', fontWeight: 600 }}>
              <span>Importing {yomitanImportName || 'dictionary'}…</span>
              <span style={{ fontVariantNumeric: 'tabular-nums' }}>{yomitanProgress}%</span>
            </div>
            <div
              className="batch-progress-track"
              role="progressbar"
              aria-label="Yomitan dictionary import progress"
              aria-valuenow={yomitanProgress}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className="batch-progress-fill"
                style={{ width: `${Math.min(100, Math.max(0, yomitanProgress))}%` }}
              />
            </div>
          </div>
        )}

        {yomitanStatus && (
          <div
            className={`inline-notice ${yomitanStatus.type}`}
            role={yomitanStatus.type === 'error' ? 'alert' : 'status'}
          >
            {yomitanStatus.text}
          </div>
        )}

        <div className="subsection-heading">Installed Dictionaries</div>

        {yomitanLoading ? (
          <div className="muted-note">Loading local dictionaries…</div>
        ) : yomitanDicts.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-title">No local Yomitan dictionaries installed</div>
            <p className="panel-desc no-margin">
              Import any standard Yomitan v3 <code style={CODE_BADGE_STYLE}>.zip</code> above to enable zero-latency offline lookups.
            </p>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {yomitanDicts.map((dict) => (
              <div
                key={dict.id}
                className="row between"
                style={{
                  background: 'var(--ks-bg)',
                  border: '1px solid var(--ks-border)',
                  borderRadius: '11px',
                  padding: '10px 14px',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: '13.5px', color: 'var(--ks-text)' }}>
                    {dict.title}
                  </div>
                  <div className="row tight" style={{ fontSize: '11.5px', color: 'var(--ks-text-muted)' }}>
                    <span>rev {dict.revision}</span>
                    <span aria-hidden="true">·</span>
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {dict.entryCount.toLocaleString()} entries
                    </span>
                    {dict.importedAt > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Imported {formatSyncTimestamp(dict.importedAt)}</span>
                      </>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost-danger"
                  disabled={deletingDictId === dict.id || yomitanImporting}
                  onClick={() => void handleDeleteYomitanDict(dict)}
                >
                  {deletingDictId === dict.id ? 'Deleting…' : 'Delete'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* KotoCast & KotoFM Private Commute RSS */}
      <div className="panel" id="ks-sec-kotofm">
        <div className="row between mb-sm">
          <div>
            <h2>KotoCast &amp; KotoFM Private Commute RSS</h2>
            <p className="panel-desc no-margin">
              Stream condensed dialogue episodes and 72-hour Anki Booster audio mixes straight into your favorite podcast app.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={buildingBooster}
            onClick={() => void handleBuildAnkiBooster()}
          >
            {buildingBooster ? 'Building Booster Mix…' : 'Build Anki Booster Mix (72h + Leeches)'}
          </button>
        </div>

        {boosterNotice && (
          <div
            className={`inline-notice ${boosterNotice.type} mb-md`}
            role={boosterNotice.type === 'error' ? 'alert' : 'status'}
          >
            {boosterNotice.text}
          </div>
        )}

        {podcastError && (
          <div className="inline-notice error mb-md" role="alert">
            {podcastError}
          </div>
        )}

        {podcastLoading ? (
          <div className="muted-note mt-md">Loading KotoFM podcast feed…</div>
        ) : podcastFeed ? (
          <>
            <div
              className="mt-md"
              style={{
                background: 'var(--ks-bg)',
                border: '1px solid var(--ks-border)',
                borderRadius: '11px',
                padding: '12px 14px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <label
                htmlFor="ks-kotofm-rss-url"
                style={{ fontSize: '12px', fontWeight: 600, color: 'var(--ks-text-soft)' }}
              >
                Private Secret RSS Feed URL
              </label>
              <div className="row tight">
                <input
                  id="ks-kotofm-rss-url"
                  type="text"
                  readOnly
                  className="input-base input-grow"
                  value={podcastFeed.rssUrl}
                  onFocus={(e) => e.currentTarget.select()}
                  aria-label="Private KotoFM RSS feed URL"
                  style={{ fontFamily: 'var(--ks-font-mono, ui-monospace, monospace)', fontSize: '12px' }}
                />
                <button
                  type="button"
                  className={`btn btn-sm ${copiedRssUrl ? 'btn-sent' : ''}`}
                  onClick={() => void handleCopyRssUrl()}
                >
                  {copiedRssUrl ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                  <span>{copiedRssUrl ? 'Copied!' : 'Copy RSS URL'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost-danger"
                  disabled={rotatingToken}
                  onClick={() => void handleRotateRssToken()}
                  title="Generate a fresh secret URL and immediately invalidate old RSS links"
                >
                  {rotatingToken ? 'Rotating…' : 'Rotate Token'}
                </button>
              </div>
              <div className="muted-note">
                Paste into Apple Podcasts, Overcast, or Pocket Casts. Rotating your token immediately invalidates previous feed URLs.
              </div>
            </div>

            <div className="subsection-heading">
              Published Episodes ({podcastFeed.episodes.length})
            </div>

            {podcastFeed.episodes.length === 0 ? (
              <div className="empty-state">
                <div className="empty-state-title">No episodes published yet</div>
                <p className="panel-desc no-margin">
                  Click <strong>Build Anki Booster Mix (72h + Leeches)</strong> above or export a condensed episode from the video player toolbar.
                </p>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {podcastFeed.episodes.map((ep) => {
                  const isBooster = ep.kind === 'anki_booster';
                  return (
                    <div
                      key={ep.id}
                      style={{
                        background: 'var(--ks-bg)',
                        border: '1px solid var(--ks-border)',
                        borderRadius: '11px',
                        padding: '12px 14px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
                      }}
                    >
                      <div className="row between" style={{ alignItems: 'flex-start' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0, flex: 1 }}>
                          <div className="row tight">
                            <span
                              className={`pill ${isBooster ? 'learning' : 'source-jimaku'}`}
                            >
                              {isBooster ? 'Anki Booster' : 'Condensed'}
                            </span>
                            <span style={{ fontWeight: 600, fontSize: '13.5px', color: 'var(--ks-text)' }}>
                              {ep.title}
                            </span>
                          </div>
                          <div
                            className="row tight"
                            style={{
                              fontSize: '11.5px',
                              color: 'var(--ks-text-muted)',
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            {ep.showTitle && ep.showTitle !== ep.title && (
                              <>
                                <span>{ep.showTitle}</span>
                                <span aria-hidden="true">·</span>
                              </>
                            )}
                            <span>{formatEpisodeDuration(ep.durationSec)}</span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {ep.lineCount.toLocaleString()} line{ep.lineCount === 1 ? '' : 's'}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>{formatFileSize(ep.bytes)}</span>
                            {ep.createdAt > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{formatSyncTimestamp(ep.createdAt)}</span>
                              </>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost-danger"
                          disabled={deletingEpisodeId === ep.id}
                          onClick={() => void handleDeletePodcastEpisode(ep)}
                        >
                          {deletingEpisodeId === ep.id ? 'Deleting…' : 'Delete'}
                        </button>
                      </div>

                      {ep.audioUrl && (
                        <audio
                          controls
                          preload="none"
                          src={ep.audioUrl}
                          style={{ width: '100%', height: '36px' }}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <div
            className="mt-md"
            style={{
              background: 'var(--ks-bg)',
              border: '1px dashed var(--ks-border-strong)',
              borderRadius: '11px',
              padding: '14px 16px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
            }}
          >
            <div style={{ fontWeight: 600, fontSize: '13px', color: 'var(--ks-text)' }}>
              Sign in for your private synced KotoFM RSS feed
            </div>
            <p className="panel-desc no-margin">
              Signing in to your KotoStream account above unlocks a private secret RSS URL for Apple Podcasts, Overcast, and Pocket Casts.
              Even while signed out, <strong>local <code style={CODE_BADGE_STYLE}>.ogg</code> / <code style={CODE_BADGE_STYLE}>.wav</code> downloads</strong> of Anki Booster Mixes &amp; KotoCast episodes still work right away!
            </p>
          </div>
        )}
      </div>

      {/* Keyboard Shortcuts Reference */}
      <div className="panel" id="ks-sec-shortcuts">
        <h2>Video Overlay Keyboard Shortcuts</h2>
        <p className="panel-desc">
          Available on any supported video tab while KotoStream is enabled.
        </p>
        <div className="shortcut-grid">
          <div className="shortcut-row">
            <span>Ghost-Mine current 1T line silently</span>
            <span className="shortcut-keys"><kbd>M</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Open Subtext Lens on current subtitle</span>
            <span className="shortcut-keys"><kbd>X</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>PixelRuby Scene OCR (hoverable readings on burned-in signs, phones &amp; manga)</span>
            <span className="shortcut-keys"><kbd>Alt</kbd> + <kbd>X</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Arm or toggle 60s Sentence Audio Buffer</span>
            <span className="shortcut-keys"><kbd>Alt</kbd> + <kbd>A</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Set hovered word status (Unknown / Learning / Known / Ignore)</span>
            <span className="shortcut-keys"><kbd>1</kbd>–<kbd>4</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Cycle Furigana mode (Smart → All → Off)</span>
            <span className="shortcut-keys"><kbd>Alt</kbd> + <kbd>F</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Toggle Subtitle Browser sidebar</span>
            <span className="shortcut-keys"><kbd>Alt</kbd> + <kbd>S</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Collapse or expand floating toolbar</span>
            <span className="shortcut-keys"><kbd>Alt</kbd> + <kbd>H</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Replay current subtitle line</span>
            <span className="shortcut-keys"><kbd>Alt</kbd> + <kbd>R</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Jump to previous or next subtitle cue</span>
            <span className="shortcut-keys"><kbd>Alt</kbd> + <kbd>[</kbd> / <kbd>]</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Save &amp; export inside Card Creator modal</span>
            <span className="shortcut-keys"><kbd>Ctrl/⌘</kbd> + <kbd>Enter</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Open focused word in dictionary popup</span>
            <span className="shortcut-keys"><kbd>Enter</kbd> / <kbd>Space</kbd></span>
          </div>
          <div className="shortcut-row">
            <span>Close dictionary popup, sidebar, or Card Creator</span>
            <span className="shortcut-keys"><kbd>Esc</kbd></span>
          </div>
        </div>
      </div>

      {/* Save Bar — floats only when there are unsaved changes */}
      <div className={isDirty ? 'sticky-save-bar' : 'settings-footer-bar'}>
        {isDirty ? (
          <span className="dirty-pill"><span className="dirty-dot" aria-hidden="true" />You have unsaved changes</span>
        ) : (
          <span className="saved-pill">All settings saved</span>
        )}
        <div className="row tight">
          {isDirty && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={saving}
              onClick={() => {
                setDraft(savedSettings);
                setTagsInput(savedSettings.anki.tags.join(', '));
              }}
            >
              Discard Changes
            </button>
          )}
          <button type="submit" className={`btn ${isDirty ? 'btn-primary' : ''}`} disabled={saving}>
            {saving ? 'Saving…' : 'Save All Settings'}
          </button>
        </div>
      </div>
    </form>
    </>
  );
};
