export type WordStatus = 'unknown' | 'learning' | 'known' | 'ignored';

export type TargetLanguage = 'ja' | 'ko' | 'zh';

export type SttProviderId = 'openrouter';

export type FuriganaMode = 'all' | 'unknown_and_learning' | 'off';

export type CardType = 'sentence' | 'word' | 'audio_sentence';

export type FuriganaFormat = 'ruby_html' | 'migaku_brackets' | 'none';

export type ScreenshotFormat = 'webp' | 'jpeg' | 'png';

export type TranslationProvider = 'google_free' | 'openrouter' | 'off';

export interface SttSettings {
  provider: SttProviderId;
  apiKey: string;
  model: string;
  /** Target chunk duration in milliseconds (e.g. 2200ms) */
  chunkDurationMs: number;
  /** Minimum silence duration to split a phrase early (ms) */
  silenceSplitMs: number;
  /** Minimum silence pause (ms) before replacing the previous subtitle with a new line */
  sentenceResetPauseMs: number;
  /** RMS threshold (0.001 - 0.1) below which audio is treated as silence */
  vadThreshold: number;
  /** Optional custom context prompt (e.g. character names, show title) */
  contextPrompt: string;
}

export interface OverlaySettings {
  furiganaMode: FuriganaMode;
  autoPauseOnHover: boolean;
  autoResumeOnLeave: boolean;
  fontSizePx: number;
  bottomOffsetPx: number;
  backgroundOpacity: number;
  highlightUnknown: boolean;
  highlightLearning: boolean;
  /** Softly fade i+0 lines (all tokens known) so eyes stay on the video */
  fadeKnownLines: boolean;
  /** Subtle amber highlight when a subtitle cue has exactly 1 unknown target (1T) */
  highlightOneTarget: boolean;
  /** Highlight words that recently lapsed / are leeches in Anki */
  highlightAnkiLeeches: boolean;
  /** Persist collapsed state of the floating toolbar */
  toolbarCollapsed?: boolean;
  /** Show live % Known & 1T radar badges on Netflix & YouTube browse grids */
  showBrowseRadar: boolean;
  /** Default the dictionary popover to i+0 Japanese-only monolingual glosses */
  monolingualGlossDefault: boolean;
}

/**
 * Migaku-style Anki field mapping. Leave any field empty to skip it.
 * If two items map to the same Anki field name, they are cleanly joined.
 */
export interface AnkiFieldMapping {
  targetWord: string;
  reading: string;
  sentence: string;
  translation: string;
  definitions: string;
  image: string;
  sentenceAudio: string;
  notes: string;
  source: string;
}

export interface AnkiSettings {
  enabled: boolean;
  url: string;
  deckName: string;
  modelName: string;
  cardType: CardType;
  tags: string[];
  allowDuplicate: boolean;
  openPreviewBeforeSaving: boolean;
  furiganaFormat: FuriganaFormat;
  highlightTargetInSentence: boolean;
  includeScreenshot: boolean;
  screenshotFormat: ScreenshotFormat;
  screenshotMaxHeight: number;
  screenshotQuality: number;
  includeAudio: boolean;
  autoTranslate: boolean;
  translationProvider: TranslationProvider;
  translationModel: string;
  translationTargetLang: string;
  /** Upgrade existing duplicate notes in Anki with screenshot/audio/sentence instead of failing */
  autoUpgradeDuplicates: boolean;
  /** Pull card maturity and leech/lapse status back from AnkiConnect into vocabEntries */
  twoWaySyncEnabled: boolean;
  /** Anki interval (days) at or above which a card auto-graduates to Known */
  matureIntervalDays: number;
  /** Lapse count threshold at or above which a card is flagged as a Leech */
  leechLapseThreshold: number;
  fieldMapping: AnkiFieldMapping;
}

