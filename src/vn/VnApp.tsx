import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_SETTINGS,
  type AnkiSettings,
  type AppSettings,
  type DictionaryEntry,
  type FlashbackMemory,
  type FuriganaMode,
  type MinedCard,
  type MonolingualGloss,
  type ScreenshotFormat,
  type SubtextAnalysis,
  type Token,
  type VocabEntry,
  type WordStatus,
} from '../types';
import { exportCardToAnki } from '../core/anki';
import { ghostMineCardToAnki } from '../core/anki-sync';
import { getStoredConvexAuth, type StoredConvexAuth } from '../core/convex-auth';
import { idbSaveFlashback } from '../core/idb-store';
import { AccountSection } from '../dashboard/components/AccountSection';
import { VocabTab } from '../dashboard/components/VocabTab';
import {
  ConvexCloudSync,
  type CloudConnectionStatus,
} from './components/ConvexCloudSync';
import { buildLookupContextFromTokens } from '../core/match-ranker';
import { buildTokensFromMorphemes, type KuromojiMorpheme } from '../core/mecab-tokenizer';
import { analyzeCueDifficulty } from '../core/mwe';
import {
  addMinedCard,
  getMinedCards,
  getSettings,
  getVocabMap,
  markCardSentToAnki,
  mergeAnkiSettings,
  saveSettings,
  setWordStatus,
  syncCloudAnkiSettings,
} from '../core/storage';
import { tokenizeJapanese } from '../core/tokenizer';
import {
  computeReadingSpeed,
  containsJapanese,
  extractMiningSentenceContext,
  parseTexthookerMessage,
  processVnIncomingText,
  SAMPLE_MAHOYO_PASSAGES,
  type VnLineEntry,
} from '../core/vn-text';
import type { CardDraft } from '../content/overlay/CardCreatorModal';
import { playBase64Audio, stopActiveBase64Audio } from '../content/overlay/utils';
import { DictionaryPopover } from './components/DictionaryPopover';
import { ManagedAgentPanel } from './components/ManagedAgentPanel';
import { TokenizedLine } from './components/TokenizedLine';
import { VnCardCreatorHost, type VnCardCreatorHandle } from './components/VnCardCreatorHost';
import { VnSettingsModal } from './components/VnSettingsModal';
import {
  captureVnScreenshot,
  connectTexthooker,
  disconnectTexthooker,
  extractAudioClip,
  getAudioStatus,
  isTauriRuntime,
  listenTauriEvent,
  setClipboardWatch,
  setOverlayMode,
  startAudioCapture,
  startWindowDrag,
  stopAudioCapture,
  syncOverlayBounds,
  type AudioCaptureStatus,
  type LaunchAgentResult,
  type OverlayAnchor,
  type OverlayStage,
  type TexthookerStatusPayload,
  type VnLineEventPayload,
} from './tauri-bridge';
import {
  analyzeVnSubtext,
  analyzeVnTextWithMeCab,
  DEFAULT_VN_CONFIG,
  fetchVnMonolingualGloss,
  findVnFlashbacks,
  getVnConfig,
  lookupVnWord,
  saveVnConfig,
  translateVnSentence,
  type VnClientConfig,
} from './vn-services';

const FURIGANA_CYCLE: FuriganaMode[] = ['unknown_and_learning', 'all', 'off'];
const FURIGANA_LABELS: Record<FuriganaMode, string> = {
  unknown_and_learning: 'Smart',
  all: 'All',
  off: 'Off',
};

const MAX_BACKLOG_LINES = 600;
const MAX_CACHED_LINE_SHOTS = 16;

interface ActivePopoverState {
  lineId: string;
  tokenIndex: number;
  token: Token;
  tokens: Token[];
  anchorRect: DOMRect;
  anchorEl: HTMLElement;
  pinned: boolean;
  matches: DictionaryEntry[];
  selectedMatchIndex: number;
  loading: boolean;
  flashback: FlashbackMemory | null;
  glossMode: 'en' | 'jp';
  monolingualGloss: MonolingualGloss | null;
  monolingualLoading: boolean;
}