export interface SubtitleLibrarySettings {
  jimakuApiKey: string;
  /** Pull & contribute user/AI-generated STT tracks & timing consensus on KotoMesh (never DRM tracks) */
  shareKotoMesh?: boolean;
}

export interface AppSettings {
  enabled: boolean;
  /** Target immersion language (defaults to Japanese 'ja'; supports 'ko' & 'zh') */
  targetLanguage?: TargetLanguage;
  stt: SttSettings;
  overlay: OverlaySettings;
  anki: AnkiSettings;
  subtitles: SubtitleLibrarySettings;
}

export interface SavedSubtitleTrack {
  id: string;
  title: string;
  fileName: string;
  /** Normalized video URL (e.g. primevideo.com/detail/...) for automatic loading */
  urlKey?: string;
  /** Timing sync offset in seconds (positive delays subtitles, negative advances them) */
  offsetSec: number;
  source: 'jimaku' | 'file' | 'generated' | 'netflix' | 'youtube' | 'kotomesh';
  cues: SubtitleLine[];
  createdAt: number;
  updatedAt: number;
}

export interface JimakuEntry {
  id: number;
  name: string;
  english_name?: string | null;
  japanese_name?: string | null;
  flags?: Record<string, boolean>;
}

export interface JimakuFile {
  name: string;
  url: string;
  size: number;
  last_modified?: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  enabled: true,
  targetLanguage: 'ja',
  stt: {
    provider: 'openrouter',
    apiKey: '',
    model: 'openai/whisper-large-v3-turbo',
    chunkDurationMs: 2200,
    silenceSplitMs: 280,
    sentenceResetPauseMs: 2200,
    vadThreshold: 0.005,
    contextPrompt: '',
  },
  overlay: {
    furiganaMode: 'unknown_and_learning',
    autoPauseOnHover: true,
    autoResumeOnLeave: true,
    fontSizePx: 28,
    bottomOffsetPx: 68,
    backgroundOpacity: 0.78,
    highlightUnknown: true,
    highlightLearning: true,
    fadeKnownLines: false,
    highlightOneTarget: true,
    highlightAnkiLeeches: true,
    toolbarCollapsed: false,
    showBrowseRadar: true,
    monolingualGlossDefault: false,
  },
  anki: {
    enabled: false,
    url: 'http://127.0.0.1:8765',
    deckName: 'Japanese::Mining',
    modelName: 'Migaku Japanese',
    cardType: 'sentence',
    tags: ['kotostream'],
    allowDuplicate: false,
    openPreviewBeforeSaving: true,
    furiganaFormat: 'ruby_html',
    highlightTargetInSentence: true,
    includeScreenshot: true,
    screenshotFormat: 'webp',
    screenshotMaxHeight: 480,
    screenshotQuality: 0.82,
    includeAudio: true,
    autoTranslate: true,
    translationProvider: 'openrouter',
    translationModel: 'openai/gpt-4.1-mini',
    translationTargetLang: 'en',
    autoUpgradeDuplicates: true,
    twoWaySyncEnabled: true,
    matureIntervalDays: 21,
    leechLapseThreshold: 2,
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
  subtitles: {
    jimakuApiKey: '',
    shareKotoMesh: true,
  },
};

export interface DictionarySense {
  definitions: string[];
  partsOfSpeech: string[];
}

export interface DictionaryEntry {
  word: string;
  reading: string;
  altForms?: string[];
  senses: DictionarySense[];
  jlpt?: string[];
  isCommon?: boolean;
  usuallyKana?: boolean;
  inflectionRules?: string[];
  source: 'local' | 'yomitan' | 'jisho';
  dictionaryName?: string;
}

export interface LookupContext {
  sentence?: string;
  pos?: string;
  posDetail?: string;
  conjugatedType?: string;
  prevSurface?: string;
  prevPos?: string;
  nextSurface?: string;
  nextPos?: string;
}

export interface YomitanDictMeta {
  id: string;
  title: string;
  revision: string;
  entryCount: number;
  importedAt: number;
}

export interface FlashbackMemory {
  id: string;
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
  createdAt: number;
}

export interface MonolingualGloss {
  word: string;
  glossJp: string;
  exampleJp?: string;
  knownBand?: string;
  providerUsed?: string;
  model?: string;
  cached?: boolean;
}

export interface EpisodeProfile {
  mediaKey: string;
  title: string;
  titleNorm: string;
  platform: 'netflix' | 'youtube' | 'prime' | 'other';
  totalWords: number;
  cueCount: number;
  /** Non-expressive lemma frequency histogram (zero subtitle text) */
  lemmas: Record<string, number>;
  /** Deduplicated lemma sets per cue for fast client-side 1T calculation */
  cueLemmaLists: string[][];
  updatedAt: number;
}

export interface EpisodeRadarScore {
  mediaKey: string;
  title: string;
  knownPercent: number;
  oneTargetCount: number;
  unknownUniqueCount: number;
  totalWords: number;
  cueCount: number;
}

export interface PodcastEpisodeSummary {
  id: string;
  kind: 'condensed' | 'anki_booster';
  title: string;
  showTitle: string;
  durationSec: number;
  lineCount: number;
  bytes: number;
  mimeType: string;
  audioUrl?: string;
  createdAt: number;
}

export interface PodcastFeedInfo {
  token: string;
  rssUrl: string;
  episodes: PodcastEpisodeSummary[];
}

export interface KotoMeshTranscript {
  mediaKey: string;
  language: TargetLanguage;
  title: string;
  model: string;
  durationSec: number;
  cues: SubtitleLine[];
  avgOffsetSec: number;
  offsetVoteCount: number;
  contributorCount: number;
  hitCount: number;
  updatedAt: number;
}

export interface PixelRubyRegion {
  text: string;
  reading?: string;
  /** Normalized [ymin, xmin, ymax, xmax] in 0..1000 coordinates */
  bbox: [number, number, number, number];
  vertical?: boolean;
  confidence?: number;
}

export interface SceneOcrResult {
  regions: PixelRubyRegion[];
  providerUsed?: string;
  model?: string;
  cached?: boolean;
}

export interface YouTubeCaptionTrackInfo {
  baseUrl: string;
  languageCode: string;
  name: string;
  isAutoGenerated: boolean;
}

export interface Token {
  surface: string;
  baseForm: string;
  reading?: string;
  isWord: boolean;
  hasKanji: boolean;
  status: WordStatus;
  /** Morphological part-of-speech from MeCab/IPADIC (e.g. '動詞', '名詞', '副詞') */
  pos?: string;
  /** Morphological POS sub-category from MeCab/IPADIC (e.g. '自立', 'サ変接続', '形容動詞語幹') */
  posDetail?: string;
  /** Conjugation class from MeCab/IPADIC (e.g. '五段・カ行イ音便', '一段') */
  conjugatedType?: string;
  /** True when this token represents a matched multi-word expression or grammar pattern */
  isMwe?: boolean;
  /** Concise gloss for matched MWE / grammar patterns */
  mweMeaning?: string;
  /** Optional JLPT level tag (e.g. 'N2', 'N1') for matched MWE patterns */
  mweJlpt?: string;
  /** True when the word is flagged as a recent Anki lapse / leech */
  isLeech?: boolean;
  /** Current Anki interval in days (from two-way AnkiConnect sync) */
  ankiInterval?: number;
}

export interface SpeakerSegment {
  speaker: number;
  text: string;
}

export interface SubtitleLine {
  id: string;
  text: string;
  timestampMs: number;
  /** Video currentTime in seconds when spoken/displayed */
  videoTimeSec?: number;
  /** End time in seconds (for SRT/VTT subtitles) */
  endTimeSec?: number;
  source: 'live-stt' | 'file' | 'demo';
  latencyMs?: number;
  /** Measured silence gap (ms) before this spoken segment started */
  silenceGapMs?: number;
  /** True for live streaming interim results that refine in-place before finalizing */
  isInterim?: boolean;
  /** Real speaker-diarized segments (e.g. from Deepgram diarize=true) */
  segments?: SpeakerSegment[];
}

export interface VocabEntry {
  word: string;
  reading: string;
  meaning: string;
  status: WordStatus;
  encounters: number;
  firstSeenAt: number;
  updatedAt: number;
  /** Latest known Anki interval in days (from two-way AnkiConnect sync) */
  ankiInterval?: number;
  /** Total Anki lapses for this word */
  ankiLapses?: number;
  /** True when card is currently a leech or in relearning after a lapse */
  isLeech?: boolean;
  /** Timestamp of last AnkiConnect sync for this entry */
  ankiSyncedAt?: number;
}

export interface SubtextAnalysis {
  whoToWhom: string;
  registerShift: string;
  whyItStings: string;
  literalVsActual?: string;
  providerUsed?: string;
  model?: string;
  cached?: boolean;
}

export interface PendingAnkiCard {
  id: string;
  /** Linked Convex minedCards document ID once mirrored to cloud */
  cloudCardId?: string;
  card: MinedCard;
  createdAt: number;
  attempts: number;
  lastError?: string;
}

export interface AnkiSyncSummary {
  syncedAt: number;
  cardsScanned: number;
  graduatedKnown: number;
  markedLearning: number;
  leechesDetected: number;
  flushedOutbox: number;
  error?: string;
}

export interface RmsFrameSample {
  videoTimeSec: number;
  rms: number;
}

export interface AcousticSyncResult {
  offsetSec: number;
  confidence: number;
  matchedCues: number;
  samplesUsed: number;
}

export interface MinedCard {
  id: string;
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
  hasScreenshot?: boolean;
  screenshotUrl?: string;
  screenshotDataUrl?: string;
  screenshotFormat?: ScreenshotFormat;
  hasAudio?: boolean;
  audioUrl?: string;
  audioBase64?: string;
  audioMimeType?: string;
  createdAt: number;
  ankiNoteId?: number;
  ankiSentAt?: number;
}

export type CaptureState =
  | { status: 'idle' }
  | { status: 'starting' }
  | { status: 'buffering'; tabId: number }
  | {
      status: 'prescanning';
      tabId: number;
      phase: 'scanning' | 'finalizing';
      playbackRate: number;
      currentTimeSec: number;
      durationSec: number;
      progress: number;
      chunksCompleted: number;
      chunksTotal: number;
      linesGenerated: number;
    }
  | { status: 'listening'; tabId: number; lastActivityAt?: number; lastLatencyMs?: number }
  | { status: 'transcribing'; tabId: number; lastLatencyMs?: number }
  | { status: 'error'; message: string };

export type ExtensionMessage =
  | { type: 'START_CAPTURE'; tabId?: number }
  | { type: 'START_AUDIO_BUFFER'; tabId?: number; silent?: boolean }
  | { type: 'STOP_CAPTURE'; tabId?: number }
  | { type: 'GET_CAPTURE_STATE'; tabId?: number }
  | { type: 'CAPTURE_STATE_CHANGED'; state: CaptureState; tabId?: number }
  | { type: 'SUBTITLE_RECEIVED'; subtitle: SubtitleLine; tabId?: number }
  | {
      type: 'LOOKUP_WORD';
      word: string;
      surface?: string;
      exactOnly?: boolean;
      context?: LookupContext;
    }
  | { type: 'TOKENIZE_TEXT'; text: string }
  | {
      type: 'TRANSLATE_SENTENCE';
      sentence: string;
      targetWord?: string;
      contextBefore?: string[];
      contextAfter?: string[];
      showTitle?: string;
    }
  | { type: 'CAPTURE_SCREENSHOT' }
  | { type: 'REQUEST_RECENT_AUDIO'; durationMs?: number; startTimeSec?: number; endTimeSec?: number }
  | {
      type: 'VIDEO_TIME_SYNC';
      currentTimeSec: number;
      playing: boolean;
      playbackRate: number;
      sentAtMs: number;
      seeked?: boolean;
    }
  | {
      type: 'OFFSCREEN_VIDEO_SYNC';
      tabId: number;
      currentTimeSec: number;
      playing: boolean;
      playbackRate: number;
      sentAtMs: number;
      seeked?: boolean;
    }
  | {
      type: 'SET_CLIP_CAPTURE_MODE';
      active: boolean;
      playbackRate?: number;
      unpitched?: boolean;
      startNewSegment?: boolean;
    }
  | {
      type: 'OFFSCREEN_SET_CLIP_CAPTURE_MODE';
      tabId: number;
      active: boolean;
      playbackRate?: number;
      unpitched?: boolean;
      startNewSegment?: boolean;
    }
  | {
      type: 'OFFSCREEN_START_AUDIO';
      streamId: string;
      tabId: number;
      settings: SttSettings;
      mode: 'live_stt' | 'buffer_only' | 'prescan';
      playbackRate?: number;
    }
  | { type: 'OFFSCREEN_SET_MODE'; mode: 'buffer_only' | 'prescan'; playbackRate?: number }
  | {
      type: 'OFFSCREEN_PRESCAN_SYNC';
      currentTimeSec: number;
      playbackRate: number;
      playing: boolean;
      flushNow?: boolean;
    }
  | { type: 'OFFSCREEN_STOP_AUDIO' }
  | { type: 'OFFSCREEN_GET_STATE' }
  | { type: 'OFFSCREEN_CAPTURE_ENDED'; tabId: number }
  | { type: 'OFFSCREEN_UPDATE_SETTINGS'; settings: SttSettings }
  | { type: 'OFFSCREEN_AUDIO_CHUNK'; tabId: number; audioBase64: string; mimeType: string; durationMs: number; rms: number; silenceGapMs: number }
  | {
      type: 'OFFSCREEN_PRESCAN_CHUNK';
      tabId: number;
      audioBase64: string;
      mimeType: string;
      chunkStartSec: number;
      chunkEndSec: number;
      chunkIndex: number;
      rms: number;
    }
  | { type: 'OFFSCREEN_GET_RECENT_AUDIO'; durationMs?: number; startTimeSec?: number; endTimeSec?: number }
  | { type: 'PRESCAN_START_VIDEO'; targetRate: number }
  | { type: 'PRESCAN_STOP_VIDEO'; rewindToStart?: boolean }
  | {
      type: 'PRESCAN_VIDEO_STATUS';
      currentTimeSec: number;
      durationSec: number;
      playbackRate: number;
      playing: boolean;
      ended: boolean;
    }
  | { type: 'ANKI_REQUEST'; action: string; params?: Record<string, unknown>; url?: string }
  | { type: 'JIMAKU_SEARCH'; query: string }
  | { type: 'JIMAKU_LIST_FILES'; entryId: number; episode?: number }
  | { type: 'JIMAKU_DOWNLOAD'; url: string }
  | { type: 'NETFLIX_FETCH_SUBTITLE'; url: string }
  | { type: 'GET_PAGE_MEDIA_INFO' }
  | { type: 'APPLY_SUBTITLE_TRACK'; track: SavedSubtitleTrack }
  | { type: 'SET_ENABLED'; enabled: boolean }
  | { type: 'BATCH_TRANSCRIBE_CHUNK'; audioBase64: string; mimeType: string; chunkOffsetSec: number }
  | { type: 'OPEN_DASHBOARD'; tab?: 'vocab' | 'subtitles' | 'settings' | 'playground' }
  | { type: 'VOCAB_GET_MAP'; forceRefresh?: boolean }
  | { type: 'VOCAB_GET_STATS' }
  | {
      type: 'VOCAB_SET_STATUS';
      word: string;
      status: WordStatus;
      meta?: { reading?: string; meaning?: string };
    }
  | {
      type: 'VOCAB_BULK_IMPORT';
      entries: Array<{ word: string; status: WordStatus; reading?: string }>;
    }
  | { type: 'VOCAB_INVALIDATE_CACHE' }
  | { type: 'VOCAB_UPDATED' }
  | { type: 'CARDS_GET_LIST'; forceRefresh?: boolean }
  | { type: 'CARDS_GET_COUNT' }
  | {
      type: 'CARDS_CREATE';
      card: {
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
      };
    }
  | { type: 'CARDS_MARK_ANKI_SENT'; cardId: string; ankiNoteId?: number }
  | { type: 'CARDS_DELETE'; cardId: string }
  | { type: 'CARDS_UPDATED' }
  | {
      type: 'ANALYZE_SUBTEXT';
      sentence: string;
      targetWord?: string;
      contextBefore?: string[];
      contextAfter?: string[];
      showTitle?: string;
      screenshotDataUrl?: string;
    }
  | { type: 'OFFSCREEN_GET_RMS_HISTORY'; windowSec?: number }
  | {
      type: 'REQUEST_ACOUSTIC_SYNC';
      cues: Array<{ startSec: number; endSec: number }>;
    }
  | { type: 'ANKI_SYNC_NOW' }
  | { type: 'ANKI_FLUSH_OUTBOX' }
  | { type: 'ANKI_GET_OUTBOX_COUNT' }
  | { type: 'ANKI_GHOST_MINE'; card: MinedCard; autoUpgradeDuplicate?: boolean }
  | { type: 'ARM_AUDIO_SHORTCUT' }
  | { type: 'GET_FLASHBACKS'; word: string; excludeSourceUrl?: string }
  | {
      type: 'GENERATE_MONOLINGUAL_GLOSS';
      word: string;
      reading?: string;
      sentence: string;
      knownSample?: string[];
      knownCount?: number;
    }
  | { type: 'YOMITAN_LIST_DICTS' }
  | { type: 'YOMITAN_DELETE_DICT'; dictId: string }
  | { type: 'UPSERT_EPISODE_PROFILE'; profile: EpisodeProfile }
  | { type: 'QUERY_EPISODE_PROFILES'; mediaKeys?: string[]; titleNorms?: string[] }
  | {
      type: 'OFFSCREEN_EXPORT_CONDENSED_AUDIO';
      cues: Array<{ startSec: number; endSec: number }>;
      title?: string;
    }
  | { type: 'PODCAST_GET_FEED' }
  | { type: 'PODCAST_ROTATE_TOKEN' }
  | {
      type: 'PODCAST_PUBLISH_CONDENSED';
      title: string;
      showTitle: string;
      cues: Array<{ startSec: number; endSec: number }>;
    }
  | { type: 'PODCAST_PUBLISH_ANKI_BOOSTER'; title?: string; hoursBack?: number }
  | { type: 'PODCAST_DELETE_EPISODE'; episodeId: string }
  | { type: 'KOTOMESH_LOOKUP'; mediaKey: string; language?: TargetLanguage }
  | {
      type: 'KOTOMESH_PUBLISH';
      mediaKey: string;
      language?: TargetLanguage;
      title: string;
      model: string;
      durationSec: number;
      cues: SubtitleLine[];
    }
  | { type: 'KOTOMESH_REPORT_OFFSET'; mediaKey: string; language?: TargetLanguage; offsetSec: number }
  | {
      type: 'ANALYZE_SCENE_OCR';
      screenshotDataUrl: string;
      language?: TargetLanguage;
      showTitle?: string;
    }
  | { type: 'YOUTUBE_FETCH_CAPTION'; url: string };