export const VnApp: React.FC = () => {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [vnConfig, setVnConfig] = useState<VnClientConfig>(DEFAULT_VN_CONFIG);
  const [vocabMap, setVocabMap] = useState<Record<string, VocabEntry>>({});
  const [minedCards, setMinedCards] = useState<MinedCard[]>([]);
  const [activeView, setActiveView] = useState<'reader' | 'cards'>('reader');
  const [lines, setLines] = useState<VnLineEntry[]>([]);
  const [activeLineId, setActiveLineId] = useState<string | null>(null);
  const [morphemeMap, setMorphemeMap] = useState<Record<string, KuromojiMorpheme[]>>({});

  const [overlayMode, setOverlayModeState] = useState(false);
  const [overlayAnchor, setOverlayAnchor] = useState<OverlayAnchor>('bottom');
  const [overlayMatchedTarget, setOverlayMatchedTarget] = useState<string>('');
  const [cardCreatorOpen, setCardCreatorOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [toolbarCollapsed, setToolbarCollapsed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [launcherModalOpen, setLauncherModalOpen] = useState(false);
  const [cloudAuth, setCloudAuth] = useState<StoredConvexAuth | null>(null);
  const [cloudStatus, setCloudStatus] = useState<CloudConnectionStatus>({
    state: 'signed_out',
  });

  const [wsStatus, setWsStatus] = useState<TexthookerStatusPayload>({
    state: 'disconnected',
    url: DEFAULT_VN_CONFIG.wsUrl,
  });
  const [audioStatus, setAudioStatus] = useState<AudioCaptureStatus>({
    running: false,
    source: null,
    bufferedSecs: 0,
    sampleRate: 48000,
    channels: 2,
    lastError: null,
  });

  const [backlogSearch, setBacklogSearch] = useState('');
  const [backlogOnly1T, setBacklogOnly1T] = useState(false);
  const [manualText, setManualText] = useState('');

  const [popover, setPopover] = useState<ActivePopoverState | null>(null);
  const [miningBusy, setMiningBusy] = useState(false);
  const [ghostMiningBusy, setGhostMiningBusy] = useState(false);

  const [subtextPanel, setSubtextPanel] = useState<{
    open: boolean;
    loading: boolean;
    sentence: string;
    result: SubtextAnalysis | null;
    error?: string;
  }>({ open: false, loading: false, sentence: '', result: null });

  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const prevRawRef = useRef<string | null>(null);
  const browserWsRef = useRef<WebSocket | null>(null);
  const lookupSeqRef = useRef(0);
  const cardCreatorRef = useRef<VnCardCreatorHandle>(null);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const vnConfigRef = useRef(vnConfig);
  vnConfigRef.current = vnConfig;
  const overlayModeRef = useRef(overlayMode);
  overlayModeRef.current = overlayMode;
  const overlayAnchorRef = useRef(overlayAnchor);
  overlayAnchorRef.current = overlayAnchor;
  const activePnameRef = useRef<string | undefined>(undefined);
  const lastMiningContextRef = useRef<{
    contextBefore: string[];
    contextAfter: string[];
  }>({ contextBefore: [], contextAfter: [] });
  const vocabMapRef = useRef(vocabMap);
  vocabMapRef.current = vocabMap;
  const linesRef = useRef(lines);
  linesRef.current = lines;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  const reloadVocab = useCallback(async () => {
    const [map, cards] = await Promise.all([
      getVocabMap(true),
      getMinedCards(true).catch(() => [] as MinedCard[]),
    ]);
    setVocabMap(map);
    setMinedCards((prev) => {
      // Preserve any offline local_* cards alongside cloud cards
      const localOnly = prev.filter((c) => c.id.startsWith('local_'));
      return [...localOnly, ...cards];
    });
  }, []);

  const ensureMorphemes = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    try {
      const morphemes = await analyzeVnTextWithMeCab(trimmed);
      if (morphemes.length > 0) {
        setMorphemeMap((prev) => {
          if (prev[trimmed]) return prev;
          return { ...prev, [trimmed]: morphemes };
        });
      }
    } catch {
      // Fallback heuristic tokenizer remains active
    }
  }, []);

  // Ingests raw text from WebSocket, Clipboard, or Manual input
  const ingestIncomingText = useCallback(
    (
      rawText: string,
      source: VnLineEntry['source'],
      receivedAtMs = Date.now(),
      explicitSpeaker?: string
    ) => {
      const cfg = vnConfigRef.current;

      // Filter non-Japanese clipboard copies so copying code/URLs doesn't pollute the VN log
      if (source === 'clipboard' && !containsJapanese(rawText)) {
        return;
      }

      const parsed = processVnIncomingText(rawText, prevRawRef.current, {
        nvlPrefixDiff: cfg.nvlPrefixDiff && source !== 'sample',
        dedupeConsecutive: true,
        stripRubyBrackets: cfg.stripRubyBrackets,
      });

      if (parsed.normalizedRaw) {
        prevRawRef.current = parsed.normalizedRaw;
      }
      if (!parsed.text) return;

      const id = `vn_${receivedAtMs}_${Math.random().toString(36).slice(2, 7)}`;
      const entry: VnLineEntry = {
        id,
        text: parsed.text,
        rawText: parsed.normalizedRaw,
        speaker: explicitSpeaker || parsed.speaker,
        receivedAtMs,
        source,
      };

      setLines((prev) => {
        const next = [...prev, entry];
        if (next.length > MAX_BACKLOG_LINES) {
          next.splice(0, next.length - MAX_BACKLOG_LINES);
        }
        return next;
      });
      setActiveLineId(id);
      void ensureMorphemes(entry.text);

      // Optional auto-screenshot per line (kept in small LRU so backlog mining keeps the exact CG)
      if (isTauriRuntime() && cfg.autoCaptureLineScreenshot) {
        const s = settingsRef.current;
        void captureGameShot()
          .then((shot) => {
            if (!shot.dataUrl) return;
            setLines((prev) => {
              let shotCount = 0;
              return prev
                .map((l) => (l.id === id ? { ...l, screenshotDataUrl: shot.dataUrl } : l))
                .reverse()
                .map((l) => {
                  if (l.screenshotDataUrl) {
                    shotCount++;
                    if (shotCount > MAX_CACHED_LINE_SHOTS) {
                      const { screenshotDataUrl: _, ...rest } = l;
                      return rest;
                    }
                  }
                  return l;
                })
                .reverse();
            });
          })
          .catch(() => {});
      }
    },
    [ensureMorphemes]
  );

  // Connects to texthooker WebSocket via Tauri Rust backend (or native WS in browser preview)
  const connectToWs = useCallback(
    (url: string) => {
      const trimmed = url.trim();
      if (!trimmed) return;

      if (isTauriRuntime()) {
        void connectTexthooker(trimmed).catch((err) => {
          setWsStatus({ state: 'error', url: trimmed, message: String(err) });
        });
        return;
      }

      // Browser preview fallback
      if (browserWsRef.current) {
        browserWsRef.current.close();
        browserWsRef.current = null;
      }
      setWsStatus({ state: 'connecting', url: trimmed });
      try {
        const ws = new WebSocket(trimmed);
        browserWsRef.current = ws;
        ws.onopen = () => setWsStatus({ state: 'connected', url: trimmed });
        ws.onerror = () =>
          setWsStatus({ state: 'error', url: trimmed, message: 'Waiting for texthooker' });
        ws.onclose = () => setWsStatus({ state: 'disconnected', url: trimmed });
        ws.onmessage = (ev) => {
          if (typeof ev.data === 'string') {
            const payload = parseTexthookerMessage(ev.data);
            if (payload) ingestIncomingText(payload, 'websocket', Date.now());
          }
        };
      } catch (err) {
        setWsStatus({ state: 'error', url: trimmed, message: String(err) });
      }
    },
    [ingestIncomingText]
  );

  // Initial load: settings, VN config, vocab, Tauri event listeners, auto-connect & audio buffer
  useEffect(() => {
    let unlistenLine: (() => void) | null = null;
    let unlistenStatus: (() => void) | null = null;
    let cancelled = false;

    const boot = async () => {
      const [loadedSettings, loadedVn, loadedVocab, loadedAuth, loadedCards] = await Promise.all([
        getSettings(),
        getVnConfig(),
        getVocabMap(),
        getStoredConvexAuth(),
        getMinedCards().catch(() => [] as MinedCard[]),
      ]);
      if (cancelled) return;
      setSettings(loadedSettings);
      setVnConfig(loadedVn);
      setVocabMap(loadedVocab);
      setCloudAuth(loadedAuth);
      setMinedCards(loadedCards);

      // Warm up Kuromoji MeCab dictionary asynchronously
      void ensureMorphemes('魔法使いの夜');

      if (isTauriRuntime()) {
        unlistenLine = await listenTauriEvent<VnLineEventPayload>('vn:line', (ev) => {
          ingestIncomingText(ev.rawText, ev.source, ev.receivedAtMs);
        });
        unlistenStatus = await listenTauriEvent<TexthookerStatusPayload>('vn:ws-status', (st) => {
          setWsStatus(st);
        });

        if (loadedVn.autoConnectWs && loadedVn.wsUrl) {
          connectToWs(loadedVn.wsUrl);
        }
        if (loadedVn.clipboardWatch) {
          void setClipboardWatch(true);
        }
        if (loadedVn.autoStartAudio) {
          void startAudioCapture(loadedVn.audioSource)
            .then(setAudioStatus)
            .catch(() => {});
        }
      }
    };

    void boot();

    return () => {
      cancelled = true;
      unlistenLine?.();
      unlistenStatus?.();
      browserWsRef.current?.close();
      if (isTauriRuntime()) {
        void disconnectTexthooker();
      }
    };
  }, [connectToWs, ensureMorphemes, ingestIncomingText]);

  // Sync clipboard watch toggle to Rust backend
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void setClipboardWatch(vnConfig.clipboardWatch);
  }, [vnConfig.clipboardWatch]);

  // Poll audio ring buffer status while running
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const timer = window.setInterval(() => {
      void getAudioStatus().then(setAudioStatus).catch(() => {});
    }, 2500);
    return () => window.clearInterval(timer);
  }, []);

  // Apply transparent body class in Overlay Mode
  useEffect(() => {
    document.documentElement.classList.toggle('vn-overlay-root', overlayMode);
    document.body.classList.toggle('vn-overlay-root', overlayMode);
  }, [overlayMode]);

  const toggleOverlayMode = useCallback(async () => {
    const next = !overlayMode;
    setOverlayModeState(next);
    if (next) {
      setSidebarOpen(false);
      setActiveView('reader');
    }
    try {
      const rect = await setOverlayMode(next, {
        windowId: vnConfigRef.current.screenshotWindowId,
        anchor: overlayAnchor,
        stage: 'compact',
      });
      if (next && rect) {
        setOverlayMatchedTarget(rect.matchedTarget);
        showToast(
          `Overlay snapped to ${rect.matchedTarget} (${rect.width}×${rect.height} · ${overlayAnchor})`
        );
      }
    } catch (err) {
      showToast(`Overlay toggle error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [overlayMode, overlayAnchor, showToast]);

  // Dynamically expand/shrink the Overlay window when Dictionary Popover or Card Creator opens/closes
  const currentOverlayStage: OverlayStage =
    cardCreatorOpen || settingsOpen || accountModalOpen || launcherModalOpen
      ? 'modal'
      : popover !== null || subtextPanel.open
        ? 'popover'
        : 'compact';

  useEffect(() => {
    if (!overlayMode || !isTauriRuntime()) return;
    void syncOverlayBounds({
      windowId: vnConfig.screenshotWindowId,
      anchor: overlayAnchor,
      stage: currentOverlayStage,
    })
      .then((rect) => {
        if (rect) setOverlayMatchedTarget(rect.matchedTarget);
      })
      .catch(() => {});
  }, [overlayMode, overlayAnchor, currentOverlayStage, vnConfig.screenshotWindowId]);

  const handleResnapOverlay = useCallback(async () => {
    if (!overlayMode) return;
    try {
      const rect = await syncOverlayBounds({
        windowId: vnConfigRef.current.screenshotWindowId,
        anchor: overlayAnchor,
        stage: currentOverlayStage,
      });
      if (rect) {
        setOverlayMatchedTarget(rect.matchedTarget);
        showToast(`Snapped to ${rect.matchedTarget} (${rect.width}×${rect.height})`);
      }
    } catch (err) {
      showToast(`Snap failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [overlayMode, overlayAnchor, currentOverlayStage, showToast]);

  const cycleFurigana = useCallback(async () => {
    const cur = settingsRef.current.overlay.furiganaMode;
    const nextMode = FURIGANA_CYCLE[(FURIGANA_CYCLE.indexOf(cur) + 1) % FURIGANA_CYCLE.length];
    const nextSettings: AppSettings = {
      ...settingsRef.current,
      overlay: { ...settingsRef.current.overlay, furiganaMode: nextMode },
    };
    setSettings(nextSettings);
    await saveSettings(nextSettings);
    showToast(`Furigana: ${FURIGANA_LABELS[nextMode]}`);
  }, [showToast]);

  // Tokenize a line using MeCab morphemes when ready, or heuristic fallback immediately
  const getTokensForLine = useCallback(
    (text: string): Token[] => {
      const morphemes = morphemeMap[text.trim()];
      if (morphemes && morphemes.length > 0) {
        return buildTokensFromMorphemes(morphemes, vocabMap);
      }
      return tokenizeJapanese(text, vocabMap);
    },
    [morphemeMap, vocabMap]
  );

  const activeLine = useMemo(() => {
    if (lines.length === 0) return null;
    if (activeLineId) {
      const found = lines.find((l) => l.id === activeLineId);
      if (found) return found;
    }
    return lines[lines.length - 1];
  }, [lines, activeLineId]);

  const activeLineIndex = useMemo(() => {
    if (!activeLine) return -1;
    return lines.findIndex((l) => l.id === activeLine.id);
  }, [lines, activeLine]);

  const activeTokens = useMemo(
    () => (activeLine ? getTokensForLine(activeLine.text) : []),
    [activeLine, getTokensForLine]
  );

  const activeDifficulty = useMemo(
    () => (activeTokens.length > 0 ? analyzeCueDifficulty(activeTokens) : null),
    [activeTokens]
  );

  // Session reading stats
  const sessionStats = useMemo(() => {
    const speed = computeReadingSpeed(lines);
    let knownTokens = 0;
    let totalWordTokens = 0;
    let oneTargetCount = 0;

    for (const line of lines) {
      const toks = getTokensForLine(line.text);
      const diff = analyzeCueDifficulty(toks);
      if (diff.kind === '1T') oneTargetCount++;
      for (const t of toks) {
        if (!t.isWord) continue;
        totalWordTokens++;
        if (t.status === 'known' || t.status === 'ignored') knownTokens++;
      }
    }

    const knownPct = totalWordTokens > 0 ? Math.round((knownTokens / totalWordTokens) * 100) : 0;
    return { ...speed, knownPct, oneTargetCount };
  }, [lines, getTokensForLine]);

  // Slice voice audio for a specific line using its arrival timestamp and the next line's timestamp
  const sliceLineAudio = useCallback(
    async (lineId: string) => {
      if (!isTauriRuntime() || !audioStatus.running) return null;
      const idx = linesRef.current.findIndex((l) => l.id === lineId);
      if (idx < 0) return null;
      const line = linesRef.current[idx];
      const nextLine = linesRef.current[idx + 1];
      const startMs = Math.max(0, line.receivedAtMs - 150);
      const endMs = nextLine
        ? Math.min(nextLine.receivedAtMs + 100, line.receivedAtMs + 18_000)
        : Date.now();
      try {
        return await extractAudioClip(
          startMs,
          endMs,
          6000,
          vnConfigRef.current.trimAudioSilence
        );
      } catch {
        return null;
      }
    },
    [audioStatus.running]
  );

  const replayLineAudio = useCallback(
    async (lineId: string) => {
      const clip = await sliceLineAudio(lineId);
      if (!clip) {
        showToast(
          isTauriRuntime()
            ? 'No buffered audio for this line yet — enable Audio Buffer in Settings.'
            : 'Audio buffer requires the Tauri desktop app.'
        );
        return;
      }
      stopActiveBase64Audio();
      await playBase64Audio(clip.audioBase64, clip.mimeType);
    },
    [sliceLineAudio, showToast]
  );

  // Open Dictionary Popover for a hovered or clicked token
  const openTokenPopover = useCallback(
    (
      line: VnLineEntry,
      tokens: Token[],
      token: Token,
      tokenIndex: number,
      el: HTMLElement,
      pinned: boolean
    ) => {
      if (hoverCloseTimerRef.current !== null) {
        window.clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }

      const anchorRect = el.getBoundingClientRect();
      const seq = ++lookupSeqRef.current;
      const defaultGlossMode: 'en' | 'jp' = settingsRef.current.overlay.monolingualGlossDefault
        ? 'jp'
        : 'en';

      setPopover({
        lineId: line.id,
        tokenIndex,
        token,
        tokens,
        anchorRect,
        anchorEl: el,
        pinned,
        matches: [],
        selectedMatchIndex: 0,
        loading: true,
        flashback: null,
        glossMode: defaultGlossMode,
        monolingualGloss: null,
        monolingualLoading: defaultGlossMode === 'jp',
      });

      const context = buildLookupContextFromTokens(tokens, tokenIndex, line.text);
      const queryWord = token.baseForm || token.surface;

      void lookupVnWord(queryWord, token.surface, context).then((matches) => {
        if (lookupSeqRef.current !== seq) return;
        setPopover((prev) => (prev ? { ...prev, matches, loading: false } : null));
      });

      const currentSourceUrl = `vn://${encodeURIComponent(
        vnConfigRef.current.gameTitle || 'Visual Novel'
      )}`;
      void findVnFlashbacks(queryWord, currentSourceUrl).then((memories) => {
        if (lookupSeqRef.current !== seq) return;
        setPopover((prev) => (prev ? { ...prev, flashback: memories[0] ?? null } : null));
      });

      if (defaultGlossMode === 'jp') {
        void fetchVnMonolingualGloss(
          queryWord,
          token.reading,
          line.text,
          settingsRef.current,
          vocabMapRef.current
        )
          .then((gloss) => {
            if (lookupSeqRef.current !== seq) return;
            setPopover((prev) =>
              prev ? { ...prev, monolingualGloss: gloss, monolingualLoading: false } : null
            );
          })
          .catch(() => {
            if (lookupSeqRef.current !== seq) return;
            setPopover((prev) => (prev ? { ...prev, monolingualLoading: false } : null));
          });
      }
    },
    []
  );

  const scheduleHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setPopover((prev) => (prev && !prev.pinned ? null : prev));
      hoverCloseTimerRef.current = null;
    }, 240);
  }, []);

  const handleToggleGlossMode = useCallback((mode: 'en' | 'jp') => {
    setPopover((prev) => {
      if (!prev) return null;
      if (mode === 'jp' && !prev.monolingualGloss && !prev.monolingualLoading) {
        const entry = prev.matches[prev.selectedMatchIndex] ?? prev.matches[0];
        const word = entry?.word || prev.token.baseForm || prev.token.surface;
        const reading = entry?.reading || prev.token.reading;
        const line = linesRef.current.find((l) => l.id === prev.lineId);
        if (line) {
          void fetchVnMonolingualGloss(
            word,
            reading,
            line.text,
            settingsRef.current,
            vocabMapRef.current
          )
            .then((gloss) => {
              setPopover((cur) =>
                cur ? { ...cur, monolingualGloss: gloss, monolingualLoading: false } : null
              );
            })
            .catch(() => {
              setPopover((cur) => (cur ? { ...cur, monolingualLoading: false } : null));
            });
          return { ...prev, glossMode: 'jp', monolingualLoading: true };
        }
      }
      return { ...prev, glossMode: mode };
    });
  }, []);

  const handleSetPopoverWordStatus = useCallback(
    async (status: WordStatus) => {
      if (!popover) return;
      const entry = popover.matches[popover.selectedMatchIndex] ?? popover.matches[0];
      const wordKey = entry?.word || popover.token.baseForm || popover.token.surface;
      const reading = entry?.reading || popover.token.reading || '';
      const meaning = entry?.senses[0]?.definitions.join('; ') || '';

      const updated = await setWordStatus(wordKey, status, { reading, meaning });
      setVocabMap((prev) => ({ ...prev, [wordKey]: updated }));
      showToast(`「${wordKey}」→ ${status}`);
    },
    [popover, showToast]
  );

  // Build sentence + surrounding context for mining or subtext analysis
  const resolveMiningContext = useCallback((lineId: string, surface: string) => {
    const idx = linesRef.current.findIndex((l) => l.id === lineId);
    const line = idx >= 0 ? linesRef.current[idx] : null;
    if (!line) {
      return { sentence: '', contextBefore: [] as string[], contextAfter: [] as string[], line: null };
    }
    const prevLines = linesRef.current.slice(Math.max(0, idx - 3), idx).map((l) => l.text);
    const nextLines = linesRef.current.slice(idx + 1, idx + 3).map((l) => l.text);

    if (vnConfigRef.current.splitSentenceOnMine) {
      const ctx = extractMiningSentenceContext(line.text, surface, prevLines, nextLines);
      return { ...ctx, line };
    }
    return {
      sentence: line.text,
      contextBefore: prevLines,
      contextAfter: nextLines,
      line,
    };
  }, []);

  const captureGameShot = useCallback(async (): Promise<{
    dataUrl?: string;
    format?: ScreenshotFormat;
    meta?: string;
  }> => {
    if (!isTauriRuntime()) return {};
    const isOverlay = overlayModeRef.current;
    try {
      // When in Overlay Mode, Rust temporarily unmaps our entire Tauri window (`window.hide()`)
      // for ~120ms while capturing the novel window so NO titlebar, blur, shadow, or UI ever
      // appears in the screenshot, then immediately restores the window & overlay bounds.
      const shot = await captureVnScreenshot(
        vnConfigRef.current.screenshotWindowId,
        vnConfigRef.current.gameTitle,
        activePnameRef.current,
        settingsRef.current.anki.screenshotMaxHeight,
        settingsRef.current.anki.screenshotFormat,
        {
          hideSelf: isOverlay,
          overlayAnchor: overlayAnchorRef.current,
          overlayStage: 'modal',
        }
      );
      return {
        dataUrl: shot.dataUrl,
        format: (shot.format as ScreenshotFormat) || 'jpeg',
        meta: shot.meta,
      };
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Screenshot capture failed');
      return {};
    }
  }, [showToast]);

  const handleOpenCardCreator = useCallback(async () => {
    if (!popover || miningBusy) return;
    setMiningBusy(true);
    try {
      const entry = popover.matches[popover.selectedMatchIndex] ?? popover.matches[0];
      const word = entry?.word || popover.token.baseForm || popover.token.surface;
      const reading = entry?.reading || popover.token.reading || '';
      const meaning =
        entry?.senses
          .slice(0, 3)
          .map((s) => s.definitions.join('; '))
          .join(' | ') ||
        popover.token.mweMeaning ||
        '';

      const ctx = resolveMiningContext(popover.lineId, popover.token.surface);
      const cachedShot = ctx.line?.screenshotDataUrl;
      const shouldCaptureShot = settingsRef.current.anki.includeScreenshot && !cachedShot && isTauriRuntime();

      const freshShot: {
        dataUrl?: string;
        format?: ScreenshotFormat;
        meta?: string;
      } = shouldCaptureShot ? await captureGameShot() : {};
      const audioClip = settingsRef.current.anki.includeAudio
        ? await sliceLineAudio(popover.lineId)
        : null;

      const sourceTitle = vnConfigRef.current.gameTitle || 'Visual Novel';
      const sourceSlug = encodeURIComponent(sourceTitle);
      const shouldAutoTranslate =
        settingsRef.current.anki.autoTranslate &&
        settingsRef.current.anki.translationProvider !== 'off';

      lastMiningContextRef.current = {
        contextBefore: ctx.contextBefore,
        contextAfter: ctx.contextAfter,
      };

      const draft: CardDraft = {
        word,
        surfaceWord: popover.token.surface,
        reading,
        meaning,
        sentence: ctx.sentence,
        translation: '',
        notes: ctx.line?.speaker ? `Speaker: ${ctx.line.speaker}` : '',
        cardType: settingsRef.current.anki.cardType,
        sourceTitle,
        sourceUrl: `vn://${sourceSlug}`,
        screenshotDataUrl: cachedShot || freshShot.dataUrl,
        screenshotFormat:
          freshShot.format || settingsRef.current.anki.screenshotFormat || 'jpeg',
        screenshotMeta: freshShot.meta || (cachedShot ? 'Captured on line arrival' : undefined),
        audioBase64: audioClip?.audioBase64,
        audioMimeType: audioClip?.mimeType,
        audioDurationSec: audioClip?.durationSec,
        translating: shouldAutoTranslate,
        capturingShot: false,
      };

      setPopover(null);
      setCardCreatorOpen(true);
      cardCreatorRef.current?.open(draft);

      // Fire async translation against KotoStream Cloud BE (Convex) with surrounding VN context
      if (shouldAutoTranslate && ctx.sentence.trim()) {
        void translateVnSentence(ctx.sentence, settingsRef.current, {
          targetWord: word,
          contextBefore: ctx.contextBefore,
          contextAfter: ctx.contextAfter,
          gameTitle: sourceTitle,
        })
          .then((res) => {
            cardCreatorRef.current?.applyAsyncTranslation(draft, res.translation, res.providerUsed);
          })
          .catch(() => {
            cardCreatorRef.current?.applyAsyncTranslation(draft, '', 'error');
          });
      }
    } finally {
      setMiningBusy(false);
    }
  }, [popover, miningBusy, resolveMiningContext, sliceLineAudio, captureGameShot]);

  const handleCommitCardDraft = useCallback(
    async (draft: CardDraft) => {
      const saved = await addMinedCard({
        word: draft.word,
        surfaceWord: draft.surfaceWord,
        reading: draft.reading,
        meaning: draft.meaning,
        sentence: draft.sentence,
        translation: draft.translation,
        notes: draft.notes,
        cardType: draft.cardType,
        sourceTitle: draft.sourceTitle,
        sourceUrl: draft.sourceUrl,
        screenshotDataUrl: draft.screenshotDataUrl,
        screenshotFormat: draft.screenshotFormat,
        audioBase64: draft.audioBase64,
        audioMimeType: draft.audioMimeType,
      });

      // Mirror locally to Flashbacks so future encounters remember this VN scene
      void idbSaveFlashback({
        id: saved.id,
        word: saved.word,
        reading: saved.reading,
        sentence: saved.sentence,
        translation: saved.translation,
        sourceTitle: saved.sourceTitle,
        sourceUrl: saved.sourceUrl,
        screenshotDataUrl: saved.screenshotDataUrl,
        audioBase64: saved.audioBase64,
        audioMimeType: saved.audioMimeType,
        createdAt: saved.createdAt,
      }).catch(() => {});

      const updatedVocab = await setWordStatus(saved.word, 'learning', {
        reading: saved.reading,
        meaning: saved.meaning,
      });
      setVocabMap((prev) => ({ ...prev, [saved.word]: updatedVocab }));

      if (settingsRef.current.anki.enabled) {
        const noteId = await exportCardToAnki(saved, settingsRef.current.anki);
        await markCardSentToAnki(saved.id, noteId).catch(() => {});
        const exportedCard: MinedCard = {
          ...saved,
          ankiNoteId: noteId,
          ankiSentAt: Date.now(),
        };
        setMinedCards((prev) => [exportedCard, ...prev.filter((c) => c.id !== exportedCard.id)]);
        showToast(`Sent「${saved.word}」to Anki (#${noteId})`);
      } else {
        setMinedCards((prev) => [saved, ...prev.filter((c) => c.id !== saved.id)]);
        showToast(`Saved「${saved.word}」 (enable AnkiConnect in Settings to auto-export)`);
      }
    },
    [showToast]
  );

  const handleGhostMine = useCallback(async () => {
    if (!popover || ghostMiningBusy) return;
    setGhostMiningBusy(true);
    try {
      const entry = popover.matches[popover.selectedMatchIndex] ?? popover.matches[0];
      const word = entry?.word || popover.token.baseForm || popover.token.surface;
      const reading = entry?.reading || popover.token.reading || '';
      const meaning =
        entry?.senses
          .slice(0, 3)
          .map((s) => s.definitions.join('; '))
          .join(' | ') || '';

      const ctx = resolveMiningContext(popover.lineId, popover.token.surface);
      const sourceTitle = vnConfigRef.current.gameTitle || 'Visual Novel';

      const [audioClip, shot, trans] = await Promise.all([
        settingsRef.current.anki.includeAudio ? sliceLineAudio(popover.lineId) : Promise.resolve(null),
        ctx.line?.screenshotDataUrl
          ? Promise.resolve<{ dataUrl?: string; format?: ScreenshotFormat }>({
              dataUrl: ctx.line.screenshotDataUrl,
              format: settingsRef.current.anki.screenshotFormat,
            })
          : settingsRef.current.anki.includeScreenshot
            ? captureGameShot()
            : Promise.resolve<{ dataUrl?: string; format?: ScreenshotFormat }>({}),
        settingsRef.current.anki.autoTranslate
          ? translateVnSentence(ctx.sentence, settingsRef.current, {
              targetWord: word,
              contextBefore: ctx.contextBefore,
              contextAfter: ctx.contextAfter,
              gameTitle: sourceTitle,
            })
          : Promise.resolve({ translation: '', providerUsed: 'off' }),
      ]);

      const saved = await addMinedCard({
        word,
        surfaceWord: popover.token.surface,
        reading,
        meaning,
        sentence: ctx.sentence,
        translation: trans.translation,
        notes: ctx.line?.speaker ? `Speaker: ${ctx.line.speaker}` : '',
        cardType: settingsRef.current.anki.cardType,
        sourceTitle,
        sourceUrl: `vn://${encodeURIComponent(sourceTitle)}`,
        screenshotDataUrl: shot.dataUrl,
        screenshotFormat: shot.format,
        audioBase64: audioClip?.audioBase64,
        audioMimeType: audioClip?.mimeType,
      });

      const res = await ghostMineCardToAnki(saved, settingsRef.current.anki);
      if (res.noteId) {
        await markCardSentToAnki(saved.id, res.noteId).catch(() => {});
      }
      const recordedCard: MinedCard = res.noteId
        ? { ...saved, ankiNoteId: res.noteId, ankiSentAt: Date.now() }
        : saved;
      setMinedCards((prev) => [recordedCard, ...prev.filter((c) => c.id !== recordedCard.id)]);
      const updatedVocab = await setWordStatus(word, 'learning', { reading, meaning });
      setVocabMap((prev) => ({ ...prev, [word]: updatedVocab }));
      setPopover(null);
      showToast(
        res.queued
          ? `Ghost queued「${word}」(Anki offline — will auto-flush)`
          : `Ghost mined「${word}」to Anki!`
      );
    } catch (err) {
      showToast(`Ghost mine failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setGhostMiningBusy(false);
    }
  }, [popover, ghostMiningBusy, resolveMiningContext, sliceLineAudio, captureGameShot, showToast]);

  const handleAnalyzeSubtext = useCallback(
    async (lineId?: string, targetWord?: string, targetSurface?: string) => {
      const targetId = lineId || popover?.lineId || activeLine?.id;
      if (!targetId) return;
      const ctx = resolveMiningContext(targetId, targetSurface || '');
      if (!ctx.sentence) return;

      setSubtextPanel({ open: true, loading: true, sentence: ctx.sentence, result: null });
      try {
        const result = await analyzeVnSubtext(ctx.sentence, settingsRef.current, {
          targetWord,
          contextBefore: ctx.contextBefore,
          contextAfter: ctx.contextAfter,
          gameTitle: vnConfigRef.current.gameTitle,
          screenshotDataUrl: ctx.line?.screenshotDataUrl,
        });
        setSubtextPanel({ open: true, loading: false, sentence: ctx.sentence, result });
      } catch (err) {
        setSubtextPanel({
          open: true,
          loading: false,
          sentence: ctx.sentence,
          result: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [popover, activeLine, resolveMiningContext]
  );

  // Global keyboard shortcuts matching KotoStream Chrome extension
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (cardCreatorRef.current?.isOpen()) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      if (e.altKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        void cycleFurigana();
      } else if (e.altKey && (e.key === 'o' || e.key === 'O')) {
        e.preventDefault();
        void toggleOverlayMode();
      } else if (e.altKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if (e.altKey && (e.key === 'h' || e.key === 'H')) {
        e.preventDefault();
        setToolbarCollapsed((v) => !v);
      } else if (e.altKey && (e.key === 'r' || e.key === 'R')) {
        e.preventDefault();
        if (activeLine) void replayLineAudio(activeLine.id);
      } else if (e.altKey && e.key === ',') {
        e.preventDefault();
        setSettingsOpen((v) => !v);
      } else if (e.altKey && e.key === '[') {
        e.preventDefault();
        if (activeLineIndex > 0) {
          setActiveLineId(lines[activeLineIndex - 1].id);
        }
      } else if (e.altKey && e.key === ']') {
        e.preventDefault();
        if (activeLineIndex >= 0 && activeLineIndex < lines.length - 1) {
          setActiveLineId(lines[activeLineIndex + 1].id);
        }
      } else if (e.key === 'Escape') {
        setPopover(null);
        setSubtextPanel((prev) => ({ ...prev, open: false }));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cycleFurigana, toggleOverlayMode, activeLine, activeLineIndex, lines, replayLineAudio]);

  // Filtered backlog lines
  const filteredBacklog = useMemo(() => {
    const q = backlogSearch.trim();
    return lines
      .filter((line) => {
        if (q && !line.text.includes(q) && !(line.speaker && line.speaker.includes(q))) {
          return false;
        }
        if (backlogOnly1T) {
          const diff = analyzeCueDifficulty(getTokensForLine(line.text));
          return diff.kind === '1T';
        }
        return true;
      })
      .slice()
      .reverse();
  }, [lines, backlogSearch, backlogOnly1T, getTokensForLine]);

  const loadSampleMahoyo = () => {
    const base = Date.now() - SAMPLE_MAHOYO_PASSAGES.length * 4200;
    SAMPLE_MAHOYO_PASSAGES.forEach((sample, idx) => {
      ingestIncomingText(sample.text, 'sample', base + idx * 4200, sample.speaker);
    });
    showToast('Loaded 魔法使いの夜 sample passages — hover or click any word to mine!');
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualText.trim()) return;
    ingestIncomingText(manualText, 'manual', Date.now());
    setManualText('');
  };

  const handleToggleAudio = async (shouldRun: boolean, source: string) => {
    try {
      const nextStatus = shouldRun
        ? await startAudioCapture(source)
        : await stopAudioCapture();
      setAudioStatus(nextStatus);
      showToast(shouldRun ? '48 kHz PipeWire audio ring buffer started' : 'Audio buffer stopped');
    } catch (err) {
      showToast(`Audio capture error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleManagedHookLaunched = useCallback(
    async (result: LaunchAgentResult) => {
      const nextCfg: VnClientConfig = {
        ...vnConfigRef.current,
        gameTitle: result.gameTitle,
        wsUrl: result.wsUrl,
        ...(result.windowId ? { screenshotWindowId: result.windowId } : {}),
      };
      setVnConfig(nextCfg);
      void saveVnConfig(nextCfg).catch(() => {});

      connectToWs(result.wsUrl);

      if (isTauriRuntime() && !audioStatus.running) {
        try {
          const st = await startAudioCapture(nextCfg.audioSource);
          setAudioStatus(st);
        } catch {
          // Non-fatal if PipeWire sink isn't ready yet
        }
      }

      setLauncherModalOpen(false);
      showToast(
        `Auto-hooked「${result.gameTitle}」(${result.scriptName}) · Voice buffer & screenshots armed!`
      );
    },
    [audioStatus.running, connectToWs, showToast]
  );

  const handleCloudVocabSynced = useCallback(
    (fullMap: Record<string, VocabEntry>, deltaOnly?: VocabEntry[]) => {
      if (deltaOnly && deltaOnly.length > 0) {
        setVocabMap((prev) => {
          const next = { ...prev };
          for (const entry of deltaOnly) {
            next[entry.word] = entry;
          }
          return next;
        });
      } else if (Object.keys(fullMap).length > 0) {
        setVocabMap(fullMap);
      }
    },
    []
  );

  const handleCloudCardsSynced = useCallback((cloudCards: MinedCard[]) => {
    setMinedCards((prev) => {
      const localOnly = prev.filter((c) => c.id.startsWith('local_'));
      return [...localOnly, ...cloudCards];
    });
  }, []);

  const handleCloudAnkiSettingsSynced = useCallback((ankiPatch: Partial<AnkiSettings>) => {
    setSettings((prev) => {
      const mergedAnki = mergeAnkiSettings(prev.anki, ankiPatch);
      if (JSON.stringify(mergedAnki) === JSON.stringify(prev.anki)) {
        return prev;
      }
      const next: AppSettings = { ...prev, anki: mergedAnki };
      void saveSettings(next, { skipCloudSync: true }).catch(() => {});
      return next;
    });
  }, []);

  const unsentCardsCount = useMemo(
    () => minedCards.filter((c) => !c.ankiNoteId && !c.ankiSentAt).length,
    [minedCards]
  );

  const openCardsView = useCallback(async () => {
    if (overlayMode) {
      setOverlayModeState(false);
      await setOverlayMode(false).catch(() => {});
    }
    setActiveView('cards');
    void reloadVocab();
  }, [overlayMode, reloadVocab]);

  const cloudDotClass =
    cloudStatus.state === 'connected'
      ? 'dot-ok'
      : cloudStatus.state === 'connecting'
        ? 'dot-warn'
        : 'dot-idle';

  const wsDotClass =
    wsStatus.state === 'connected'
      ? 'dot-ok'
      : wsStatus.state === 'connecting'
        ? 'dot-warn'
        : 'dot-idle';

  const activePopoverStatus: WordStatus = useMemo(() => {
    if (!popover) return 'unknown';
    const entry = popover.matches[popover.selectedMatchIndex] ?? popover.matches[0];
    const key = entry?.word || popover.token.baseForm || popover.token.surface;
    return vocabMap[key]?.status || popover.token.status || 'unknown';
  }, [popover, vocabMap]);

  return (
    <div
      className={`vn-shell ${
        overlayMode
          ? `vn-shell-overlay vn-overlay-anchor-${overlayAnchor}`
          : 'vn-shell-reader'
      }`}
      onClick={() => setPopover(null)}
    >
      {/* Always-on real-time Convex BE sync (same backend as Chrome extension) */}
      <ConvexCloudSync
        auth={cloudAuth}
        onStatusChange={setCloudStatus}
        onVocabSynced={handleCloudVocabSynced}
        onCardsSynced={handleCloudCardsSynced}
        onAnkiSettingsSynced={handleCloudAnkiSettingsSynced}
      />

      {/* Reader Mode Header Toolbar (hidden in minimal cinema Overlay Mode) */}
      {!overlayMode && (
      <header
        className={`vn-toolbar ${toolbarCollapsed ? 'vn-toolbar-collapsed' : ''}`}
      >
        <div className="vn-toolbar-left">
          <div className="vn-brand" data-drag-handle title="Drag window in Overlay mode">
            <span className="vn-logo-mark">言</span>
            <span className="vn-brand-name">KotoStream VN</span>
            <span className="vn-game-pill">{vnConfig.gameTitle}</span>
          </div>

          {!toolbarCollapsed && (
            <button
              type="button"
              className="vn-status-chip"
              onClick={() => connectToWs(vnConfig.wsUrl)}
              title={`Texthooker WebSocket: ${vnConfig.wsUrl} (click to reconnect)`}
            >
              <span className={`vn-dot ${wsDotClass}`} />
              <span>
                {wsStatus.state === 'connected'
                  ? 'Hooked'
                  : wsStatus.state === 'connecting'
                    ? 'Connecting…'
                    : 'WS Offline'}
              </span>
            </button>
          )}

          {!toolbarCollapsed && (
            <button
              type="button"
              className={`vn-status-chip ${cloudStatus.state === 'connected' ? 'active' : ''}`}
              onClick={() => setAccountModalOpen(true)}
              title={
                cloudStatus.state === 'connected'
                  ? `Connected to KotoStream Cloud (${cloudStatus.email}) — live synced with extension`
                  : 'Sign in to KotoStream Cloud to sync vocab, cards, Flashbacks & AI translations with the extension'
              }
            >
              <span className={`vn-dot ${cloudDotClass}`} />
              <span>
                {cloudStatus.state === 'connected'
                  ? `Cloud · ${cloudStatus.plan ?? 'SYNC'}`
                  : cloudStatus.state === 'connecting'
                    ? 'Cloud…'
                    : 'Sign in Cloud'}
              </span>
            </button>
          )}

          {!toolbarCollapsed && isTauriRuntime() && (
            <button
              type="button"
              className={`vn-status-chip ${audioStatus.running ? 'active' : ''}`}
              onClick={() => void handleToggleAudio(!audioStatus.running, vnConfig.audioSource)}
              title="Toggle 48 kHz PipeWire voice ring buffer"
            >
              <span className={`vn-dot ${audioStatus.running ? 'dot-ok' : 'dot-idle'}`} />
              <span>
                {audioStatus.running
                  ? `Audio ${audioStatus.bufferedSecs.toFixed(0)}s`
                  : 'Audio Off'}
              </span>
            </button>
          )}
        </div>

        <div className="vn-toolbar-right">
          {!toolbarCollapsed && (
            <>
              <button
                type="button"
                className="vn-tool-btn"
                onClick={() => void cycleFurigana()}
                title="Cycle Furigana mode (Alt+F)"
              >
                振り仮名: <strong>{FURIGANA_LABELS[settings.overlay.furiganaMode]}</strong>
              </button>

              <button
                type="button"
                className={`vn-tool-btn ${overlayMode ? 'active' : ''}`}
                onClick={() => void toggleOverlayMode()}
                title="Toggle Transparent Always-on-Top Overlay (Alt+O)"
              >
                {overlayMode ? 'Reader Mode' : 'Overlay Mode'}
              </button>

              {!overlayMode && (
                <button
                  type="button"
                  className={`vn-tool-btn ${sidebarOpen ? 'active' : ''}`}
                  onClick={() => setSidebarOpen((v) => !v)}
                  title="Toggle Backlog Sidebar (Alt+S)"
                >
                  Backlog ({lines.length})
                </button>
              )}

              {activeLine && (
                <button
                  type="button"
                  className="vn-tool-btn"
                  onClick={() => void handleAnalyzeSubtext(activeLine.id)}
                  title="Analyze nuance & register of current line"
                >
                  Subtext
                </button>
              )}

              <button
                type="button"
                className={`vn-tool-btn ${activeView === 'cards' ? 'active' : ''}`}
                onClick={() => {
                  if (activeView === 'cards') {
                    setActiveView('reader');
                  } else {
                    void openCardsView();
                  }
                }}
                title="View mined cards, Anki sync status & tracked vocabulary"
              >
                {activeView === 'cards' ? (
                  '← Back to VN'
                ) : overlayMode ? (
            <section
              className="vn-active-card vn-overlay-waiting"
              style={{ backgroundColor: `rgba(10, 13, 22, ${vnConfig.overlayOpacity})` }}
            >
              <div
                className="vn-active-meta vn-overlay-microbar"
                onMouseDown={(e) => {
                  if ((e.target as HTMLElement).closest('[data-drag-handle]')) {
                    void startWindowDrag();
                  }
                }}
              >
                <div className="vn-active-meta-left">
                  <span className="vn-drag-grip" data-drag-handle>
                    ⋮⋮
                  </span>
                  <span className={`vn-dot ${wsDotClass}`} />
                  <span className="vn-line-counter">
                    Waiting for {vnConfig.gameTitle} lines…
                  </span>
                </div>
                <div className="vn-active-controls">
                  <button
                    type="button"
                    className="vn-mini-btn"
                    onClick={() =>
                      setOverlayAnchor((a) => (a === 'bottom' ? 'top' : 'bottom'))
                    }
                  >
                    {overlayAnchor === 'bottom' ? '⬆ Top' : '⬇ Bottom'}
                  </button>
                  <button
                    type="button"
                    className="vn-mini-btn"
                    onClick={() => void handleResnapOverlay()}
                  >
                    Snap
                  </button>
                  <button
                    type="button"
                    className="vn-mini-btn vn-mini-btn-accent"
                    onClick={() => void toggleOverlayMode()}
                  >
                    Reader
                  </button>
                </div>
              </div>
              <div className="vn-overlay-waiting-hint">
                Advance dialogue in {vnConfig.gameTitle} — hover any word to look up &amp; mine.
              </div>
            </section>
          ) : (
                  <>
                    Cards &amp; Vocab ({minedCards.length})
                    {unsentCardsCount > 0 && (
                      <span className="vn-unsent-badge" title={`${unsentCardsCount} unsent to Anki`}>
                        {unsentCardsCount} unsent
                      </span>
                    )}
                  </>
                )}
              </button>

              <button
                type="button"
                className="vn-tool-btn"
                onClick={() => setLauncherModalOpen(true)}
                title="1-Click Play & Auto-Hook Games"
              >
                Games / Hook
              </button>

              <button
                type="button"
                className="vn-tool-btn"
                onClick={() => setSettingsOpen(true)}
                title="Settings (Alt+,)"
              >
                Settings
              </button>
            </>
          )}

          <button
            type="button"
            className="vn-tool-btn vn-tool-icon"
            onClick={() => setToolbarCollapsed((v) => !v)}
            title="Collapse / expand toolbar (Alt+H)"
          >
            {toolbarCollapsed ? '▾' : '▴'}
          </button>
        </div>
      </header>
      )}

      {/* Main Workspace */}
      {!overlayMode && activeView === 'cards' ? (
        <div className="vn-dashboard-scroll">
          <div className="vn-dashboard-inner">
            <div className="vn-dashboard-bar">
              <div>
                <h2>Mined Cards &amp; Vocabulary</h2>
                <p>
                  Synced with the exact same KotoStream Cloud backend as your Chrome extension —
                  review screenshots, replay 48 kHz voice clips, and send cards to AnkiConnect.
                </p>
              </div>
              <div className="vn-dashboard-bar-actions">
                <button
                  type="button"
                  className="vn-btn vn-btn-secondary"
                  onClick={() => void reloadVocab()}
                >
                  Refresh from Cloud
                </button>
                <button
                  type="button"
                  className="vn-btn vn-btn-primary"
                  onClick={() => setActiveView('reader')}
                >
                  ← Back to {vnConfig.gameTitle}
                </button>
              </div>
            </div>

            <VocabTab
              settings={settings}
              cards={minedCards}
              vocabMap={vocabMap}
              onReload={reloadVocab}
              onNotice={(_type, text) => showToast(text)}
            />
          </div>
        </div>
      ) : (
        <div className="vn-workspace">
        <main className="vn-stage">
          {activeLine ? (
            <section
              className={`vn-active-card ${
                activeDifficulty?.kind === '1T' && settings.overlay.highlightOneTarget
                  ? 'vn-card-1t'
                  : ''
              }`}
              style={
                overlayMode
                  ? { backgroundColor: `rgba(10, 13, 22, ${vnConfig.overlayOpacity})` }
                  : undefined
              }
            >
              <div
                className={`vn-active-meta ${overlayMode ? 'vn-overlay-microbar' : ''}`}
                onMouseDown={(e) => {
                  if (overlayMode && (e.target as HTMLElement).closest('[data-drag-handle]')) {
                    void startWindowDrag();
                  }
                }}
              >
                <div className="vn-active-meta-left">
                  {overlayMode && (
                    <span
                      className="vn-drag-grip"
                      data-drag-handle
                      title="Drag overlay position"
                    >
                      ⋮⋮
                    </span>
                  )}
                  {activeLine.speaker && (
                    <span className="vn-speaker-badge">{activeLine.speaker}</span>
                  )}
                  {activeDifficulty?.kind === '1T' && (
                    <span className="vn-1t-badge" title="1 unknown word — ideal i+1 sentence!">
                      1T
                    </span>
                  )}
                  <span className="vn-line-counter">
                    #{activeLineIndex + 1} / {lines.length}
                  </span>
                </div>

                <div className="vn-active-controls">
                  <button
                    type="button"
                    className="vn-mini-btn"
                    disabled={activeLineIndex <= 0}
                    onClick={() => setActiveLineId(lines[activeLineIndex - 1].id)}
                    title="Previous line (Alt+[)"
                  >
                    ‹
                  </button>
                  <button
                    type="button"
                    className="vn-mini-btn"
                    disabled={activeLineIndex >= lines.length - 1}
                    onClick={() => setActiveLineId(lines[activeLineIndex + 1].id)}
                    title="Next line (Alt+])"
                  >
                    ›
                  </button>
                  <button
                    type="button"
                    className="vn-mini-btn"
                    onClick={() => void replayLineAudio(activeLine.id)}
                    title="Replay captured voice line (Alt+R)"
                  >
                    🔊
                  </button>
                  {overlayMode && (
                    <>
                      <button
                        type="button"
                        className="vn-mini-btn"
                        onClick={() => void cycleFurigana()}
                        title="Cycle Furigana (Alt+F)"
                      >
                        振:{FURIGANA_LABELS[settings.overlay.furiganaMode]}
                      </button>
                      <button
                        type="button"
                        className="vn-mini-btn"
                        onClick={() =>
                          setOverlayAnchor((a) => (a === 'bottom' ? 'top' : 'bottom'))
                        }
                        title="Toggle Top / Bottom edge of VN window"
                      >
                        {overlayAnchor === 'bottom' ? '⬆ Top' : '⬇ Bottom'}
                      </button>
                      <button
                        type="button"
                        className="vn-mini-btn"
                        onClick={() => void handleResnapOverlay()}
                        title={`Re-snap overlay to ${overlayMatchedTarget || 'VN window'}`}
                      >
                        Snap
                      </button>
                      <button
                        type="button"
                        className="vn-mini-btn vn-mini-btn-accent"
                        onClick={() => void toggleOverlayMode()}
                        title="Return to full Reader & Cards view (Alt+O)"
                      >
                        Reader
                      </button>
                    </>
                  )}
                </div>
              </div>

              <div className="vn-active-text">
                <TokenizedLine
                  tokens={activeTokens}
                  furiganaMode={settings.overlay.furiganaMode}
                  overlaySettings={settings.overlay}
                  selectedIndex={
                    popover && popover.lineId === activeLine.id ? popover.tokenIndex : null
                  }
                  fontSizePx={vnConfig.fontSizePx}
                  onHoverToken={(tok, idx, el) => {
                    if (!popover?.pinned) {
                      openTokenPopover(activeLine, activeTokens, tok, idx, el, false);
                    }
                  }}
                  onSelectToken={(tok, idx, el, pinned) => {
                    openTokenPopover(activeLine, activeTokens, tok, idx, el, pinned);
                  }}
                />
              </div>
            </section>
          ) : overlayMode ? (
            <section
              className="vn-active-card vn-overlay-waiting"
              style={{ backgroundColor: `rgba(10, 13, 22, ${vnConfig.overlayOpacity})` }}
            >
              <div
                className="vn-active-meta vn-overlay-microbar"
                onMouseDown={(e) => {
                  if ((e.target as HTMLElement).closest('[data-drag-handle]')) {
                    void startWindowDrag();
                  }
                }}
              >
                <div className="vn-active-meta-left">
                  <span className="vn-drag-grip" data-drag-handle>
                    ⋮⋮
                  </span>
                  <span className={`vn-dot ${wsDotClass}`} />
                  <span className="vn-line-counter">
                    Waiting for {vnConfig.gameTitle} lines…
                  </span>
                </div>
                <div className="vn-active-controls">
                  <button
                    type="button"
                    className="vn-mini-btn"
                    onClick={() =>
                      setOverlayAnchor((a) => (a === 'bottom' ? 'top' : 'bottom'))
                    }
                  >
                    {overlayAnchor === 'bottom' ? '⬆ Top' : '⬇ Bottom'}
                  </button>
                  <button
                    type="button"
                    className="vn-mini-btn"
                    onClick={() => void handleResnapOverlay()}
                  >
                    Snap
                  </button>
                  <button
                    type="button"
                    className="vn-mini-btn vn-mini-btn-accent"
                    onClick={() => void toggleOverlayMode()}
                  >
                    Reader
                  </button>
                </div>
              </div>
              <div className="vn-overlay-waiting-hint">
                Advance dialogue in {vnConfig.gameTitle} — hover any word to look up &amp; mine.
              </div>
            </section>
          ) : (
            <section
              className="vn-empty-state"
              style={
                overlayMode
                  ? { backgroundColor: `rgba(10, 13, 22, ${vnConfig.overlayOpacity})` }
                  : undefined
              }
            >
              <div className="vn-empty-icon">言</div>
              <h1>Ready for {vnConfig.gameTitle}</h1>
              <p>
                Click <strong>Play &amp; Auto-Hook</strong> below to automatically attach to your
                game, lock screenshots, and buffer 48 kHz voice audio—no manual texthooker setup
                needed.
              </p>

              {!overlayMode && (
                <ManagedAgentPanel
                  compact
                  onHookLaunched={(res) => void handleManagedHookLaunched(res)}
                  onToast={showToast}
                />
              )}

              <div className="vn-empty-actions">
                {cloudStatus.state === 'signed_out' && (
                  <button
                    type="button"
                    className="vn-btn vn-btn-primary"
                    onClick={() => setAccountModalOpen(true)}
                  >
                    Sign in to KotoStream Cloud
                  </button>
                )}
                <button
                  type="button"
                  className="vn-btn vn-btn-secondary"
                  onClick={loadSampleMahoyo}
                >
                  Load 魔法使いの夜 Sample
                </button>
                <button
                  type="button"
                  className="vn-btn vn-btn-ghost"
                  onClick={() => setSettingsOpen(true)}
                >
                  Configure Anki &amp; Dicts
                </button>
              </div>
            </section>
          )}

          {/* Subtext Analysis Card */}
          {subtextPanel.open && (
            <section className="vn-subtext-card">
              <div className="vn-subtext-head">
                <strong>Subtext &amp; Nuance Analysis</strong>
                <button
                  type="button"
                  className="vn-icon-btn"
                  onClick={() => setSubtextPanel((prev) => ({ ...prev, open: false }))}
                >
                  ✕
                </button>
              </div>
              {subtextPanel.loading ? (
                <div className="vn-pop-empty">Analyzing register, nuance &amp; subtext…</div>
              ) : subtextPanel.error ? (
                <div className="vn-error-note">{subtextPanel.error}</div>
              ) : subtextPanel.result ? (
                <div className="vn-subtext-grid">
                  <div>
                    <span>Who → Whom</span>
                    <p>{subtextPanel.result.whoToWhom || '—'}</p>
                  </div>
                  <div>
                    <span>Register / Tone</span>
                    <p>{subtextPanel.result.registerShift || '—'}</p>
                  </div>
                  <div>
                    <span>Subtext / Nuance</span>
                    <p>{subtextPanel.result.whyItStings || '—'}</p>
                  </div>
                  {subtextPanel.result.literalVsActual && (
                    <div>
                      <span>Literal vs. Implied</span>
                      <p>{subtextPanel.result.literalVsActual}</p>
                    </div>
                  )}
                </div>
              ) : null}
            </section>
          )}

          {/* Manual Input & Session Telemetry (hidden in minimal Overlay Mode) */}
          {!overlayMode && (
            <div className="vn-bottom-dock">
              <form className="vn-manual-bar" onSubmit={handleManualSubmit}>
                <input
                  type="text"
                  value={manualText}
                  onChange={(e) => setManualText(e.target.value)}
                  placeholder="Paste any Japanese VN line here to tokenize & mine immediately…"
                />
                <button type="submit" className="vn-btn vn-btn-secondary">
                  Add Line
                </button>
                {lines.length > 0 && (
                  <button
                    type="button"
                    className="vn-btn vn-btn-ghost"
                    onClick={() => {
                      setLines([]);
                      setActiveLineId(null);
                      prevRawRef.current = null;
                      setPopover(null);
                    }}
                  >
                    Clear
                  </button>
                )}
              </form>

              <footer className="vn-telemetry">
                <span>
                  Chars: <strong>{sessionStats.totalChars.toLocaleString()}</strong>
                </span>
                <span>
                  Speed:{' '}
                  <strong>
                    {sessionStats.charsPerHour > 0
                      ? `${sessionStats.charsPerHour.toLocaleString()} / hr`
                      : '—'}
                  </strong>
                </span>
                <span>
                  Known: <strong>{sessionStats.knownPct}%</strong>
                </span>
                <span>
                  1T Lines: <strong>{sessionStats.oneTargetCount}</strong>
                </span>
                <span className="vn-telemetry-hint">
                  Shortcuts: Alt+F Furigana · Alt+O Overlay · Alt+S Backlog · Alt+R Voice · M Mine
                </span>
              </footer>
            </div>
          )}
        </main>

        {/* Backlog Sidebar (mirrors KotoStream Subtitle Browser Sidebar) */}
        {!overlayMode && sidebarOpen && (
          <aside className="vn-sidebar">
            <div className="vn-sidebar-head">
              <strong>VN Backlog</strong>
              <label className="vn-filter-toggle">
                <input
                  type="checkbox"
                  checked={backlogOnly1T}
                  onChange={(e) => setBacklogOnly1T(e.target.checked)}
                />
                <span>1T only</span>
              </label>
            </div>
            <div className="vn-sidebar-search">
              <input
                type="text"
                value={backlogSearch}
                onChange={(e) => setBacklogSearch(e.target.value)}
                placeholder="Search backlog…"
              />
            </div>

            <div className="vn-sidebar-list">
              {filteredBacklog.length === 0 ? (
                <div className="vn-pop-empty">
                  {lines.length === 0 ? 'Waiting for lines…' : 'No matching lines.'}
                </div>
              ) : overlayMode ? (
            <section
              className="vn-active-card vn-overlay-waiting"
              style={{ backgroundColor: `rgba(10, 13, 22, ${vnConfig.overlayOpacity})` }}
            >
              <div
                className="vn-active-meta vn-overlay-microbar"
                onMouseDown={(e) => {
                  if ((e.target as HTMLElement).closest('[data-drag-handle]')) {
                    void startWindowDrag();
                  }
                }}
              >
                <div className="vn-active-meta-left">
                  <span className="vn-drag-grip" data-drag-handle>
                    ⋮⋮
                  </span>
                  <span className={`vn-dot ${wsDotClass}`} />
                  <span className="vn-line-counter">
                    Waiting for {vnConfig.gameTitle} lines…
                  </span>
                </div>
                <div className="vn-active-controls">
                  <button
                    type="button"
                    className="vn-mini-btn"
                    onClick={() =>
                      setOverlayAnchor((a) => (a === 'bottom' ? 'top' : 'bottom'))
                    }
                  >
                    {overlayAnchor === 'bottom' ? '⬆ Top' : '⬇ Bottom'}
                  </button>
                  <button
                    type="button"
                    className="vn-mini-btn"
                    onClick={() => void handleResnapOverlay()}
                  >
                    Snap
                  </button>
                  <button
                    type="button"
                    className="vn-mini-btn vn-mini-btn-accent"
                    onClick={() => void toggleOverlayMode()}
                  >
                    Reader
                  </button>
                </div>
              </div>
              <div className="vn-overlay-waiting-hint">
                Advance dialogue in {vnConfig.gameTitle} — hover any word to look up &amp; mine.
              </div>
            </section>
          ) : (
                filteredBacklog.map((line) => {
                  const toks = getTokensForLine(line.text);
                  const diff = analyzeCueDifficulty(toks);
                  const isActive = activeLine?.id === line.id;
                  return (
                    <div
                      key={line.id}
                      className={`vn-backlog-item ${isActive ? 'active' : ''} ${
                        diff.kind === '1T' ? 'is-1t' : ''
                      }`}
                      onClick={() => setActiveLineId(line.id)}
                    >
                      <div className="vn-backlog-item-meta">
                        <span>{line.speaker || line.source}</span>
                        <div className="vn-backlog-item-tags">
                          {diff.kind === '1T' && <span className="vn-1t-badge-sm">1T</span>}
                          <button
                            type="button"
                            className="vn-mini-btn"
                            title="Replay voice line"
                            onClick={(e) => {
                              e.stopPropagation();
                              void replayLineAudio(line.id);
                            }}
                          >
                            🔊
                          </button>
                        </div>
                      </div>
                      <TokenizedLine
                        tokens={toks}
                        furiganaMode={settings.overlay.furiganaMode}
                        overlaySettings={settings.overlay}
                        selectedIndex={
                          popover && popover.lineId === line.id ? popover.tokenIndex : null
                        }
                        compact
                        onSelectToken={(tok, idx, el, pinned) => {
                          setActiveLineId(line.id);
                          openTokenPopover(line, toks, tok, idx, el, pinned);
                        }}
                      />
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}
      </div>
      )}

      {/* KotoStream Dictionary Popover */}
      {popover && (
        <DictionaryPopover
          anchorRect={popover.anchorRect}
          anchorEl={popover.anchorEl}
          preferBelow={overlayMode && overlayAnchor === 'top'}
          token={popover.token}
          matches={popover.matches}
          selectedMatchIndex={popover.selectedMatchIndex}
          loading={popover.loading}
          status={activePopoverStatus}
          flashback={popover.flashback}
          monolingualGloss={popover.monolingualGloss}
          monolingualLoading={popover.monolingualLoading}
          glossMode={popover.glossMode}
          miningBusy={miningBusy}
          ghostMiningBusy={ghostMiningBusy}
          onSelectMatchIndex={(idx) =>
            setPopover((prev) => (prev ? { ...prev, selectedMatchIndex: idx } : null))
          }
          onToggleGlossMode={handleToggleGlossMode}
          onSetStatus={(st) => void handleSetPopoverWordStatus(st)}
          onOpenCardCreator={() => void handleOpenCardCreator()}
          onGhostMine={() => void handleGhostMine()}
          onAnalyzeSubtext={() => {
            const entry = popover.matches[popover.selectedMatchIndex] ?? popover.matches[0];
            void handleAnalyzeSubtext(
              popover.lineId,
              entry?.word || popover.token.baseForm,
              popover.token.surface
            );
          }}
          onReplayAudio={() => void replayLineAudio(popover.lineId)}
          onClose={() => setPopover(null)}
          onMouseEnterPopover={() => {
            if (hoverCloseTimerRef.current !== null) {
              window.clearTimeout(hoverCloseTimerRef.current);
              hoverCloseTimerRef.current = null;
            }
          }}
          onMouseLeavePopover={scheduleHoverClose}
        />
      )}

      {/* Real KotoStream Card Creator Modal */}
      <VnCardCreatorHost
        ref={cardCreatorRef}
        getAnkiSettings={() => settingsRef.current.anki}
        fetchTranslation={(sentence, targetWord) =>
          translateVnSentence(sentence, settingsRef.current, {
            targetWord,
            contextBefore: lastMiningContextRef.current.contextBefore,
            contextAfter: lastMiningContextRef.current.contextAfter,
            gameTitle: vnConfigRef.current.gameTitle,
          })
        }
        captureScreenshot={captureGameShot}
        commitDraft={handleCommitCardDraft}
        showToast={showToast}
        onClose={() => setCardCreatorOpen(false)}
      />

      {/* Settings Modal */}
      <VnSettingsModal
        open={settingsOpen}
        settings={settings}
        vnConfig={vnConfig}
        audioStatus={audioStatus}
        onSettingsChanged={setSettings}
        onVnConfigChanged={setVnConfig}
        onReconnectWs={connectToWs}
        onToggleAudioCapture={(run, src) => void handleToggleAudio(run, src)}
        onVocabReload={reloadVocab}
        onAuthChange={setCloudAuth}
        onClose={() => setSettingsOpen(false)}
        onToast={showToast}
      />

      {/* Dedicated KotoStream Cloud Account Modal (same Convex BE & Auth as extension) */}
      {accountModalOpen && (
        <div className="vn-settings-backdrop" onClick={() => setAccountModalOpen(false)}>
          <div
            className="vn-settings-dialog vn-account-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="vn-settings-header">
              <div>
                <h2>KotoStream Cloud</h2>
                <p>
                  Connected to the same Convex backend as your Chrome extension — live-syncs
                  vocabulary, mined cards, Flashbacks &amp; AI translations.
                </p>
              </div>
              <button
                type="button"
                className="vn-icon-btn"
                onClick={() => setAccountModalOpen(false)}
              >
                ✕
              </button>
            </div>
            <div className="vn-settings-body vn-account-host">
              <AccountSection
                onNotice={(_type, text) => showToast(text)}
                onAuthChange={(nextAuth) => {
                  setCloudAuth(nextAuth);
                  if (nextAuth) {
                    void reloadVocab();
                  }
                }}
              />
            </div>
          </div>
        </div>
      )}

      {/* 1-Click Games & Managed Auto-Hook Modal */}
      {launcherModalOpen && (
        <div className="vn-settings-backdrop" onClick={() => setLauncherModalOpen(false)}>
          <div className="vn-settings-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="vn-settings-header">
              <div>
                <h2>Visual Novel Auto-Hook Launcher</h2>
                <p>
                  One-click managed 0xDC00/agent launcher for Steam/Proton VNs and Switch emulators.
                </p>
              </div>
              <button
                type="button"
                className="vn-icon-btn"
                onClick={() => setLauncherModalOpen(false)}
              >
                ✕
              </button>
            </div>
            <div className="vn-settings-body">
              <ManagedAgentPanel
                onHookLaunched={(res) => void handleManagedHookLaunched(res)}
                onToast={showToast}
              />
            </div>
          </div>
        </div>
      )}

      {/* Toast */}
      {toast && <div className="vn-toast">{toast}</div>}
    </div>
  );
};
