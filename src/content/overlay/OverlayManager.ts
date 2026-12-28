import tokensCss from '../../styles/tokens.css?raw';
import overlayCss from './overlay.css?raw';
import type {
  AcousticSyncResult,
  AppSettings,
  CaptureState,
  DictionaryEntry,
  FlashbackMemory,
  FuriganaMode,
  KotoMeshTranscript,
  LookupContext,
  MinedCard,
  MonolingualGloss,
  PixelRubyRegion,
  PodcastEpisodeSummary,
  SavedSubtitleTrack,
  SceneOcrResult,
  ScreenshotFormat,
  SubtitleLine,
  SubtextAnalysis,
  TargetLanguage,
  Token,
  VocabEntry,
  WordStatus,
} from '../../types';
import { findCandidateCompounds, findVocabEntry, tokenizeJapanese } from '../../core/tokenizer';
import { getLanguagePack, tokenizeForLanguage } from '../../core/language-pack';
import { buildTokensFromMorphemes, type KuromojiMorpheme } from '../../core/mecab-tokenizer';
import { analyzeCueDifficulty, type CueDifficulty } from '../../core/mwe';
import { projectSceneOcrRegions, type ProjectedRubyBox } from '../../core/pixel-ruby';
import { selectPreferredYouTubeTrack } from '../../core/youtube-subtitles';
import { extractMediaKeyFromUrl } from '../../core/episode-profile';
import { deconjugate } from '../../core/deconjugator';
import { lookupLocal, lookupLocalMatches } from '../../core/dictionary';
import {
  buildLookupContextFromTokens,
  formatEntryPosLabel,
  rankDictionaryMatches,
} from '../../core/match-ranker';
import { parseSubtitleFile, findActiveSubtitlesAtTime, findCueIndexNearTime } from '../../core/subtitle-parser';
import { alignFuriganaSegments } from '../../core/furigana';
import { mergeLiveSubtitle } from '../../core/subtitle-merge';
import { parseMediaTitle } from '../../core/title-parser';
import { DirectVideoAudioBuffer } from '../../core/direct-audio-buffer';
import {
  addMinedCard,
  bindSubtitleTrackToUrl,
  findSubtitleTrackForUrl,
  getSubtitleLibrary,
  markCardSentToAnki,
  normalizeVideoUrlKey,
  saveSettings,
  saveSubtitleTrack,
  setWordStatus,
  updateSubtitleTrackOffset,
} from '../../core/storage';
import type { NetflixSubtitleTrackInfo } from '../../core/netflix-subtitles';
import { exportCardToAnki } from '../../core/anki';
import { captureCleanVideoScreenshot, computeRenderedVideoRect } from '../screenshot';
import type { SiteAdapter } from '../adapters/base';
import { detectYouTubeCaptionTracksInPage } from '../adapters/youtube';
import { escapeHtml, formatSeconds, playBase64Audio, safeSendMessage, stopActiveBase64Audio } from './utils';
import { ClipCaptureController } from './ClipCaptureController';
import { CardCreatorModal, type CardDraft } from './CardCreatorModal';
import { OVERLAY_ICONS } from './icons';

/** How many transcript lines to render above/below the active line in the sidebar browser. */
const BROWSER_WINDOW_LINES = 80;

export class OverlayManager {
  private host: HTMLDivElement;
  private shadow: ShadowRoot;
  private adapter: SiteAdapter;
  private video: HTMLVideoElement | null = null;
  private mountedContainer: HTMLElement | null = null;
  private docListenersAttached = false;

  private settings: AppSettings;
  private vocabMap: Record<string, VocabEntry> = {};
  private readingCache: Record<string, string> = {};
  private matchesCache = new Map<string, DictionaryEntry[]>();
  private morphemeCache = new Map<string, KuromojiMorpheme[]>();
  private pendingMorphemeRequests = new Set<string>();
  private verifiedCompounds = new Set<string>();
  private checkedCompounds = new Set<string>();
  private captureState: CaptureState = { status: 'idle' };

  private committedSubtitle: SubtitleLine | null = null;
  private currentSubtitle: SubtitleLine | null = null;
  private subtitleHistory: SubtitleLine[] = [];
  private loadedFileSubtitles: SubtitleLine[] = [];
  private activeTrackId: string | null = null;
  private activeTrackName: string | null = null;
  private activeTrackSource: SavedSubtitleTrack['source'] | null = null;
  private activeTrackUrlKey: string | null = null;
  private subtitleOffsetSec = 0;
  private lastAutoLoadedUrl = '';
  private lastNormalizedUrlKey = '';
  private userTrackOverrideUrlKey: string | null = null;
  private availableNativeTracks: NetflixSubtitleTrackInfo[] = [];
  private onSelectNativeTrack: ((track: NetflixSubtitleTrackInfo) => Promise<void>) | null = null;
  private onTrackStateChanged: (() => void) | null = null;
  private onTrackLoaded: ((track: SavedSubtitleTrack) => void) | null = null;
  private sidebarMode: 'browser' | 'library' = 'browser';
  private browserActiveIds: Set<string> = new Set();
  private browserWindowRange: { start: number; end: number } | null = null;
  private browserWindowCenterIdx: number | null = null;
  private browserFollowLive = true;
  private browserLinesCache: SubtitleLine[] | null = null;
  private browserLinesById = new Map<string, SubtitleLine>();
  private browserTokenObserver: IntersectionObserver | null = null;
  private browserSearchQuery = '';
  private toolbarCollapsed = false;

  private activeToken: Token | null = null;
  private activePopoverEntry: DictionaryEntry | null = null;
  private activePopoverMatches: DictionaryEntry[] = [];
  private activePopoverMatchIndex = 0;
  private activeLookupContext: LookupContext | undefined = undefined;
  private activePopoverWord: string | null = null;
  private activePopoverReading = '';
  private activePopoverMatchedAlias: string | null = null;
  private activePopoverStatus: WordStatus = 'unknown';
  /** Cue id of the line the open popover's word belongs to (keeps ks-selected across re-renders) */
  private activePopoverCueId: string | null = null;
  private popoverTriggerEl: HTMLElement | null = null;
  private popoverTriggerMeta: { cueId: string | null; surface: string; fromPanel: boolean } | null = null;
  private cardReturnMeta: { cueId: string | null; surface: string; fromPanel: boolean } | null = null;
  private popoverOpenedViaKeyboard = false;
  private popoverPinned = false;
  private popoverPlayingAudio = false;
  private popoverAudioSeq = 0;
  private popoverFlashbackSeq = 0;
  private activePopoverFlashbackWord: string | null = null;
  private activePopoverFlashback: FlashbackMemory | null = null;
  private activeFlashbackAudio: HTMLAudioElement | null = null;
  private popoverPlayingFlashback = false;
  private popoverGlossMode: 'en' | 'jp' = 'en';
  private popoverMonoSeq = 0;
  private activeMonoRequestKey: string | null = null;
  private monolingualCache = new Map<string, MonolingualGloss>();
  private miningInProgress = false;
  private ghostMiningWords = new Set<string>();
  private autoSyncInProgress = false;
  private kotoCastInProgress = false;
  private lastCueDifficulty: CueDifficulty | null = null;
  private lastRenderedTokens: Token[] = [];
  private lastRenderedRows: Array<{ text: string; tokens: Token[]; cue?: SubtitleLine }> = [];
  private subtextOpen = false;
  private subtextRequestSeq = 0;
  private pixelRubyOpen = false;
  private pixelRubyScanning = false;
  private pixelRubyRequestSeq = 0;
  private pixelRubyBoxes: ProjectedRubyBox[] = [];
  private lastSubtextState: {
    sentence: string;
    targetToken: Token | null;
    analysis: SubtextAnalysis | null;
    audioRange: { startTimeSec?: number; endTimeSec?: number; durationMs: number };
  } | null = null;
  private fullscreenIdleTimer: number | null = null;
  private activeRowSentence: string | null = null;
  private activeCuesForCurrentSub: SubtitleLine[] = [];
  private activeRowRange: { startSec: number; endSec: number } | null = null;
  private lastVideoSyncSentAt = 0;
  private pausedByOverlay = false;
  private hoverCloseTimer: number | null = null;
  private hoverSwitchTimer: number | null = null;
  private toastTimer: number | null = null;

  private clipCapture: ClipCaptureController;
  private directAudioBuffer = new DirectVideoAudioBuffer(45);
  private lastSilentAudioArmAt = 0;
  private cardModal!: CardCreatorModal;

  // DOM refs inside Shadow DOM
  private pixelRubyLayerEl!: HTMLDivElement;
  private toolbarEl!: HTMLDivElement;
  private toolbarControlsEl!: HTMLSpanElement;
  private brandBtn!: HTMLButtonElement;
  private toolbarToggleBtn!: HTMLButtonElement;
  private libraryBtn!: HTMLButtonElement;
  private sidebarBtn!: HTMLButtonElement;
  private dotEl!: HTMLSpanElement;
  private toggleCaptureBtn!: HTMLButtonElement;
  private furiganaBtn!: HTMLButtonElement;
  private pixelRubyBtn!: HTMLButtonElement;
  private syncGroupEl!: HTMLSpanElement;
  private syncLabelBtn!: HTMLButtonElement;
  private autoSyncBtn!: HTMLButtonElement;
  private kotoCastBtn!: HTMLButtonElement;
  private statusPillEl!: HTMLSpanElement;
  private subtitleWrapEl!: HTMLDivElement;
  private subtitleBoxEl!: HTMLDivElement;
  private popoverEl!: HTMLDivElement;
  private subtextEl!: HTMLDivElement;
  private sidebarEl!: HTMLDivElement;
  private sidebarFollowHeaderBtn!: HTMLButtonElement;
  private sidebarSearchWrapEl!: HTMLDivElement;
  private sidebarSearchInputEl!: HTMLInputElement;
  private sidebarSearchClearBtn!: HTMLButtonElement;
  private sidebarLibCtaEl!: HTMLDivElement;
  private sidebarListEl!: HTMLDivElement;
  private toastEl!: HTMLDivElement;
  private fileInputEl!: HTMLInputElement;
  private modalBackdropEl!: HTMLDivElement;

  constructor(adapter: SiteAdapter, settings: AppSettings, vocabMap: Record<string, VocabEntry>) {
    this.adapter = adapter;
    this.settings = settings;
    this.vocabMap = vocabMap;
    this.toolbarCollapsed = Boolean(settings.overlay.toolbarCollapsed);
    this.popoverGlossMode = settings.overlay.monolingualGlossDefault ? 'jp' : 'en';

    this.clipCapture = new ClipCaptureController({
      getVideo: () => this.video,
      getCaptureState: () => this.captureState,
      emitVideoTimeSync: (force, seeked) => this.emitVideoTimeSync(force, seeked),
      showToast: (msg) => this.showToast(msg),
      getLocalFallbackAudio: (range) => this.directAudioBuffer.extractAudio(range),
    });

    this.host = document.createElement('div');
    this.host.id = 'kotostream-overlay-host';
    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.buildDom();
    this.applyOverlayStyles();
  }

  private buildDom() {
    const style = document.createElement('style');
    style.textContent = `${tokensCss}\n${overlayCss}`;
    this.shadow.appendChild(style);

    // PixelRuby Scene OCR Layer (rendered beneath toolbar, popover & modals)
    this.pixelRubyLayerEl = document.createElement('div');
    this.pixelRubyLayerEl.className = 'ks-pixelruby-layer';
    this.pixelRubyLayerEl.setAttribute('aria-label', 'PixelRuby Scene OCR overlay');
    this.shadow.appendChild(this.pixelRubyLayerEl);

    // Toolbar
    this.toolbarEl = document.createElement('div');
    this.toolbarEl.className = 'ks-toolbar';
    this.toolbarEl.setAttribute('role', 'toolbar');
    this.toolbarEl.setAttribute('aria-label', 'KotoStream controls');
    this.toolbarEl.innerHTML = `
      <button type="button" class="ks-brand" data-action="brand-click" title="Toggle KotoStream toolbar (Alt+H)" aria-label="Toggle KotoStream toolbar" aria-expanded="true"><span class="ks-dot" aria-hidden="true"></span><span class="ks-brand-name">KotoStream</span></button>
      <span class="ks-toolbar-controls">
        <span class="ks-toolbar-sep" aria-hidden="true"></span>
        <button type="button" class="ks-btn ks-btn-primary" data-action="toggle-capture" title="Silently pre-scan episode at 4x to generate Japanese subtitles">${OVERLAY_ICONS.sparkles} AI Pre-Scan</button>
        <span class="ks-toolbar-sep" aria-hidden="true"></span>
        <button type="button" class="ks-btn" data-action="toggle-furigana" title="Cycle Furigana mode (Alt+F)" aria-label="Furigana: Smart (Alt+F)"><span class="ks-btn-prefix">Furigana: </span><span class="ks-btn-prefix-short" aria-hidden="true">Furi: </span>Smart</button>
        <button type="button" class="ks-btn ks-btn-pixelruby" data-action="toggle-pixelruby" title="PixelRuby Scene OCR (Alt+X)" aria-label="PixelRuby Scene OCR (Alt+X)" aria-pressed="false">${OVERLAY_ICONS.scan} OCR</button>
        <button type="button" class="ks-btn" data-action="toggle-library" title="Saved Subtitle Library &amp; Jimaku" aria-expanded="false">Library</button>
        <button type="button" class="ks-btn ks-btn-icon" data-action="load-file" title="Load .srt, .vtt, or .ass Japanese subtitles" aria-label="Load subtitle file">${OVERLAY_ICONS.upload}</button>
        <span class="ks-sync-group" role="group" aria-label="Subtitle timing sync">
          <button type="button" class="ks-btn" data-action="sync-minus" title="Show subtitles 0.5s earlier">-0.5s</button>
          <button type="button" class="ks-btn" data-action="sync-reset" title="Click to reset sync offset to 0s">0.0s</button>
          <button type="button" class="ks-btn" data-action="sync-plus" title="Delay subtitles by 0.5s">+0.5s</button>
          <button type="button" class="ks-btn ks-btn-autosync" data-action="sync-auto" title="Auto-sync subtitles to dialogue audio" aria-label="Auto-sync subtitles to dialogue audio">${OVERLAY_ICONS.zap} Auto</button>
          <button type="button" class="ks-btn ks-btn-kotocast" data-action="export-kotocast" title="Export KotoCast Condensed Audio" aria-label="Export KotoCast Condensed Audio">🎙 Cast</button>
        </span>
        <span class="ks-toolbar-sep" aria-hidden="true"></span>
        <button type="button" class="ks-btn" data-action="toggle-sidebar" title="Subtitle browser — browse past &amp; upcoming lines (Alt+S)" aria-expanded="false">Subtitles</button>
        <button type="button" class="ks-btn ks-btn-icon" data-action="open-settings" title="Settings &amp; Anki" aria-label="Settings &amp; Anki">${OVERLAY_ICONS.settings}</button>
        <span class="ks-status-pill" aria-live="polite"></span>
      </span>
      <button type="button" class="ks-btn ks-btn-icon" data-action="toggle-toolbar" title="Collapse toolbar (Alt+H)" aria-label="Collapse toolbar" aria-expanded="true">${OVERLAY_ICONS.chevronRight}</button>
    `;
    this.shadow.appendChild(this.toolbarEl);

    this.dotEl = this.toolbarEl.querySelector('.ks-dot')!;
    this.brandBtn = this.toolbarEl.querySelector('.ks-brand')!;
    this.toolbarControlsEl = this.toolbarEl.querySelector('.ks-toolbar-controls')!;
    this.toolbarToggleBtn = this.toolbarEl.querySelector('[data-action="toggle-toolbar"]')!;
    this.libraryBtn = this.toolbarEl.querySelector('[data-action="toggle-library"]')!;
    this.sidebarBtn = this.toolbarEl.querySelector('[data-action="toggle-sidebar"]')!;
    this.toggleCaptureBtn = this.toolbarEl.querySelector('[data-action="toggle-capture"]')!;
    this.furiganaBtn = this.toolbarEl.querySelector('[data-action="toggle-furigana"]')!;
    this.pixelRubyBtn = this.toolbarEl.querySelector('[data-action="toggle-pixelruby"]')!;
    this.syncGroupEl = this.toolbarEl.querySelector('.ks-sync-group')!;
    this.syncLabelBtn = this.toolbarEl.querySelector('[data-action="sync-reset"]')!;
    this.autoSyncBtn = this.toolbarEl.querySelector('[data-action="sync-auto"]')!;
    this.kotoCastBtn = this.toolbarEl.querySelector('[data-action="export-kotocast"]')!;
    this.statusPillEl = this.toolbarEl.querySelector('.ks-status-pill')!;

    this.fileInputEl = document.createElement('input');
    this.fileInputEl.type = 'file';
    this.fileInputEl.accept = '.srt,.vtt,.ass';
    this.fileInputEl.style.display = 'none';
    this.shadow.appendChild(this.fileInputEl);

    // Subtitle display
    this.subtitleWrapEl = document.createElement('div');
    this.subtitleWrapEl.className = 'ks-subtitle-wrap';
    this.subtitleBoxEl = document.createElement('div');
    this.subtitleBoxEl.className = 'ks-subtitle-box ks-empty';
    this.subtitleWrapEl.appendChild(this.subtitleBoxEl);
    this.shadow.appendChild(this.subtitleWrapEl);

    // Dictionary Popover
    this.popoverEl = document.createElement('div');
    this.popoverEl.className = 'ks-popover';
    this.popoverEl.setAttribute('role', 'dialog');
    this.popoverEl.setAttribute('aria-label', 'Dictionary definition');
    this.popoverEl.tabIndex = -1;
    this.shadow.appendChild(this.popoverEl);

    // Subtext Lens Floating Card (X Hotkey)
    this.subtextEl = document.createElement('div');
    this.subtextEl.className = 'ks-subtext-lens';
    this.subtextEl.setAttribute('role', 'dialog');
    this.subtextEl.setAttribute('aria-label', 'Subtext Lens');
    this.subtextEl.tabIndex = -1;
    this.shadow.appendChild(this.subtextEl);

    // Sidebar — Migaku-style full transcript browser (past + upcoming lines) & Library
    this.sidebarEl = document.createElement('div');
    this.sidebarEl.className = 'ks-sidebar';
    this.sidebarEl.setAttribute('role', 'complementary');
    this.sidebarEl.setAttribute('aria-label', 'Subtitle browser');
    this.sidebarEl.innerHTML = `
      <div class="ks-sidebar-header">
        <span>Subtitles</span>
        <div class="ks-sidebar-header-actions">
          <button type="button" class="ks-btn ks-btn-icon ks-btn-active" data-action="toggle-follow-live" aria-pressed="true" title="Auto-scroll to current subtitle (on)" aria-label="Auto-scroll to current subtitle">${OVERLAY_ICONS.followDown}</button>
          <button type="button" class="ks-btn ks-btn-icon" data-action="close-sidebar" aria-label="Close sidebar">${OVERLAY_ICONS.close}</button>
        </div>
      </div>
      <div class="ks-sidebar-search-wrap">
        ${OVERLAY_ICONS.search}
        <input class="ks-sidebar-search" type="text" placeholder="Filter episode lines…" aria-label="Filter subtitle lines" />
        <button type="button" class="ks-btn ks-btn-icon ks-search-clear ks-hidden" data-action="clear-search" aria-label="Clear filter" title="Clear filter">${OVERLAY_ICONS.close}</button>
      </div>
      <div class="ks-sidebar-lib-cta ks-hidden">
        <button type="button" class="ks-btn ks-btn-primary ks-btn-full" data-action="open-subtitles-dashboard">
          Search Jimaku / Pre-Generate Subtitles
        </button>
      </div>
      <div class="ks-sidebar-list"></div>
    `;
    this.sidebarFollowHeaderBtn = this.sidebarEl.querySelector('[data-action="toggle-follow-live"]')!;
    this.sidebarSearchWrapEl = this.sidebarEl.querySelector('.ks-sidebar-search-wrap')!;
    this.sidebarSearchInputEl = this.sidebarEl.querySelector('.ks-sidebar-search')!;
    this.sidebarSearchClearBtn = this.sidebarEl.querySelector('[data-action="clear-search"]')!;
    this.sidebarLibCtaEl = this.sidebarEl.querySelector('.ks-sidebar-lib-cta')!;
    this.sidebarListEl = this.sidebarEl.querySelector('.ks-sidebar-list')!;
    this.shadow.appendChild(this.sidebarEl);

    // Toast
    this.toastEl = document.createElement('div');
    this.toastEl.className = 'ks-toast';
    this.toastEl.setAttribute('role', 'status');
    this.toastEl.setAttribute('aria-live', 'polite');
    this.shadow.appendChild(this.toastEl);

    // Migaku-style Card Creator Modal
    this.modalBackdropEl = document.createElement('div');
    this.modalBackdropEl.className = 'ks-modal-backdrop';
    this.shadow.appendChild(this.modalBackdropEl);

    this.cardModal = new CardCreatorModal(this.modalBackdropEl, {
      getAnkiSettings: () => this.settings.anki,
      fetchTranslation: (sentence, targetWord) => this.fetchSentenceTranslation(sentence, targetWord),
      captureScreenshot: () => this.captureVideoFrame(),
      commitDraft: (draft) => this.commitCardDraft(draft),
      showToast: (msg) => this.showToast(msg),
      onClose: () => this.handleCardModalClose(),
    });

    this.bindEvents();
    this.applyToolbarCollapsedDom();
    this.updateFuriganaLabel();
  }

  private handleDocumentClick = (e: MouseEvent) => {
    if (!this.host.contains(e.target as Node)) {
      this.closePopover();
    }
  };

  private isEditableEventTarget(e: KeyboardEvent): boolean {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const target = (path[0] ?? e.target) as HTMLElement | null;
    if (!target || !(target instanceof HTMLElement)) return false;
    return (
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable ||
      Boolean(target.closest('[contenteditable="true"]'))
    );
  }

  private handleDocumentKeyDown = (e: KeyboardEvent) => {
    if (!this.settings.enabled || this.cardModal.isOpen) return;
    if (e.isComposing || e.keyCode === 229) return;

    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const actualTarget = (path[0] ?? e.target) as HTMLElement | null;

    if (e.key === 'Escape') {
      if (actualTarget === this.sidebarSearchInputEl) return;
      if (this.subtextOpen) {
        e.preventDefault();
        e.stopPropagation();
        this.closeSubtextLens();
        return;
      }
      if (this.popoverEl.classList.contains('ks-open')) {
        e.preventDefault();
        e.stopPropagation();
        this.closePopover(true);
        return;
      }
      if (this.pixelRubyOpen || this.pixelRubyScanning) {
        e.preventDefault();
        e.stopPropagation();
        this.clearPixelRubyLayer();
        return;
      }
      if (this.sidebarEl.classList.contains('ks-open')) {
        e.preventDefault();
        e.stopPropagation();
        const returnBtn = this.sidebarMode === 'library' ? this.libraryBtn : this.sidebarBtn;
        this.setSidebarOpen(false);
        returnBtn.focus();
        return;
      }
    }

    if (this.isEditableEventTarget(e)) return;

    const noModifiers = !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;

    if (noModifiers) {
      // Popover Power-User Hotkeys (1-4 status, M instant ghost-mine)
      if (this.popoverEl.classList.contains('ks-open') && this.activeToken) {
        if (e.key === '1' || e.key === '2' || e.key === '3' || e.key === '4') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          const statusByKey: Record<string, WordStatus> = {
            '1': 'known',
            '2': 'learning',
            '3': 'unknown',
            '4': 'ignored',
          };
          void this.applyPopoverWordStatus(statusByKey[e.key]);
          return;
        }
        if (e.code === 'KeyM') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          void this.triggerGhostMineFromHotkey();
          return;
        }
      }

      const hasSubtitleContext =
        Boolean(this.currentSubtitle?.text.trim()) ||
        this.popoverEl.classList.contains('ks-open') ||
        this.loadedFileSubtitles.length > 0 ||
        this.subtitleHistory.length > 0;

      // Zero-Click 1T Ghost-Mining (M)
      if (e.code === 'KeyM' && hasSubtitleContext) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        void this.triggerGhostMineFromHotkey();
        return;
      }

      // Subtext Lens toggle (X)
      if (e.code === 'KeyX') {
        if (this.subtextOpen) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          this.closeSubtextLens();
          return;
        }
        if (hasSubtitleContext) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          void this.openSubtextLens();
          return;
        }
      }
    }

    if (!e.altKey || e.ctrlKey || e.metaKey) return;

    switch (e.code) {
      case 'KeyF':
        e.preventDefault();
        void this.cycleFuriganaMode();
        break;
      case 'KeyS':
        e.preventDefault();
        this.toggleSubtitleBrowser();
        break;
      case 'KeyH':
        e.preventDefault();
        this.toggleToolbarCollapsed();
        break;
      case 'KeyR':
        e.preventDefault();
        this.replayCurrentSubtitle();
        break;
      case 'KeyX':
        e.preventDefault();
        e.stopPropagation();
        void this.togglePixelRuby();
        break;
      case 'BracketLeft':
        e.preventDefault();
        this.jumpRelativeCue(-1);
        break;
      case 'BracketRight':
        e.preventDefault();
        this.jumpRelativeCue(1);
        break;
    }
  };

  private applyToolbarCollapsedDom() {
    this.toolbarEl.classList.toggle('ks-collapsed', this.toolbarCollapsed);
    this.toolbarToggleBtn.innerHTML = this.toolbarCollapsed
      ? OVERLAY_ICONS.chevronLeft
      : OVERLAY_ICONS.chevronRight;
    const label = this.toolbarCollapsed ? 'Expand toolbar (Alt+H)' : 'Collapse toolbar (Alt+H)';
    this.toolbarToggleBtn.title = label;
    this.toolbarToggleBtn.setAttribute('aria-label', label);
    this.toolbarToggleBtn.setAttribute('aria-expanded', String(!this.toolbarCollapsed));
    this.brandBtn.setAttribute('aria-expanded', String(!this.toolbarCollapsed));
    if (!this.toolbarCollapsed) {
      window.requestAnimationFrame(() => this.syncToolbarOverflowMask());
    }
  }

  private toggleToolbarCollapsed(force?: boolean, persist = true) {
    this.toolbarCollapsed = force ?? !this.toolbarCollapsed;
    this.applyToolbarCollapsedDom();
    if (persist) {
      this.settings = {
        ...this.settings,
        overlay: { ...this.settings.overlay, toolbarCollapsed: this.toolbarCollapsed },
      };
      void saveSettings(this.settings);
    }
  }

  private clearFullscreenIdleTimer() {
    if (this.fullscreenIdleTimer !== null) {
      clearTimeout(this.fullscreenIdleTimer);
      this.fullscreenIdleTimer = null;
    }
  }

  private resetFullscreenIdleTimer() {
    this.clearFullscreenIdleTimer();
    this.toolbarEl.classList.remove('ks-toolbar-idle');
    if (!document.fullscreenElement) return;

    this.fullscreenIdleTimer = window.setTimeout(() => {
      this.fullscreenIdleTimer = null;
      if (!document.fullscreenElement) return;
      if (
        this.sidebarEl.classList.contains('ks-open') ||
        this.popoverEl.classList.contains('ks-open') ||
        this.subtextOpen ||
        this.pixelRubyOpen ||
        this.pixelRubyScanning ||
        this.cardModal.isOpen ||
        this.toolbarEl.matches(':hover') ||
        this.toolbarEl.matches(':focus-within')
      ) {
        return;
      }
      this.toolbarEl.classList.add('ks-toolbar-idle');
    }, 3000);
  }

  private handleDocumentMouseMove = () => {
    if (!document.fullscreenElement) return;
    this.resetFullscreenIdleTimer();
  };

  private handleFullscreenChange = () => {
    this.resetFullscreenIdleTimer();
  };

  private updateSidebarToolbarStates(open: boolean) {
    const libraryOpen = open && this.sidebarMode === 'library';
    const browserOpen = open && this.sidebarMode === 'browser';
    this.libraryBtn.classList.toggle('ks-btn-active', libraryOpen);
    this.libraryBtn.setAttribute('aria-expanded', String(libraryOpen));
    this.sidebarBtn.classList.toggle('ks-btn-active', browserOpen);
    this.sidebarBtn.setAttribute('aria-expanded', String(browserOpen));
    this.sidebarEl.setAttribute('aria-label', libraryOpen ? 'Subtitle library' : 'Subtitle browser');
  }

  private setSidebarOpen(open: boolean) {
    this.sidebarEl.classList.toggle('ks-open', open);
    this.subtitleWrapEl.classList.toggle('ks-sidebar-open', open);
    this.subtextEl.classList.toggle('ks-sidebar-open', open);
    this.toastEl.classList.toggle('ks-sidebar-open', open);
    this.updateSidebarToolbarStates(open);
    if (!open && document.fullscreenElement) {
      this.resetFullscreenIdleTimer();
    } else if (open) {
      this.toolbarEl.classList.remove('ks-toolbar-idle');
    }

    if (this.subtextOpen) {
      window.requestAnimationFrame(() => this.positionSubtextLens());
    }

    if (this.popoverEl.classList.contains('ks-open')) {
      if (this.popoverTriggerMeta?.fromPanel && (!open || this.sidebarMode === 'library')) {
        this.closePopover();
      } else if (this.popoverTriggerEl?.isConnected && !this.popoverTriggerMeta?.fromPanel) {
        const anchor = this.popoverTriggerEl;
        window.requestAnimationFrame(() => {
          if (this.popoverEl.classList.contains('ks-open') && anchor.isConnected) {
            this.positionPopoverAboveSubtitles(anchor, false);
          }
        });
      }
    }
  }

  private toggleSubtitleBrowser() {
    if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
      this.setSidebarOpen(false);
    } else {
      this.sidebarMode = 'browser';
      this.setSidebarOpen(true);
      this.renderSubtitleBrowser();
    }
  }

  private jumpRelativeCue(delta: -1 | 1) {
    if (!this.video || this.loadedFileSubtitles.length === 0) return;
    const lines = this.loadedFileSubtitles;
    const curIdx = this.getBrowserActiveIdx(lines);
    const nextIdx = Math.max(0, Math.min(lines.length - 1, curIdx + delta));
    const cue = lines[nextIdx];
    if (cue && cue.videoTimeSec !== undefined) {
      this.browserActiveIds = new Set([cue.id]);
      this.video.currentTime = Math.max(0, cue.videoTimeSec + this.subtitleOffsetSec);
      if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
        this.updateBrowserActive();
      }
    }
  }

  private replayCurrentSubtitle() {
    if (!this.video) return;
    const startSec = this.currentSubtitle?.videoTimeSec;
    if (startSec !== undefined && this.currentSubtitle?.source === 'file') {
      this.video.currentTime = Math.max(0, startSec + this.subtitleOffsetSec);
      if (this.video.paused) {
        void this.video.play().catch(() => {});
      }
    } else if (this.loadedFileSubtitles.length > 0) {
      const idx = this.getBrowserActiveIdx(this.loadedFileSubtitles);
      const cue = this.loadedFileSubtitles[idx];
      if (cue?.videoTimeSec !== undefined) {
        this.video.currentTime = Math.max(0, cue.videoTimeSec + this.subtitleOffsetSec);
        if (this.video.paused) {
          void this.video.play().catch(() => {});
        }
      }
    }
  }

  private handleWindowResize = () => {
    this.syncToolbarOverflowMask();
    if (this.popoverEl.classList.contains('ks-open') && this.popoverTriggerEl?.isConnected) {
      this.positionPopoverAboveSubtitles(
        this.popoverTriggerEl,
        Boolean(this.popoverTriggerMeta?.fromPanel)
      );
    }
    if (this.subtextOpen) {
      this.positionSubtextLens();
    }
  };

  private syncToolbarOverflowMask() {
    const el = this.toolbarControlsEl;
    if (!el) return;
    const hasOverflowLeft = el.scrollLeft > 2;
    const hasOverflowRight = el.scrollWidth - el.clientWidth - el.scrollLeft > 2;
    el.classList.toggle('ks-overflow-left', hasOverflowLeft);
    el.classList.toggle('ks-overflow-right', hasOverflowRight);
  }

  private attachDocumentListeners() {
    if (this.docListenersAttached) return;
    this.docListenersAttached = true;
    document.addEventListener('click', this.handleDocumentClick);
    document.addEventListener('keydown', this.handleDocumentKeyDown, true);
    document.addEventListener('mousemove', this.handleDocumentMouseMove, { passive: true });
    document.addEventListener('fullscreenchange', this.handleFullscreenChange);
    window.addEventListener('resize', this.handleWindowResize);
    window.requestAnimationFrame(() => this.syncToolbarOverflowMask());
    this.resetFullscreenIdleTimer();
  }

  private detachDocumentListeners() {
    if (!this.docListenersAttached) return;
    this.docListenersAttached = false;
    this.clearFullscreenIdleTimer();
    this.toolbarEl.classList.remove('ks-toolbar-idle');
    document.removeEventListener('click', this.handleDocumentClick);
    document.removeEventListener('keydown', this.handleDocumentKeyDown, true);
    document.removeEventListener('mousemove', this.handleDocumentMouseMove);
    document.removeEventListener('fullscreenchange', this.handleFullscreenChange);
    window.removeEventListener('resize', this.handleWindowResize);
  }

  private bindEvents() {
    // Prevent Space / player hotkeys on focused overlay chrome from leaking to YouTube/Prime/Netflix
    const isolateHostPlayerKeys = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.altKey || e.key === 'Escape') return;
      e.stopPropagation();
    };
    for (const surface of [
      this.toolbarEl,
      this.popoverEl,
      this.subtextEl,
      this.sidebarEl,
      this.subtitleBoxEl,
      this.pixelRubyLayerEl,
    ]) {
      surface.addEventListener('keydown', isolateHostPlayerKeys);
      surface.addEventListener('keyup', isolateHostPlayerKeys);
    }

    // Clicking anywhere on overlay chrome outside the popover and word tokens dismisses a pinned popover
    this.shadow.addEventListener('click', (e) => {
      if (!this.popoverEl.classList.contains('ks-open')) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (this.popoverEl.contains(target) ||
          target.closest('.ks-token.ks-word') ||
          target.closest('.ks-pixelruby-token.ks-word'))
      ) {
        return;
      }
      this.closePopover();
    });

    // Trap Tab inside keyboard-opened dictionary popover and let Escape close it cleanly
    this.popoverEl.addEventListener('keydown', (e) => {
      if (!this.popoverEl.classList.contains('ks-open')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closePopover(true);
        return;
      }
      if (e.key === 'Tab') {
        const focusables = Array.from(
          this.popoverEl.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = this.shadow.activeElement instanceof HTMLElement ? this.shadow.activeElement : null;
        if (e.shiftKey) {
          if (!active || active === first || !this.popoverEl.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !this.popoverEl.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    });

    this.toolbarEl.addEventListener('click', (e) => {
      const target = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
      if (!target) return;
      e.stopPropagation();

      switch (target.dataset.action) {
        case 'toggle-capture':
          void this.toggleLiveCapture();
          break;
        case 'toggle-furigana':
          void this.cycleFuriganaMode();
          break;
        case 'toggle-pixelruby':
          void this.togglePixelRuby();
          break;
        case 'toggle-library':
          if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'library') {
            this.setSidebarOpen(false);
          } else {
            this.sidebarMode = 'library';
            this.setSidebarOpen(true);
            void this.renderLibrarySidebar();
          }
          break;
        case 'toggle-sidebar':
          this.toggleSubtitleBrowser();
          break;
        case 'toggle-toolbar':
          this.toggleToolbarCollapsed();
          break;
        case 'brand-click':
          this.toggleToolbarCollapsed();
          break;
        case 'sync-minus':
          void this.adjustSubtitleOffset(-0.5);
          break;
        case 'sync-plus':
          void this.adjustSubtitleOffset(0.5);
          break;
        case 'sync-reset':
          void this.setSubtitleOffset(0);
          break;
        case 'sync-auto':
          void this.runAcousticAutoSync();
          break;
        case 'export-kotocast':
          void this.exportKotoCastCondensedAudio();
          break;
        case 'load-file':
          this.fileInputEl.click();
          break;
        case 'open-settings':
          void safeSendMessage({ type: 'OPEN_DASHBOARD', tab: 'settings' });
          break;
      }
    });

    this.toolbarControlsEl.addEventListener(
      'wheel',
      (e) => {
        if (this.toolbarControlsEl.scrollWidth <= this.toolbarControlsEl.clientWidth) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          this.toolbarControlsEl.scrollLeft += e.deltaY;
          this.syncToolbarOverflowMask();
        }
      },
      { passive: false }
    );
    this.toolbarControlsEl.addEventListener('scroll', () => this.syncToolbarOverflowMask(), { passive: true });

    this.sidebarEl.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('[data-action="close-sidebar"]')) {
        const returnBtn = this.sidebarMode === 'library' ? this.libraryBtn : this.sidebarBtn;
        this.setSidebarOpen(false);
        returnBtn.focus();
        return;
      }
      if (target.closest('[data-action="toggle-follow-live"]')) {
        if (!this.browserFollowLive) {
          this.browserWindowCenterIdx = null;
          this.setBrowserFollow(true);
        } else {
          this.setBrowserFollow(false);
        }
        return;
      }
      const pageBtn = target.closest<HTMLElement>('[data-browser-page]');
      if (pageBtn?.dataset.browserPage) {
        const direction = pageBtn.dataset.browserPage;
        const isEarlier = direction === 'earlier';
        const existingItems = this.sidebarListEl.querySelectorAll<HTMLElement>('.ks-history-item[data-sub-id]');
        const anchorSubId = existingItems.length > 0
          ? (isEarlier ? existingItems[0] : existingItems[existingItems.length - 1]).dataset.subId
          : undefined;
        const lines = this.getBrowserLines();
        const curStart = this.browserWindowRange?.start ?? 0;
        const curEnd = this.browserWindowRange?.end ?? lines.length;
        if (isEarlier) {
          this.browserWindowCenterIdx = Math.max(0, curStart - Math.floor(BROWSER_WINDOW_LINES / 2));
        } else {
          this.browserWindowCenterIdx = Math.min(
            Math.max(0, lines.length - 1),
            curEnd + Math.floor(BROWSER_WINDOW_LINES / 2)
          );
        }
        this.setBrowserFollow(false);
        this.renderSubtitleBrowser();
        const anchorEl = anchorSubId
          ? Array.from(this.sidebarListEl.querySelectorAll<HTMLElement>('.ks-history-item[data-sub-id]')).find(
              (el) => el.dataset.subId === anchorSubId
            )
          : undefined;
        if (anchorEl) {
          anchorEl.scrollIntoView({ block: isEarlier ? 'start' : 'end' });
          const focusTarget =
            anchorEl.querySelector<HTMLElement>('.ks-history-seek') ??
            anchorEl.querySelector<HTMLElement>('.ks-word') ??
            this.sidebarListEl.querySelector<HTMLElement>(`[data-browser-page="${direction}"]`);
          focusTarget?.focus();
        } else {
          this.sidebarListEl.scrollTop = isEarlier ? 0 : this.sidebarListEl.scrollHeight;
          this.sidebarListEl.querySelector<HTMLElement>(`[data-browser-page="${direction}"]`)?.focus();
        }
        return;
      }
      if (target.closest('[data-action="clear-search"]')) {
        this.browserSearchQuery = '';
        this.sidebarSearchInputEl.value = '';
        this.sidebarSearchClearBtn.classList.add('ks-hidden');
        this.sidebarSearchInputEl.focus();
        if (this.sidebarMode === 'browser') {
          this.renderSubtitleBrowser();
        }
        return;
      }
      if (target.closest('[data-action="open-subtitles-dashboard"]')) {
        void safeSendMessage({ type: 'OPEN_DASHBOARD', tab: 'subtitles' });
        return;
      }
      const nativeTrackBtn = target.closest<HTMLElement>('[data-native-track-idx]');
      if (nativeTrackBtn?.dataset.nativeTrackIdx !== undefined) {
        const idx = Number(nativeTrackBtn.dataset.nativeTrackIdx);
        const nativeTrack = this.availableNativeTracks[idx];
        if (nativeTrack && this.onSelectNativeTrack) {
          this.setSidebarOpen(false);
          void this.onSelectNativeTrack(nativeTrack);
        }
        return;
      }
      const trackItem = target.closest<HTMLElement>('[data-track-id]');
      if (trackItem?.dataset.trackId) {
        void this.loadSavedTrackById(trackItem.dataset.trackId);
        return;
      }
      const seekBtn = target.closest<HTMLElement>('[data-seek-sub]');
      const subId =
        seekBtn?.dataset.seekSub ??
        (!target.closest('.ks-token.ks-word')
          ? target.closest<HTMLElement>('.ks-history-item')?.dataset.subId
          : undefined);
      if (subId) {
        this.getBrowserLines();
        const cue = this.browserLinesById.get(subId);
        if (cue) {
          if (cue.videoTimeSec !== undefined && this.video) {
            this.browserActiveIds = new Set([cue.id]);
            this.video.currentTime = Math.max(0, cue.videoTimeSec + this.subtitleOffsetSec);
          }
          if (this.sidebarMode === 'browser') {
            this.setBrowserFollow(true);
          }
        }
      }
    });

    const userScrollHandler = () => {
      if (this.sidebarMode === 'browser') {
        this.setBrowserFollow(false);
      }
    };
    this.sidebarListEl.addEventListener('wheel', userScrollHandler, { passive: true });
    this.sidebarListEl.addEventListener('touchmove', userScrollHandler, { passive: true });
    this.sidebarListEl.addEventListener('mousedown', (e) => {
      // Only treat dragging the scrollbar track as manual scroll, not clicking cue items
      if (e.offsetX > this.sidebarListEl.clientWidth) {
        userScrollHandler();
      }
    });
    this.sidebarListEl.addEventListener('mouseleave', () => {
      if (this.hoverSwitchTimer) {
        clearTimeout(this.hoverSwitchTimer);
        this.hoverSwitchTimer = null;
      }
      this.schedulePopoverClose();
    });

    for (const evt of ['keydown', 'keyup', 'keypress'] as const) {
      this.sidebarSearchInputEl.addEventListener(evt, (e) => {
        e.stopPropagation();
        if (evt === 'keydown' && (e as KeyboardEvent).key === 'Escape') {
          if ((e as KeyboardEvent).isComposing || (e as KeyboardEvent).keyCode === 229) return;
          e.preventDefault();
          if (this.sidebarSearchInputEl.value) {
            this.browserSearchQuery = '';
            this.sidebarSearchInputEl.value = '';
            this.sidebarSearchClearBtn.classList.add('ks-hidden');
            if (this.sidebarMode === 'browser') {
              this.renderSubtitleBrowser();
            }
          } else {
            this.setSidebarOpen(false);
            this.sidebarBtn.focus();
          }
        }
      });
    }
    this.sidebarSearchInputEl.addEventListener('input', () => {
      this.browserSearchQuery = this.sidebarSearchInputEl.value.trim();
      this.sidebarSearchClearBtn.classList.toggle('ks-hidden', !this.sidebarSearchInputEl.value);
      if (this.sidebarMode === 'browser') {
        this.renderSubtitleBrowser();
      }
    });

    this.fileInputEl.addEventListener('change', async () => {
      const file = this.fileInputEl.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = parseSubtitleFile(text);
        if (parsed.length > 0) {
          const saved = await saveSubtitleTrack({
            title: this.adapter.getMediaTitle(),
            fileName: file.name,
            urlKey: window.location.href,
            offsetSec: 0,
            source: 'file',
            cues: parsed,
          });
          this.applyLoadedTrack(saved);
          this.showToast(`Loaded & saved ${parsed.length} lines from ${file.name}`);
        } else {
          this.showToast('No valid cues found in subtitle file');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to load subtitle file';
        this.showToast(msg);
      } finally {
        this.fileInputEl.value = '';
      }
    });

    this.popoverEl.addEventListener('mouseenter', () => {
      if (this.hoverCloseTimer) {
        clearTimeout(this.hoverCloseTimer);
        this.hoverCloseTimer = null;
      }
      if (this.hoverSwitchTimer) {
        clearTimeout(this.hoverSwitchTimer);
        this.hoverSwitchTimer = null;
      }
    });

    this.popoverEl.addEventListener('mouseleave', () => {
      this.schedulePopoverClose();
    });

    this.subtitleBoxEl.addEventListener('mouseleave', () => {
      if (this.hoverSwitchTimer) {
        clearTimeout(this.hoverSwitchTimer);
        this.hoverSwitchTimer = null;
      }
      this.schedulePopoverClose();
    });
  }

  public ensureMounted() {
    if (!this.settings.enabled) return;
    this.syncUrlChange(window.location.href);
    this.attachDocumentListeners();
    this.host.style.display = '';
    const container =
      document.fullscreenElement instanceof HTMLElement
        ? document.fullscreenElement
        : document.body || document.documentElement;

    if (container && (this.mountedContainer !== container || !this.host.isConnected)) {
      container.appendChild(this.host);
      this.mountedContainer = container;
    }
    this.resetFullscreenIdleTimer();
  }

  public syncUrlChange(rawUrl = window.location.href) {
    const nextUrlKey = normalizeVideoUrlKey(rawUrl);
    if (this.lastNormalizedUrlKey && this.lastNormalizedUrlKey !== nextUrlKey) {
      this.userTrackOverrideUrlKey = null;
      this.clearLoadedTrack();
      this.lastNormalizedUrlKey = nextUrlKey;
      this.lastAutoLoadedUrl = '';
    }
  }

  private detachVideoListeners(video: HTMLVideoElement) {
    video.removeEventListener('timeupdate', this.handleVideoTimeUpdate);
    video.removeEventListener('play', this.handleVideoStateSync);
    video.removeEventListener('playing', this.handleVideoStateSync);
    video.removeEventListener('pause', this.handleVideoStateSync);
    video.removeEventListener('waiting', this.handleVideoWaiting);
    video.removeEventListener('seeked', this.handleVideoSeeked);
    video.removeEventListener('ratechange', this.handleVideoStateSync);
  }

  public mount(video: HTMLVideoElement) {
    if (!this.settings.enabled) return;
    if (this.video && this.video !== video) {
      this.detachVideoListeners(this.video);
    }
    this.video = video;
    this.ensureMounted();

    this.detachVideoListeners(video);

    video.addEventListener('timeupdate', this.handleVideoTimeUpdate);
    video.addEventListener('play', this.handleVideoStateSync);
    video.addEventListener('playing', this.handleVideoStateSync);
    video.addEventListener('pause', this.handleVideoStateSync);
    video.addEventListener('waiting', this.handleVideoWaiting);
    video.addEventListener('seeked', this.handleVideoSeeked);
    video.addEventListener('ratechange', this.handleVideoStateSync);
    void this.emitVideoTimeSync(true);
    if (!video.paused && !video.ended) {
      this.ensureAutomaticAudioArmed(video);
    }

    if (this.lastAutoLoadedUrl !== window.location.href) {
      this.lastAutoLoadedUrl = window.location.href;
      const nextUrlKey = normalizeVideoUrlKey(window.location.href);
      if (this.lastNormalizedUrlKey && this.lastNormalizedUrlKey !== nextUrlKey) {
        this.userTrackOverrideUrlKey = null;
        this.clearLoadedTrack();
      }
      this.lastNormalizedUrlKey = nextUrlKey;
      void this.tryAutoLoadSavedTrack();
    }
  }

  public unmount() {
    this.detachDocumentListeners();
    this.pausedByOverlay = false;
    if (this.hoverCloseTimer) {
      clearTimeout(this.hoverCloseTimer);
      this.hoverCloseTimer = null;
    }
    if (this.hoverSwitchTimer) {
      clearTimeout(this.hoverSwitchTimer);
      this.hoverSwitchTimer = null;
    }
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.browserTokenObserver) {
      this.browserTokenObserver.disconnect();
      this.browserTokenObserver = null;
    }
    this.cardModal.close(true);
    this.closePopover();
    this.closeSubtextLens();
    this.clearPixelRubyLayer(false);
    this.setSidebarOpen(false);
    this.lastCueDifficulty = null;
    this.lastRenderedTokens = [];
    this.lastRenderedRows = [];
    this.toastEl.classList.remove('ks-visible');
    this.subtitleBoxEl.classList.add('ks-empty');
    this.subtitleBoxEl.classList.remove('ks-line-known-faded');
    this.subtitleBoxEl.innerHTML = '';
    if (this.video) {
      this.video.removeEventListener('timeupdate', this.handleVideoTimeUpdate);
      this.video.removeEventListener('play', this.handleVideoStateSync);
      this.video.removeEventListener('playing', this.handleVideoStateSync);
      this.video.removeEventListener('pause', this.handleVideoStateSync);
      this.video.removeEventListener('waiting', this.handleVideoWaiting);
      this.video.removeEventListener('seeked', this.handleVideoSeeked);
      this.video.removeEventListener('ratechange', this.handleVideoStateSync);
    }
    this.unmountCleanupAudio();
    this.host.style.display = 'none';
    if (this.host.isConnected) {
      this.host.remove();
    }
    document.querySelectorAll('#kotostream-overlay-host').forEach((el) => el.remove());
    this.mountedContainer = null;
    this.onTrackStateChanged?.();
  }

  public setNativeTrackHandlers(handlers: {
    onSelectNativeTrack?: (track: NetflixSubtitleTrackInfo) => Promise<void>;
    onTrackStateChanged?: () => void;
  }) {
    this.onSelectNativeTrack = handlers.onSelectNativeTrack ?? null;
    this.onTrackStateChanged = handlers.onTrackStateChanged ?? null;
  }

  public setOnTrackLoaded(cb: ((track: SavedSubtitleTrack) => void) | null) {
    this.onTrackLoaded = cb;
  }

  public setAvailableNativeTracks(tracks: NetflixSubtitleTrackInfo[]) {
    this.availableNativeTracks = tracks;
    if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'library') {
      void this.renderLibrarySidebar();
    }
  }

  public hasFullTrackLoaded(): boolean {
    if (this.loadedFileSubtitles.length === 0) return false;
    if (this.activeTrackUrlKey && this.activeTrackUrlKey !== normalizeVideoUrlKey(window.location.href)) {
      return false;
    }
    return true;
  }

  public getActiveNetflixTrackCues(): SubtitleLine[] | null {
    if (this.activeTrackSource !== 'netflix' || !this.hasFullTrackLoaded()) {
      return null;
    }
    return this.loadedFileSubtitles;
  }

  public hasUserTrackOverrideForCurrentUrl(): boolean {
    return this.userTrackOverrideUrlKey === normalizeVideoUrlKey(window.location.href);
  }

  public clearLoadedTrack() {
    this.activeTrackId = null;
    this.activeTrackName = null;
    this.activeTrackSource = null;
    this.activeTrackUrlKey = null;
    this.subtitleOffsetSec = 0;
    this.loadedFileSubtitles = [];
    this.subtitleHistory = [];
    this.currentSubtitle = null;
    this.committedSubtitle = null;
    this.activeCuesForCurrentSub = [];
    this.lastCueDifficulty = null;
    this.lastRenderedTokens = [];
    this.lastRenderedRows = [];
    this.browserActiveIds = new Set();
    this.browserLinesCache = null;
    this.browserWindowRange = null;
    this.browserWindowCenterIdx = null;
    this.clearPixelRubyLayer();
    this.syncGroupEl.classList.remove('ks-visible');
    this.subtitleBoxEl.classList.add('ks-empty');
    this.subtitleBoxEl.classList.remove('ks-line-known-faded');
    this.subtitleBoxEl.innerHTML = '';
    this.updateCaptureButtonAppearance();
    if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
      this.renderSubtitleBrowser();
    }
    this.onTrackStateChanged?.();
  }

  public setNativeDomSubtitle(text: string | null) {
    if (!this.settings.enabled || this.loadedFileSubtitles.length > 0) return;
    if (!text) {
      if (this.currentSubtitle?.id.startsWith('netflix-dom-')) {
        this.currentSubtitle = null;
        this.committedSubtitle = null;
        this.activeCuesForCurrentSub = [];
        this.lastCueDifficulty = null;
        this.lastRenderedTokens = [];
        this.lastRenderedRows = [];
        if (!this.popoverEl.classList.contains('ks-open')) {
          this.activeRowRange = null;
        }
        this.subtitleBoxEl.classList.add('ks-empty');
        this.subtitleBoxEl.classList.remove('ks-line-known-faded');
        this.subtitleBoxEl.innerHTML = '';
      }
      return;
    }

    const now = Date.now();
    const line: SubtitleLine = {
      id: `netflix-dom-${now}`,
      text,
      timestampMs: now,
      videoTimeSec: this.video?.currentTime,
      source: 'demo',
    };
    this.activeCuesForCurrentSub = [line];
    this.setSubtitle(line, false);

    if (this.subtitleHistory[0]?.text !== text) {
      this.subtitleHistory.unshift(line);
      if (this.subtitleHistory.length > 300) {
        this.subtitleHistory.pop();
      }
      this.browserLinesCache = null;
      if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
        this.renderSubtitleBrowser();
      }
    }
  }

  private async tryAutoLoadSavedTrack() {
    if (!this.settings.enabled) return;
    const requestUrlKey = normalizeVideoUrlKey(window.location.href);
    const match = await findSubtitleTrackForUrl(window.location.href);
    if (!this.settings.enabled) return;
    if (normalizeVideoUrlKey(window.location.href) !== requestUrlKey) return;
    if (match && match.cues.length > 0) {
      this.applyLoadedTrack(match);
      this.showToast(`Auto-loaded subtitles: ${match.fileName} (${match.cues.length} lines)`);
      return;
    }

    const targetLang = this.getTargetLanguage();

    // 1. Instant 0ms YouTube Native Captions auto-load
    if (this.adapter.id === 'youtube') {
      try {
        const ytTracks = detectYouTubeCaptionTracksInPage();
        const preferred = selectPreferredYouTubeTrack(ytTracks, targetLang);
        if (preferred) {
          const ytRes = await safeSendMessage<{
            ok?: boolean;
            cues?: SubtitleLine[];
            error?: string;
          }>({
            type: 'YOUTUBE_FETCH_CAPTION',
            url: preferred.baseUrl,
          });
          if (!this.settings.enabled) return;
          if (normalizeVideoUrlKey(window.location.href) !== requestUrlKey) return;
          if (this.hasFullTrackLoaded()) return;

          if (Array.isArray(ytRes?.cues) && ytRes.cues.length > 0) {
            const now = Date.now();
            const ytTrack: SavedSubtitleTrack = {
              id: `youtube:${requestUrlKey}:${preferred.languageCode || targetLang}`,
              title: this.adapter.getMediaTitle(),
              fileName: `${preferred.name} (YouTube)`,
              urlKey: requestUrlKey,
              offsetSec: 0,
              source: 'youtube',
              cues: ytRes.cues,
              createdAt: now,
              updatedAt: now,
            };
            this.applyLoadedTrack(ytTrack);
            this.showToast(`⚡ Loaded YouTube captions (${preferred.name})`);
            return;
          }
        }
      } catch {
        // Non-blocking fallback to KotoMesh
      }
    }

    // 2. KotoMesh community transcript lookup (when enabled)
    if (this.settings.subtitles.shareKotoMesh !== false) {
      try {
        const { mediaKey } = extractMediaKeyFromUrl(window.location.href);
        if (mediaKey && mediaKey !== 'other:') {
          const meshRes = await safeSendMessage<{
            ok?: boolean;
            transcript?: KotoMeshTranscript | null;
            cues?: SubtitleLine[];
            title?: string;
            avgOffsetSec?: number;
            updatedAt?: number;
          }>({
            type: 'KOTOMESH_LOOKUP',
            mediaKey,
            language: targetLang,
          });
          if (!this.settings.enabled) return;
          if (normalizeVideoUrlKey(window.location.href) !== requestUrlKey) return;
          if (this.hasFullTrackLoaded()) return;

          const transcript: KotoMeshTranscript | null =
            meshRes?.transcript ??
            (Array.isArray(meshRes?.cues) && meshRes.cues.length > 0
              ? {
                  mediaKey,
                  language: targetLang,
                  title: meshRes.title || this.adapter.getMediaTitle(),
                  model: 'kotomesh',
                  durationSec: 0,
                  cues: meshRes.cues,
                  avgOffsetSec: meshRes.avgOffsetSec ?? 0,
                  offsetVoteCount: 0,
                  contributorCount: 1,
                  hitCount: 0,
                  updatedAt: meshRes.updatedAt ?? Date.now(),
                }
              : null);

          if (transcript && Array.isArray(transcript.cues) && transcript.cues.length > 0) {
            const now = Date.now();
            const meshTrack: SavedSubtitleTrack = {
              id: `kotomesh:${mediaKey}:${transcript.language || targetLang}`,
              title: transcript.title || this.adapter.getMediaTitle(),
              fileName: `${transcript.title || this.adapter.getMediaTitle()} (KotoMesh)`,
              urlKey: requestUrlKey,
              offsetSec: transcript.avgOffsetSec || 0,
              source: 'kotomesh',
              cues: transcript.cues,
              createdAt: now,
              updatedAt: transcript.updatedAt || now,
            };
            this.applyLoadedTrack(meshTrack);
            this.showToast(`🌐 Loaded KotoMesh subtitles (${transcript.cues.length} lines)`);
            return;
          }
        }
      } catch {
        // Ignore network/lookup failures gracefully
      }
    }

    this.onTrackStateChanged?.();
  }

  public getActiveTrackName(): string | null {
    return this.activeTrackName;
  }

  public applyLoadedTrack(track: SavedSubtitleTrack) {
    const currentUrlKey = normalizeVideoUrlKey(window.location.href);
    if (track.source !== 'netflix' && track.source !== 'youtube' && track.source !== 'kotomesh') {
      this.userTrackOverrideUrlKey = currentUrlKey;
    } else {
      this.userTrackOverrideUrlKey = null;
    }
    this.activeTrackId = track.id;
    this.activeTrackName = track.fileName;
    this.activeTrackSource = track.source;
    this.activeTrackUrlKey = currentUrlKey;
    this.subtitleOffsetSec = track.offsetSec || 0;
    this.loadedFileSubtitles = track.cues;
    this.subtitleHistory = [...track.cues];
    this.browserActiveIds = new Set();
    this.browserLinesCache = null;
    this.browserWindowRange = null;
    this.browserWindowCenterIdx = null;
    this.setBrowserFollow(true);
    this.browserSearchQuery = '';
    this.sidebarSearchInputEl.value = '';
    this.sidebarSearchClearBtn.classList.add('ks-hidden');
    this.syncGroupEl.classList.add('ks-visible');
    this.updateSyncLabel();
    this.updateCaptureButtonAppearance();
    this.syncFileSubtitleToVideo();
    if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
      this.renderSubtitleBrowser();
    } else if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'library') {
      void this.renderLibrarySidebar();
    }
    window.requestAnimationFrame(() => this.syncToolbarOverflowMask());
    this.onTrackStateChanged?.();
    this.onTrackLoaded?.(track);
  }

  private async loadSavedTrackById(trackId: string) {
    const lib = await getSubtitleLibrary();
    const track = lib.find((t) => t.id === trackId);
    if (!track) return;
    await bindSubtitleTrackToUrl(track.id, window.location.href);
    this.applyLoadedTrack(track);
    this.setSidebarOpen(false);
    this.showToast(`Synced “${track.fileName}” to this episode!`);
  }

  private async setSubtitleOffset(offsetSec: number, toastMessage?: string) {
    this.subtitleOffsetSec = Math.round(offsetSec * 100) / 100;
    this.updateSyncLabel();
    this.syncFileSubtitleToVideo();
    if (this.activeTrackId) {
      await updateSubtitleTrackOffset(this.activeTrackId, this.subtitleOffsetSec);
    }
    this.showToast(toastMessage ?? `Subtitle sync: ${this.formatOffset(this.subtitleOffsetSec)}`);
  }

  private async adjustSubtitleOffset(deltaSec: number) {
    const next = Math.round((this.subtitleOffsetSec + deltaSec) * 10) / 10;
    await this.setSubtitleOffset(next);
  }

  private async runAcousticAutoSync() {
    if (this.autoSyncInProgress) return;
    const cues = this.loadedFileSubtitles
      .filter((c) => c.videoTimeSec !== undefined)
      .map((c) => ({
        startSec: c.videoTimeSec as number,
        endSec: c.endTimeSec ?? (c.videoTimeSec as number) + 2.5,
      }));

    if (cues.length === 0) {
      this.showToast('Load a timed subtitle track first to auto-sync.');
      return;
    }

    this.autoSyncInProgress = true;
    this.autoSyncBtn.disabled = true;
    this.autoSyncBtn.classList.add('ks-syncing');
    try {
      const raw = await safeSendMessage<{
        ok?: boolean;
        result?: AcousticSyncResult | null;
        offsetSec?: number;
        confidence?: number;
        matchedCues?: number;
        samplesUsed?: number;
        error?: string;
      }>({
        type: 'REQUEST_ACOUSTIC_SYNC',
        cues,
      });

      const result: AcousticSyncResult | null =
        raw?.result ??
        (typeof raw?.offsetSec === 'number' && typeof raw?.confidence === 'number'
          ? {
              offsetSec: raw.offsetSec,
              confidence: raw.confidence,
              matchedCues: raw.matchedCues ?? 0,
              samplesUsed: raw.samplesUsed ?? 0,
            }
          : null);

      if (result && result.confidence >= 0.4) {
        const sign = result.offsetSec >= 0 ? '+' : '';
        const confPct = Math.round(result.confidence * 100);
        await this.setSubtitleOffset(
          result.offsetSec,
          `⚡ Synced ${sign}${result.offsetSec.toFixed(2)}s (${confPct}% conf)`
        );
        if (result.confidence >= 0.55 && this.settings.subtitles.shareKotoMesh !== false) {
          const { mediaKey } = extractMediaKeyFromUrl(window.location.href);
          if (mediaKey && mediaKey !== 'other:') {
            void safeSendMessage({
              type: 'KOTOMESH_REPORT_OFFSET',
              mediaKey,
              language: this.getTargetLanguage(),
              offsetSec: result.offsetSec,
            });
          }
        }
      } else if (result && result.confidence < 0.4) {
        const confPct = Math.round(result.confidence * 100);
        this.showToast(
          `Sync confidence too low (${confPct}%) — play ~10s of dialogue and retry.`
        );
      } else if (raw?.error) {
        this.showToast(raw.error);
      } else {
        this.showToast('Arm audio with Alt+A and play ~10s of dialogue to auto-sync.');
      }
    } catch {
      this.showToast('Auto-sync failed — arm audio with Alt+A and play ~10s of dialogue.');
    } finally {
      this.autoSyncInProgress = false;
      this.autoSyncBtn.disabled = false;
      this.autoSyncBtn.classList.remove('ks-syncing');
    }
  }

  private async exportKotoCastCondensedAudio() {
    if (this.kotoCastInProgress) return;
    const cues = this.loadedFileSubtitles
      .filter((c) => c.videoTimeSec !== undefined)
      .map((c) => {
        const startSec = Math.max(0, (c.videoTimeSec as number) + this.subtitleOffsetSec);
        const rawEnd = (c.endTimeSec ?? (c.videoTimeSec as number) + 2.5) + this.subtitleOffsetSec;
        return {
          startSec,
          endSec: Math.max(startSec + 0.25, rawEnd),
        };
      });

    if (cues.length === 0) {
      this.showToast('Load a timed subtitle track first to export KotoCast.');
      return;
    }

    const rawTitle = this.adapter.getMediaTitle() || document.title || 'Episode';
    const parsed = parseMediaTitle(rawTitle);
    const showTitle = parsed.showName || rawTitle;
    const title =
      parsed.showName && parsed.episodeNumber
        ? `${parsed.showName} Ep ${parsed.episodeNumber}`
        : rawTitle;

    this.kotoCastInProgress = true;
    this.kotoCastBtn.disabled = true;
    this.kotoCastBtn.classList.add('ks-syncing');
    try {
      const res = await safeSendMessage<{
        ok?: boolean;
        episode?: PodcastEpisodeSummary;
        localOnly?: boolean;
        audio?: {
          audioBase64: string;
          mimeType: string;
          durationSec: number;
          lineCount: number;
        };
        error?: string;
      }>({
        type: 'PODCAST_PUBLISH_CONDENSED',
        title,
        showTitle,
        cues,
      });

      if (res?.ok && res.episode) {
        this.showToast(
          `🎙 Published KotoCast (${Math.round(res.episode.durationSec)}s · ${res.episode.lineCount} lines) to RSS!`,
          4200
        );
      } else if (res?.ok && res.localOnly && res.audio?.audioBase64) {
        this.triggerBase64Download(
          res.audio.audioBase64,
          res.audio.mimeType || 'audio/wav',
          title
        );
        this.showToast(
          `🎙 Downloaded KotoCast (${Math.round(res.audio.durationSec)}s · ${res.audio.lineCount} lines)!`,
          4200
        );
      } else {
        this.showToast(
          res?.error || 'Could not export KotoCast — arm audio (Alt+A) and play dialogue first.',
          4200
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'KotoCast export failed';
      this.showToast(msg, 4200);
    } finally {
      this.kotoCastInProgress = false;
      this.kotoCastBtn.disabled = false;
      this.kotoCastBtn.classList.remove('ks-syncing');
    }
  }

  private triggerBase64Download(base64: string, mimeType: string, title: string) {
    try {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const lowerMime = mimeType.toLowerCase();
      const ext = lowerMime.includes('ogg')
        ? 'ogg'
        : lowerMime.includes('webm')
          ? 'webm'
          : lowerMime.includes('mpeg') || lowerMime.includes('mp3')
            ? 'mp3'
            : 'wav';
      const safeSlug =
        title
          .replace(/[\\/:*?"<>|]/g, '')
          .replace(/\s+/g, '-')
          .slice(0, 48)
          .replace(/^-+|-+$/g, '') || 'episode';
      const a = document.createElement('a');
      a.href = url;
      a.download = `kotocast-${safeSlug}.${ext}`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch {
      this.showToast('Failed to save KotoCast audio file.');
    }
  }

  private updateSyncLabel() {
    this.syncLabelBtn.textContent = this.formatOffset(this.subtitleOffsetSec);
  }

  private formatOffset(sec: number): string {
    const sign = sec > 0 ? '+' : '';
    const needsHundredths = Math.abs(sec * 10 - Math.round(sec * 10)) > 0.01;
    return `${sign}${sec.toFixed(needsHundredths ? 2 : 1)}s`;
  }

  private async emitVideoTimeSync(
    force = false,
    seeked = false,
    playingOverride?: boolean
  ): Promise<void> {
    if (!this.video) return;
    const isBuffering =
      this.captureState.status === 'buffering' ||
      this.captureState.status === 'listening' ||
      this.captureState.status === 'transcribing';
    if (!isBuffering) return;

    const now = Date.now();
    const minIntervalMs = this.clipCapture.isCapturingClip ? 100 : 350;
    if (!force && now - this.lastVideoSyncSentAt < minIntervalMs) return;
    this.lastVideoSyncSentAt = now;

    const playing =
      playingOverride !== undefined
        ? playingOverride
        : !this.video.paused && !this.video.ended && this.video.readyState >= 3;

    await safeSendMessage({
      type: 'VIDEO_TIME_SYNC',
      currentTimeSec: this.video.currentTime,
      playing,
      playbackRate: this.video.playbackRate || 1,
      sentAtMs: now,
      seeked,
    });
  }

  private unmountCleanupAudio(): void {
    this.directAudioBuffer.detach();
  }

  private isTabAudioCaptureLive(state: CaptureState = this.captureState): boolean {
    return (
      state.status === 'buffering' ||
      state.status === 'prescanning' ||
      state.status === 'listening' ||
      state.status === 'transcribing'
    );
  }

  private ensureAutomaticAudioArmed(video: HTMLVideoElement | null): void {
    if (!this.settings.enabled || !this.settings.anki.includeAudio) {
      this.directAudioBuffer.detach();
      return;
    }
    if (this.isTabAudioCaptureLive()) {
      // Offscreen 48 kHz tabCapture is already running — step aside to avoid duplicate capture
      if (this.directAudioBuffer.isActive) {
        this.directAudioBuffer.detach();
      }
      return;
    }
    if (!video || video.paused || video.ended) return;

    // 1. Instant zero-click HTML5 video capture (works automatically on YouTube & non-DRM sites)
    this.directAudioBuffer.attach(video);

    // 2. Quietly attempt tabCapture auto-arm (succeeds seamlessly on tabs that already have activeTab, e.g. SPA episode navigation)
    const now = Date.now();
    if (now - this.lastSilentAudioArmAt >= 15_000) {
      this.lastSilentAudioArmAt = now;
      void safeSendMessage<CaptureState>({ type: 'START_AUDIO_BUFFER', silent: true }).then((next) => {
        if (next?.status && this.isTabAudioCaptureLive(next)) {
          this.updateCaptureState(next);
        }
      });
    }
  }

  private handleVideoStateSync = () => {
    void this.emitVideoTimeSync(true, false);
    if (this.video && !this.video.paused && !this.video.ended) {
      if (this.pixelRubyOpen || this.pixelRubyScanning) {
        this.clearPixelRubyLayer();
      }
      this.ensureAutomaticAudioArmed(this.video);
    }
  };

  private handleVideoWaiting = () => {
    void this.emitVideoTimeSync(true, false, false);
  };

  private handleVideoSeeked = () => {
    if (this.pixelRubyOpen) {
      this.clearPixelRubyLayer();
    }
    this.directAudioBuffer.clearBuffer();
    void this.emitVideoTimeSync(true, !this.clipCapture.isCapturingClip);
  };

  private handleVideoTimeUpdate = () => {
    this.syncFileSubtitleToVideo();
    void this.emitVideoTimeSync(false, false);
  };

  private syncFileSubtitleToVideo() {
    if (this.clipCapture.isCapturingClip) return;
    if (!this.video || this.loadedFileSubtitles.length === 0) return;
    const activeCues = findActiveSubtitlesAtTime(
      this.loadedFileSubtitles,
      this.video.currentTime,
      this.subtitleOffsetSec
    );

    if (activeCues.length > 0) {
      const combinedId = activeCues.map((c) => c.id).join('+');
      if (combinedId !== this.currentSubtitle?.id) {
        this.activeCuesForCurrentSub = activeCues;
        const minStart = Math.min(...activeCues.map((c) => c.videoTimeSec ?? 0));
        const maxEnd = Math.max(
          ...activeCues.map((c) => c.endTimeSec ?? (c.videoTimeSec ?? 0) + 4)
        );
        const combinedLine: SubtitleLine = {
          ...activeCues[0],
          id: combinedId,
          videoTimeSec: minStart,
          endTimeSec: maxEnd,
          text: activeCues.map((c) => c.text.replace(/\n/g, ' ')).join('\n'),
        };
        this.setSubtitle(combinedLine, false);

        this.browserActiveIds = new Set(activeCues.map((c) => c.id));
        if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
          this.updateBrowserActive();
        }

        const lastActive = activeCues[activeCues.length - 1];
        const idx = this.loadedFileSubtitles.findIndex((c) => c.id === lastActive.id);
        if (idx >= 0 && this.getTargetLanguage() === 'ja') {
          for (let k = 1; k <= 3; k++) {
            const upcoming = this.loadedFileSubtitles[idx + k];
            if (upcoming) {
              this.requestMeCabTokenization(upcoming.text.replace(/\n/g, ' '));
            }
          }
        }
      }
    } else if (this.currentSubtitle?.source === 'file') {
      this.currentSubtitle = null;
      this.committedSubtitle = null;
      this.activeCuesForCurrentSub = [];
      this.lastCueDifficulty = null;
      this.lastRenderedTokens = [];
      this.lastRenderedRows = [];
      if (!this.popoverEl.classList.contains('ks-open')) {
        this.activeRowRange = null;
      }
      this.subtitleBoxEl.classList.add('ks-empty');
      this.subtitleBoxEl.classList.remove('ks-line-known-faded');
      this.subtitleBoxEl.innerHTML = '';
    }
  }

  public updateSettings(settings: AppSettings) {
    const wasEnabled = this.settings.enabled;
    const prevLang = this.getTargetLanguage();
    const prevFurigana = this.settings.overlay.furiganaMode;
    const prevHighlightUnknown = this.settings.overlay.highlightUnknown;
    const prevHighlightLearning = this.settings.overlay.highlightLearning;
    const prevHighlightLeeches = this.settings.overlay.highlightAnkiLeeches;

    this.settings = settings;
    if (!settings.enabled) {
      this.unmount();
      return;
    }
    if (
      settings.overlay.toolbarCollapsed !== undefined &&
      settings.overlay.toolbarCollapsed !== this.toolbarCollapsed
    ) {
      this.toggleToolbarCollapsed(settings.overlay.toolbarCollapsed, false);
    }
    this.applyOverlayStyles();
    this.updateFuriganaLabel();
    if (!wasEnabled && this.video) {
      this.mount(this.video);
    }
    this.renderCurrentSubtitle();
    if (this.pixelRubyOpen) {
      this.renderPixelRubyBoxes();
    }

    if (
      this.sidebarEl.classList.contains('ks-open') &&
      this.sidebarMode === 'browser' &&
      (prevLang !== this.getTargetLanguage() ||
        prevFurigana !== settings.overlay.furiganaMode ||
        prevHighlightUnknown !== settings.overlay.highlightUnknown ||
        prevHighlightLearning !== settings.overlay.highlightLearning ||
        prevHighlightLeeches !== settings.overlay.highlightAnkiLeeches)
    ) {
      this.renderSubtitleBrowser();
    }
  }

  public updateVocabMap(vocabMap: Record<string, VocabEntry>) {
    this.vocabMap = vocabMap;
    this.renderCurrentSubtitle();
    this.refreshBrowserLineStatuses();
    if (this.pixelRubyOpen) {
      this.renderPixelRubyBoxes();
    }
  }

  private applyOverlayStyles() {
    this.host.style.setProperty('--ks-font-size', `${this.settings.overlay.fontSizePx}px`);
    this.host.style.setProperty('--ks-bottom-offset', `${this.settings.overlay.bottomOffsetPx}px`);
    this.host.style.setProperty('--ks-bg-opacity', String(this.settings.overlay.backgroundOpacity));
    this.subtitleBoxEl.classList.toggle(
      'ks-transparent-bg',
      this.settings.overlay.backgroundOpacity <= 0.02
    );
  }

  private updateCaptureButtonAppearance() {
    const state = this.captureState;
    const isActive =
      state.status === 'prescanning' ||
      state.status === 'listening' ||
      state.status === 'transcribing' ||
      state.status === 'starting';

    if (isActive) {
      this.toggleCaptureBtn.textContent =
        state.status === 'prescanning' ? 'Cancel AI Scan' : 'Stop AI Subs';
      this.toggleCaptureBtn.className = 'ks-btn ks-btn-danger';
    } else if (this.loadedFileSubtitles.length > 0) {
      this.toggleCaptureBtn.innerHTML = `${OVERLAY_ICONS.sparkles} AI Pre-Scan`;
      this.toggleCaptureBtn.className = 'ks-btn';
    } else {
      this.toggleCaptureBtn.innerHTML = `${OVERLAY_ICONS.sparkles} AI Pre-Scan`;
      this.toggleCaptureBtn.className = 'ks-btn ks-btn-primary';
    }
  }

  public updateCaptureState(state: CaptureState) {
    this.captureState = state;
    if (this.isTabAudioCaptureLive(state) && this.directAudioBuffer.isActive) {
      this.directAudioBuffer.detach();
    }
    this.dotEl.className = `ks-dot ${state.status === 'prescanning' ? 'transcribing' : state.status}`;

    const isActive =
      state.status === 'prescanning' ||
      state.status === 'listening' ||
      state.status === 'transcribing' ||
      state.status === 'starting';
    this.toolbarEl.classList.toggle('ks-active', isActive);
    this.updateCaptureButtonAppearance();

    this.statusPillEl.className = 'ks-status-pill';
    if (state.status === 'prescanning' || state.status === 'listening') {
      this.statusPillEl.setAttribute('aria-live', 'off');
      this.statusPillEl.removeAttribute('role');
    } else if (state.status === 'error') {
      this.statusPillEl.setAttribute('role', 'alert');
      this.statusPillEl.setAttribute('aria-live', 'assertive');
    } else {
      this.statusPillEl.setAttribute('role', 'status');
      this.statusPillEl.setAttribute('aria-live', 'polite');
    }
    let statusSummary = '';
    if (state.status === 'buffering') {
      this.statusPillEl.innerHTML = `${OVERLAY_ICONS.volume}<span>Audio buffer ready</span>`;
      statusSummary = 'Audio buffer ready';
    } else if (state.status === 'prescanning') {
      const pct = Math.round(state.progress * 100);
      const rateLabel = Number.isInteger(state.playbackRate)
        ? `${state.playbackRate}x`
        : `${state.playbackRate.toFixed(1)}x`;
      if (state.phase === 'finalizing') {
        this.statusPillEl.textContent = `Finalizing AI subs… (${state.linesGenerated} lines)`;
        statusSummary = `Finalizing AI subs (${state.linesGenerated} lines)`;
      } else {
        this.statusPillEl.innerHTML = `${OVERLAY_ICONS.volumeMute}<span>Scanning ${escapeHtml(rateLabel)} · ${pct}% · ${state.linesGenerated} lines</span>`;
        statusSummary = `AI Pre-Scan ${pct}% (${state.linesGenerated} lines)`;
      }
    } else if (state.status === 'listening') {
      this.statusPillEl.textContent = state.lastLatencyMs
        ? `Listening · ${state.lastLatencyMs}ms`
        : 'Listening…';
      statusSummary = 'Live AI Subtitles active';
    } else if (state.status === 'transcribing') {
      this.statusPillEl.textContent = 'Transcribing…';
      statusSummary = 'Transcribing speech';
    } else if (state.status === 'starting') {
      this.statusPillEl.textContent = 'Starting…';
      statusSummary = 'Starting capture';
    } else if (state.status === 'error') {
      this.statusPillEl.textContent = state.message;
      this.statusPillEl.classList.add('error');
      statusSummary = `Error: ${state.message}`;
      this.showToast(state.message);
    } else {
      this.statusPillEl.textContent = '';
    }
    const brandHint = statusSummary
      ? `Toggle KotoStream toolbar · ${statusSummary} (Alt+H)`
      : 'Toggle KotoStream toolbar (Alt+H)';
    this.brandBtn.title = brandHint;
    this.brandBtn.setAttribute('aria-label', brandHint);
    window.requestAnimationFrame(() => this.syncToolbarOverflowMask());

    if (
      state.status === 'buffering' ||
      state.status === 'listening' ||
      state.status === 'transcribing'
    ) {
      void this.emitVideoTimeSync(true);
    }
  }

  public setSubtitle(subtitle: SubtitleLine, appendToHistory = true) {
    if (!this.settings.enabled) return;
    const withTime: SubtitleLine = {
      ...subtitle,
      videoTimeSec: subtitle.videoTimeSec ?? this.video?.currentTime,
    };

    if (appendToHistory && withTime.source === 'live-stt') {
      if (withTime.isInterim) {
        const { subtitle: previewSub } = mergeLiveSubtitle(this.committedSubtitle, withTime, {
          resetPauseMs: this.settings.stt.sentenceResetPauseMs ?? 2200,
        });
        this.currentSubtitle = previewSub;
        this.renderCurrentSubtitle();
        return;
      }

      const { subtitle: nextSub, merged } = mergeLiveSubtitle(this.committedSubtitle, withTime, {
        resetPauseMs: this.settings.stt.sentenceResetPauseMs ?? 2200,
      });
      this.committedSubtitle = nextSub;
      this.currentSubtitle = nextSub;

      if (merged && this.subtitleHistory.length > 0 && this.subtitleHistory[0].id === nextSub.id) {
        this.subtitleHistory[0] = nextSub;
      } else {
        this.subtitleHistory.unshift(nextSub);
        if (this.subtitleHistory.length > 300) {
          this.subtitleHistory.pop();
        }
      }

      this.browserLinesCache = null;
      if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
        this.updateLiveBrowser();
      }
    } else {
      this.committedSubtitle = withTime;
      this.currentSubtitle = withTime;
      if (appendToHistory) {
        this.subtitleHistory.unshift(withTime);
        if (this.subtitleHistory.length > 300) {
          this.subtitleHistory.pop();
        }
        this.browserLinesCache = null;
        if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
          this.updateLiveBrowser();
        }
      }
    }

    this.renderCurrentSubtitle();
  }

  private getTargetLanguage(): TargetLanguage {
    return this.settings.targetLanguage ?? 'ja';
  }

  private tokenizeLine(lineText: string): { tokens: Token[]; usedMeCab: boolean } {
    const lang = this.getTargetLanguage();
    if (lang !== 'ja') {
      return {
        tokens: tokenizeForLanguage(lineText, lang, this.vocabMap, this.readingCache),
        usedMeCab: true,
      };
    }
    const cachedMorphemes = this.morphemeCache.get(lineText);
    if (cachedMorphemes) {
      return {
        tokens: buildTokensFromMorphemes(
          cachedMorphemes,
          this.vocabMap,
          this.readingCache,
          this.verifiedCompounds
        ),
        usedMeCab: true,
      };
    }
    return {
      tokens: tokenizeJapanese(
        lineText,
        this.vocabMap,
        this.readingCache,
        this.verifiedCompounds
      ),
      usedMeCab: false,
    };
  }

  private appendTokenText(span: HTMLElement, token: Token, furiganaMode: FuriganaMode) {
    const pack = getLanguagePack(this.getTargetLanguage());
    const showFurigana =
      pack.supportsFurigana &&
      token.hasKanji &&
      token.reading &&
      (furiganaMode === 'all' ||
        (furiganaMode === 'unknown_and_learning' &&
          (token.status === 'unknown' || token.status === 'learning')));

    if (!showFurigana || !token.reading) {
      span.textContent = token.surface;
      return;
    }

    for (const seg of alignFuriganaSegments(token.surface, token.reading)) {
      if (!seg.isKanji) {
        span.appendChild(document.createTextNode(seg.surface));
      } else {
        const ruby = document.createElement('ruby');
        ruby.textContent = seg.surface;
        const rt = document.createElement('rt');
        rt.textContent = seg.reading;
        ruby.appendChild(rt);
        span.appendChild(ruby);
      }
    }
  }

  private renderCurrentSubtitle() {
    if (!this.currentSubtitle || !this.currentSubtitle.text.trim()) {
      this.subtitleBoxEl.classList.add('ks-empty');
      this.subtitleBoxEl.classList.remove('ks-line-known-faded');
      this.subtitleBoxEl.innerHTML = '';
      this.lastCueDifficulty = null;
      this.lastRenderedTokens = [];
      this.lastRenderedRows = [];
      return;
    }

    const lines = this.currentSubtitle.text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-2);

    this.subtitleBoxEl.classList.remove('ks-empty');
    this.subtitleBoxEl.classList.remove('ks-line-known-faded');
    this.subtitleBoxEl.innerHTML = '';

    const furiganaMode = this.settings.overlay.furiganaMode;
    const isTwoSpeakers = lines.length >= 2;
    const displayedCues = this.activeCuesForCurrentSub.slice(-lines.length);
    const allTokens: Token[] = [];
    const renderedRows: Array<{ text: string; tokens: Token[]; cue?: SubtitleLine }> = [];
    const rowBuilds: Array<{ rowEl: HTMLDivElement; difficulty: CueDifficulty }> = [];

    lines.forEach((lineText, rowIdx) => {
      const rowEl = document.createElement('div');
      rowEl.className = 'ks-sub-row';
      if (isTwoSpeakers) {
        rowEl.classList.add(rowIdx === 0 ? 'ks-speaker-top' : 'ks-speaker-bottom');
      }

      const { tokens, usedMeCab } = this.tokenizeLine(lineText);

      if (!usedMeCab) {
        this.requestMeCabTokenization(lineText, this.currentSubtitle?.id);
      }
      const rowDifficulty = analyzeCueDifficulty(tokens);
      allTokens.push(...tokens);
      renderedRows.push({ text: lineText, tokens, cue: displayedCues[rowIdx] });
      rowBuilds.push({ rowEl, difficulty: rowDifficulty });

      for (let tokenIdx = 0; tokenIdx < tokens.length; tokenIdx++) {
        const token = tokens[tokenIdx];
        const span = document.createElement('span');
        span.className = `ks-token ks-status-${token.status}`;
        if (token.isWord) {
          span.classList.add('ks-word');
          span.dataset.tokenSurface = token.surface;
        }
        const rowCueId = displayedCues[rowIdx]?.id ?? this.currentSubtitle?.id ?? null;
        if (
          this.popoverEl.classList.contains('ks-open') &&
          this.activeToken &&
          token.isWord &&
          token.surface === this.activeToken.surface &&
          rowCueId === this.activePopoverCueId
        ) {
          span.classList.add('ks-selected');
        }
        const isOneTarget =
          this.settings.overlay.highlightOneTarget &&
          rowDifficulty.kind === '1T' &&
          rowDifficulty.oneTargetToken !== undefined &&
          token.isWord &&
          token.status === 'unknown' &&
          token.baseForm === rowDifficulty.oneTargetToken.baseForm;
        const isLeech = Boolean(
          this.settings.overlay.highlightAnkiLeeches && token.isWord && token.isLeech
        );

        if (isOneTarget) {
          span.classList.add('ks-token-1t');
        }
        if (isLeech) {
          span.classList.add('ks-token-leech');
        }
        if (
          !isOneTarget &&
          !isLeech &&
          ((token.status === 'unknown' && !this.settings.overlay.highlightUnknown) ||
            (token.status === 'learning' && !this.settings.overlay.highlightLearning))
        ) {
          span.classList.add('ks-no-highlight');
        }

        this.appendTokenText(span, token, furiganaMode);

        if (token.isWord) {
          span.setAttribute('role', 'button');
          span.tabIndex = 0;
          const captureRowContext = () => {
            this.activeRowSentence = lineText;
            this.activeLookupContext = buildLookupContextFromTokens(tokens, tokenIdx, lineText);
            const rowCue = displayedCues[rowIdx];
            this.activePopoverCueId = rowCue?.id ?? this.currentSubtitle?.id ?? null;
            if (rowCue && rowCue.videoTimeSec !== undefined) {
              this.activeRowRange = {
                startSec: Math.max(0, rowCue.videoTimeSec + this.subtitleOffsetSec),
                endSec: Math.max(
                  0,
                  (rowCue.endTimeSec ?? rowCue.videoTimeSec + 4) + this.subtitleOffsetSec
                ),
              };
            } else {
              this.activeRowRange = null;
            }
          };
          span.addEventListener('mouseenter', () => {
            this.handleTokenHover(token, span, false, captureRowContext);
          });
          span.addEventListener('click', (e) => {
            e.stopPropagation();
            const shadowSel = (
              this.shadow as unknown as { getSelection?: () => Selection | null }
            ).getSelection?.()?.toString().trim();
            if (shadowSel || window.getSelection()?.toString().trim()) return;
            if (this.hoverSwitchTimer) {
              clearTimeout(this.hoverSwitchTimer);
              this.hoverSwitchTimer = null;
            }
            captureRowContext();
            this.popoverPinned = true;
            void this.openPopoverForToken(token, span, false, false);
          });
          span.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            e.stopPropagation();
            captureRowContext();
            this.popoverPinned = true;
            void this.openPopoverForToken(token, span, false, true);
          });
        }

        rowEl.appendChild(span);
      }

      this.subtitleBoxEl.appendChild(rowEl);
    });

    const overallDifficulty = analyzeCueDifficulty(allTokens);
    this.lastCueDifficulty = overallDifficulty;
    this.lastRenderedTokens = allTokens;
    this.lastRenderedRows = renderedRows;

    if (this.settings.overlay.fadeKnownLines) {
      if (overallDifficulty.kind === 'i+0') {
        this.subtitleBoxEl.classList.add('ks-line-known-faded');
      } else if (rowBuilds.length > 1) {
        for (const { rowEl, difficulty } of rowBuilds) {
          if (difficulty.kind === 'i+0') {
            rowEl.classList.add('ks-line-known-faded');
          }
        }
      }
    }

    if (this.subtextOpen) {
      window.requestAnimationFrame(() => this.positionSubtextLens());
    }

    this.prefetchSubtitleWords(allTokens);
  }

  private requestMeCabTokenization(
    lineText: string,
    renderedSubId?: string,
    browserPatch?: { cueId: string; container: HTMLElement }
  ) {
    if (this.getTargetLanguage() !== 'ja') return;
    if (!lineText.trim() || this.morphemeCache.has(lineText) || this.pendingMorphemeRequests.has(lineText)) {
      return;
    }
    this.pendingMorphemeRequests.add(lineText);
    void safeSendMessage<{ morphemes?: KuromojiMorpheme[] }>({
      type: 'TOKENIZE_TEXT',
      text: lineText,
    }).then((res) => {
      this.pendingMorphemeRequests.delete(lineText);
      if (res?.morphemes && res.morphemes.length > 0) {
        this.morphemeCache.set(lineText, res.morphemes);
        if (this.morphemeCache.size > 400) {
          const firstKey = this.morphemeCache.keys().next().value;
          if (firstKey) this.morphemeCache.delete(firstKey);
        }
        if (
          renderedSubId &&
          this.currentSubtitle?.id === renderedSubId &&
          !this.popoverEl.classList.contains('ks-open')
        ) {
          this.renderCurrentSubtitle();
        }
        if (browserPatch && browserPatch.container.isConnected) {
          this.getBrowserLines();
          const cue = this.browserLinesById.get(browserPatch.cueId);
          if (cue) {
            this.renderBrowserLineTokens(cue, browserPatch.container, false);
          }
        }
      }
    });
  }

  private prefetchSubtitleWords(tokens: Token[]) {
    const isJapanese = this.getTargetLanguage() === 'ja';
    const compoundCandidates = isJapanese
      ? findCandidateCompounds(tokens)
          .filter((c) => !this.checkedCompounds.has(c) && !this.verifiedCompounds.has(c))
          .slice(0, 8)
      : [];

    if (compoundCandidates.length > 0) {
      const renderedSubId = this.currentSubtitle?.id;
      for (const compound of compoundCandidates) {
        this.checkedCompounds.add(compound);
        void safeSendMessage<{ entry?: DictionaryEntry | null; matches?: DictionaryEntry[] }>({
          type: 'LOOKUP_WORD',
          word: compound,
          exactOnly: true,
        }).then((res) => {
          const entry = res?.entry;
          const matches = res?.matches && res.matches.length > 0 ? res.matches : entry ? [entry] : [];
          if (entry && matches.length > 0) {
            this.verifiedCompounds.add(compound);
            this.verifiedCompounds.add(entry.word);
            for (const alt of entry.altForms ?? []) {
              this.verifiedCompounds.add(alt);
            }
            this.matchesCache.set(compound, matches);
            this.matchesCache.set(entry.word, matches);
            if (entry.reading) {
              this.readingCache[compound] = entry.reading;
              this.readingCache[entry.word] = entry.reading;
            }
            if (
              this.currentSubtitle?.id === renderedSubId &&
              !this.popoverEl.classList.contains('ks-open')
            ) {
              this.renderCurrentSubtitle();
            }
            if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
              this.patchBrowserLines(compound);
            }
          }
        });
      }
    }

    const toFetch = tokens
      .map((t, idx) => ({ token: t, idx }))
      .filter(({ token: t }) => t.isWord && t.status !== 'ignored')
      .filter(({ token: t }) => !this.matchesCache.has(t.baseForm) && !lookupLocal(t.baseForm))
      .slice(0, 8);

    const sentenceForPrefetch = this.currentSubtitle?.text.replace(/\n+/g, ' ').trim();
    for (const { token, idx } of toFetch) {
      const ctx = buildLookupContextFromTokens(tokens, idx, sentenceForPrefetch);
      void safeSendMessage<{ entry?: DictionaryEntry | null; matches?: DictionaryEntry[] }>({
        type: 'LOOKUP_WORD',
        word: token.baseForm,
        surface: token.surface,
        context: ctx,
      }).then((res) => {
        const entry = res?.entry;
        const matches = res?.matches && res.matches.length > 0 ? res.matches : entry ? [entry] : [];
        if (matches.length > 0) {
          this.matchesCache.set(token.baseForm, matches);
          if (entry?.reading) {
            this.readingCache[token.baseForm] = entry.reading;
            this.readingCache[token.surface] = entry.reading;
          }
        }
      });
    }
  }

  private positionPopoverAboveSubtitles(anchorEl: HTMLElement, fromPanel = false) {
    const tokenRect = anchorEl.getBoundingClientRect();
    const subRect = this.subtitleBoxEl.getBoundingClientRect();
    const popWidth = Math.min(356, Math.max(240, window.innerWidth - 24));
    const sidebarOpen = this.sidebarEl.classList.contains('ks-open');
    const sidebarRect = sidebarOpen ? this.sidebarEl.getBoundingClientRect() : null;
    const hasSideSpace = Boolean(sidebarRect && sidebarRect.left - popWidth - 24 >= 12);

    this.popoverEl.style.overflowY = 'auto';

    // When hovering a word inside the open transcript sidebar, dock the popover cleanly to the sidebar's left
    // so it never covers the lines the user is reading, and stay clear of the top floating toolbar.
    if (fromPanel && sidebarRect && hasSideSpace) {
      const left = Math.max(12, sidebarRect.left - popWidth - 12);
      const estHeight = Math.min(400, Math.max(320, this.popoverEl.scrollHeight || 360));
      const maxTop = Math.max(62, window.innerHeight - estHeight - 16);
      const top = Math.max(62, Math.min(maxTop, tokenRect.top - 16));
      this.popoverEl.style.left = `${left}px`;
      this.popoverEl.style.top = `${top}px`;
      this.popoverEl.style.bottom = 'auto';
      this.popoverEl.style.maxHeight = `${Math.max(200, window.innerHeight - top - 16)}px`;
      return;
    }

    const rightBound =
      sidebarRect && !fromPanel && sidebarRect.left > popWidth + 24
        ? sidebarRect.left - 12
        : window.innerWidth - 12;
    const left = Math.max(
      12,
      Math.min(rightBound - popWidth, tokenRect.left + tokenRect.width / 2 - popWidth / 2)
    );

    const isInSubtitleBar = !fromPanel && this.subtitleBoxEl.contains(anchorEl) && subRect.height > 0;
    const anchorTop = isInSubtitleBar ? Math.min(tokenRect.top, subRect.top) : tokenRect.top;
    const anchorBottom = isInSubtitleBar ? Math.max(tokenRect.bottom, subRect.bottom) : tokenRect.bottom;
    const spaceAbove = anchorTop - 64;
    const spaceBelow = window.innerHeight - anchorBottom - 24;

    this.popoverEl.style.left = `${left}px`;

    if (spaceAbove < 220 && spaceBelow > spaceAbove) {
      this.popoverEl.style.top = `${Math.max(12, anchorBottom + 10)}px`;
      this.popoverEl.style.bottom = 'auto';
      this.popoverEl.style.maxHeight = `${Math.max(180, spaceBelow)}px`;
    } else {
      const bottomPx = Math.max(12, window.innerHeight - anchorTop + 12);
      this.popoverEl.style.top = 'auto';
      this.popoverEl.style.bottom = `${bottomPx}px`;
      this.popoverEl.style.maxHeight = `${Math.max(180, spaceAbove)}px`;
    }
  }

  private handleTokenHover(
    token: Token,
    anchorEl: HTMLElement,
    fromPanel: boolean,
    captureRowContext: () => void
  ) {
    if (this.hoverCloseTimer) {
      clearTimeout(this.hoverCloseTimer);
      this.hoverCloseTimer = null;
    }
    if (this.popoverPinned && this.popoverEl.classList.contains('ks-open')) {
      return;
    }
    const isAlreadyOpen = this.popoverEl.classList.contains('ks-open');
    const isSameToken =
      isAlreadyOpen &&
      this.activeToken?.surface === token.surface &&
      this.popoverTriggerEl === anchorEl;
    if (isSameToken) return;

    if (this.hoverSwitchTimer) {
      clearTimeout(this.hoverSwitchTimer);
      this.hoverSwitchTimer = null;
    }

    // When a popover is already open (e.g. moving upward across a 2-speaker top row toward the popover),
    // wait briefly before switching so passing over another word does not hijack the open popover.
    if (isAlreadyOpen) {
      this.hoverSwitchTimer = window.setTimeout(() => {
        this.hoverSwitchTimer = null;
        if (this.popoverPinned || !anchorEl.isConnected) return;
        captureRowContext();
        void this.openPopoverForToken(token, anchorEl, fromPanel, false);
      }, 150);
    } else {
      captureRowContext();
      void this.openPopoverForToken(token, anchorEl, fromPanel, false);
    }
  }

  private async openPopoverForToken(
    token: Token,
    anchorEl: HTMLElement,
    fromPanel = false,
    fromKeyboard = false
  ) {
    this.popoverAudioSeq++;
    if (this.popoverPlayingAudio) {
      stopActiveBase64Audio();
      this.popoverPlayingAudio = false;
    }
    this.stopFlashbackAudio();
    this.popoverFlashbackSeq++;
    this.activePopoverFlashbackWord = null;
    this.activePopoverFlashback = null;
    this.popoverMonoSeq++;
    this.activeMonoRequestKey = null;
    this.popoverGlossMode = this.settings.overlay.monolingualGlossDefault ? 'jp' : 'en';
    this.activeToken = token;
    this.popoverTriggerEl = anchorEl;
    this.popoverTriggerMeta = {
      cueId: this.activePopoverCueId,
      surface: token.surface,
      fromPanel,
    };
    this.popoverOpenedViaKeyboard = fromKeyboard;

    if (this.settings.overlay.autoPauseOnHover && this.video && !this.video.paused) {
      this.video.pause();
      this.pausedByOverlay = true;
    }

    this.shadow.querySelectorAll('.ks-selected').forEach((el) => el.classList.remove('ks-selected'));
    anchorEl.classList.add('ks-selected');

    this.popoverEl.classList.add('ks-open');
    this.positionPopoverAboveSubtitles(anchorEl, fromPanel);

    const lookupContext = this.activeLookupContext;
    const rawCached =
      this.matchesCache.get(token.baseForm) ??
      this.matchesCache.get(token.surface);
    const localFallback =
      !rawCached
        ? (() => {
            const local = lookupLocalMatches(token.baseForm);
            if (token.surface !== token.baseForm) {
              local.push(...lookupLocalMatches(token.surface));
            }
            return local;
          })()
        : [];
    const immediateRaw = rawCached && rawCached.length > 0 ? rawCached : localFallback;

    if (immediateRaw.length > 0) {
      const ranked = rankDictionaryMatches(immediateRaw, {
        word: token.baseForm,
        surface: token.surface,
        context: lookupContext,
      });
      this.renderPopoverContent(token, ranked[0] ?? null, false, ranked, 0);
      this.positionPopoverAboveSubtitles(anchorEl, fromPanel);
      return;
    }

    this.renderPopoverContent(token, null, true, [], 0);
    this.positionPopoverAboveSubtitles(anchorEl, fromPanel);

    try {
      const response = await safeSendMessage<{
        entry?: DictionaryEntry | null;
        matches?: DictionaryEntry[];
      }>({
        type: 'LOOKUP_WORD',
        word: token.baseForm,
        surface: token.surface,
        context: lookupContext,
      });

      if (this.activeToken?.surface !== token.surface) return;

      const rawMatches =
        response?.matches && response.matches.length > 0
          ? response.matches
          : response?.entry
            ? [response.entry]
            : [];
      const ranked = rankDictionaryMatches(rawMatches, {
        word: token.baseForm,
        surface: token.surface,
        context: lookupContext,
      });
      const entry = ranked[0] ?? null;
      if (ranked.length > 0) {
        this.matchesCache.set(token.baseForm, ranked);
        if (entry?.reading) {
          this.readingCache[token.baseForm] = entry.reading;
          this.readingCache[token.surface] = entry.reading;
        }
      }
      this.renderPopoverContent(token, entry, false, ranked, 0);
      if (anchorEl.isConnected) {
        this.positionPopoverAboveSubtitles(anchorEl, fromPanel);
      }
    } catch {
      if (this.activeToken?.surface === token.surface) {
        this.renderPopoverContent(token, null, false, [], 0);
        if (anchorEl.isConnected) {
          this.positionPopoverAboveSubtitles(anchorEl, fromPanel);
        }
      }
    }
  }

  private resolveFocusReturnTarget(
    el: HTMLElement | null,
    meta: { cueId: string | null; surface: string; fromPanel: boolean } | null
  ): HTMLElement | null {
    if (el?.isConnected) return el;
    if (!meta) return null;
    const scope = meta.fromPanel
      ? meta.cueId
        ? this.sidebarListEl.querySelector<HTMLElement>(`.ks-history-item[data-sub-id="${CSS.escape(meta.cueId)}"]`) ??
          this.sidebarListEl
        : this.sidebarListEl
      : meta.cueId?.startsWith('pixelruby-')
        ? this.pixelRubyLayerEl
        : this.subtitleBoxEl;
    const tokens = Array.from(scope.querySelectorAll<HTMLElement>('.ks-token.ks-word'));
    const match = tokens.find((t) => t.dataset.tokenSurface === meta.surface);
    return match ?? this.brandBtn;
  }

  private async applyPopoverWordStatus(status: WordStatus) {
    const token = this.activeToken;
    const word = this.activePopoverWord;
    if (!token || !word) return;
    if (this.activePopoverStatus === status) return;

    const entry = this.activePopoverEntry;
    const reading = this.activePopoverReading;
    const matchedAlias = this.activePopoverMatchedAlias;
    const dictMeaning = entry?.senses[0]?.definitions.slice(0, 3).join('; ') ?? '';
    const meaning = dictMeaning || token.mweMeaning || '';

    // Optimistically update local vocabMap immediately so signed-out / offline never stalls UI
    const now = Date.now();
    const existing = this.vocabMap[word];
    this.vocabMap[word] = {
      ...existing,
      word,
      reading: reading || existing?.reading || '',
      meaning: meaning || existing?.meaning || '',
      status,
      encounters: (existing?.encounters ?? 0) + 1,
      firstSeenAt: existing?.firstSeenAt ?? now,
      updatedAt: now,
    };

    try {
      const updated = await setWordStatus(word, status, { reading, meaning });
      this.vocabMap[word] = updated;
    } catch {
      // Keep local in-memory update even if storage persistence fails
    }

    if (matchedAlias && matchedAlias !== word) {
      const existingAlias = this.vocabMap[matchedAlias];
      this.vocabMap[matchedAlias] = {
        ...existingAlias,
        word: matchedAlias,
        reading: reading || existingAlias?.reading || '',
        meaning: meaning || existingAlias?.meaning || '',
        status,
        encounters: (existingAlias?.encounters ?? 0) + 1,
        firstSeenAt: existingAlias?.firstSeenAt ?? now,
        updatedAt: now,
      };
      try {
        const aliasUpdated = await setWordStatus(matchedAlias, status, { reading, meaning });
        this.vocabMap[matchedAlias] = aliasUpdated;
      } catch {
        // Keep local in-memory update
      }
    }

    this.activePopoverStatus = status;
    this.renderCurrentSubtitle();
    this.refreshBrowserLineStatuses();
    if (this.pixelRubyOpen) {
      this.renderPixelRubyBoxes();
    }
    if (
      this.popoverEl.classList.contains('ks-open') &&
      this.activeToken?.surface === token.surface
    ) {
      this.renderPopoverContent(
        { ...token, status },
        entry,
        false,
        this.activePopoverMatches,
        this.activePopoverMatchIndex
      );
    }
    this.showToast(`Marked「${word}」as ${status}`, 2200);
  }

  private renderPopoverContent(
    token: Token,
    entry: DictionaryEntry | null,
    loading: boolean,
    matches: DictionaryEntry[] = entry ? [entry] : [],
    selectedMatchIndex = 0
  ) {
    // Capture focus target inside popover before replacing innerHTML so keyboard focus is never dropped
    const activeEl = this.shadow.activeElement instanceof HTMLElement ? this.shadow.activeElement : null;
    const hadPopoverFocus = Boolean(activeEl && this.popoverEl.contains(activeEl));
    let restoreSelector: string | null = null;
    if (hadPopoverFocus && activeEl) {
      if (activeEl.dataset.setStatus) {
        restoreSelector = `[data-set-status="${activeEl.dataset.setStatus}"]`;
      } else if (activeEl.dataset.matchIdx !== undefined) {
        restoreSelector = `[data-match-idx="${activeEl.dataset.matchIdx}"]`;
      } else if (activeEl.dataset.glossOpt) {
        restoreSelector = `[data-gloss-opt="${activeEl.dataset.glossOpt}"]`;
      } else if (activeEl.dataset.popAudio) {
        restoreSelector = '[data-pop-audio="play"]';
      } else if (activeEl.hasAttribute('data-pop-close')) {
        restoreSelector = '[data-pop-close]';
      } else if (activeEl.dataset.mine === 'ghost') {
        restoreSelector = '[data-mine="ghost"]';
      } else if (activeEl.dataset.mine) {
        restoreSelector = '[data-mine="card"]';
      }
    }

    const effectiveMatches = matches.length > 0 ? matches : entry ? [entry] : [];
    const safeMatchIndex =
      effectiveMatches.length > 0
        ? Math.max(0, Math.min(selectedMatchIndex, effectiveMatches.length - 1))
        : 0;
    const activeEntry = effectiveMatches[safeMatchIndex] ?? entry;

    const word = activeEntry?.word || token.baseForm || token.surface;
    const reading = activeEntry?.reading || token.reading || '';
    const sentence = (this.activeRowSentence ?? this.currentSubtitle?.text ?? token.surface)
      .replace(/\n+/g, ' ')
      .trim();
    const lookupCandidates = Array.from(
      new Set([
        word,
        token.baseForm,
        token.surface,
        ...(activeEntry?.altForms ?? []),
        ...(this.getTargetLanguage() === 'ja' ? deconjugate(token.surface) : []),
      ])
    );
    const matchedVocab = findVocabEntry(lookupCandidates, reading || undefined, this.vocabMap);
    const currentStatus = matchedVocab?.entry.status ?? token.status;

    this.activePopoverMatches = effectiveMatches;
    this.activePopoverMatchIndex = safeMatchIndex;
    this.activePopoverEntry = activeEntry;
    this.activePopoverWord = word;
    this.activePopoverReading = reading;
    this.activePopoverMatchedAlias =
      matchedVocab && matchedVocab.baseForm !== word ? matchedVocab.baseForm : null;
    this.activePopoverStatus = currentStatus;

    const isLeech = Boolean(token.isLeech || matchedVocab?.entry.isLeech);
    const ankiInterval = token.ankiInterval ?? matchedVocab?.entry.ankiInterval;
    const ankiBadgeHtml = isLeech
      ? `<span class="ks-badge ks-badge-leech">Anki Leech</span>`
      : typeof ankiInterval === 'number' && ankiInterval > 0
        ? `<span class="ks-badge ks-badge-anki">Anki · ${Math.round(ankiInterval)}d</span>`
        : '';

    const yomitanBadgeHtml =
      activeEntry?.source === 'yomitan' && activeEntry.dictionaryName
        ? `<span class="ks-badge ks-badge-yomitan" title="Local offline Yomitan dictionary">📚 ${escapeHtml(activeEntry.dictionaryName)}</span>`
        : '';

    const badgesHtml = [
      yomitanBadgeHtml,
      ankiBadgeHtml,
      ...(activeEntry?.jlpt ?? []).map((j) => `<span class="ks-badge">${escapeHtml(j)}</span>`),
      activeEntry?.isCommon ? `<span class="ks-badge common">Common</span>` : '',
    ].join('');

    const mweBannerHtml = token.isMwe
      ? `<div class="ks-pop-mwe">
           <span class="ks-badge ks-badge-mwe">${escapeHtml(token.mweJlpt ? `Grammar · ${token.mweJlpt}` : 'Grammar')}</span>
           ${token.mweMeaning ? `<span class="ks-pop-mwe-meaning">${escapeHtml(token.mweMeaning)}</span>` : ''}
         </div>`
      : '';

    let sensesHtml = '';
    if (loading) {
      sensesHtml = `<div class="ks-def ks-muted-msg">Looking up in JMdict…</div>`;
    } else if (activeEntry && activeEntry.senses.length > 0) {
      sensesHtml = activeEntry.senses
        .map(
          (s, idx) => `
          <div class="ks-sense">
            ${s.partsOfSpeech.length ? `<span class="ks-pos">${escapeHtml(s.partsOfSpeech.join(', '))}</span>` : ''}
            <div class="ks-def">${idx + 1}. ${escapeHtml(s.definitions.join('; '))}</div>
          </div>`
        )
        .join('');
    } else if (token.isMwe && token.mweMeaning) {
      sensesHtml = `<div class="ks-sense"><span class="ks-pos">grammar expression</span><div class="ks-def">${escapeHtml(token.mweMeaning)}</div></div>`;
    } else {
      sensesHtml = `<div class="ks-def ks-muted-msg">No dictionary entry found for “${escapeHtml(token.surface)}”.</div>`;
    }

    const visibleMatches = effectiveMatches.slice(0, 6);
    const matchPickerHtml =
      !loading && visibleMatches.length > 1
        ? `<div class="ks-pop-matches" role="region" aria-label="Possible word matches ordered by context">
             <div class="ks-pop-matches-head">
               <span>Possible matches (${visibleMatches.length})</span>
               <span class="ks-pop-matches-hint">Ordered by context</span>
             </div>
             <div class="ks-pop-matches-list" role="listbox" aria-label="Select dictionary match">
               ${visibleMatches
                 .map((m, idx) => {
                   const isSelected = idx === safeMatchIndex;
                   const posLabel = formatEntryPosLabel(m);
                   const firstDef = m.senses[0]?.definitions.slice(0, 3).join('; ') ?? '';
                   return `<button type="button" class="ks-pop-match-item ${isSelected ? 'ks-active' : ''}" data-match-idx="${idx}" role="option" aria-selected="${isSelected}" title="Switch target word to ${escapeHtml(m.word)}">
                     <span class="ks-pop-match-top">
                       <span class="ks-pop-match-word">${escapeHtml(m.word)}</span>
                       ${m.reading && m.reading !== m.word ? `<span class="ks-pop-match-reading">${escapeHtml(m.reading)}</span>` : ''}
                       ${posLabel ? `<span class="ks-pop-match-pos">${escapeHtml(posLabel)}</span>` : ''}
                       ${idx === 0 ? `<span class="ks-pop-match-best">Likely</span>` : ''}
                     </span>
                     ${firstDef ? `<span class="ks-pop-match-def">${escapeHtml(firstDef)}</span>` : ''}
                   </button>`;
                 })
                 .join('')}
             </div>
           </div>`
        : '';

    const isJpMode = this.popoverGlossMode === 'jp';

    this.popoverEl.innerHTML = `
      ${mweBannerHtml}
      <div class="ks-pop-header">
        <div>
          <div class="ks-pop-word">${escapeHtml(word)}</div>
          ${reading && reading !== word ? `<div class="ks-pop-reading">${escapeHtml(reading)}</div>` : ''}
          ${badgesHtml ? `<div class="ks-badges ks-pop-badges-row">${badgesHtml}</div>` : ''}
        </div>
        <div class="ks-pop-header-right">
          <div class="ks-pop-gloss-toggle" role="group" aria-label="Definition language" data-pop-gloss-mode="${this.popoverGlossMode}">
            <button type="button" class="ks-pop-gloss-opt ${!isJpMode ? 'ks-active' : ''}" data-gloss-opt="en" aria-pressed="${!isJpMode}" title="English definitions">EN</button>
            <button type="button" class="ks-pop-gloss-opt ${isJpMode ? 'ks-active' : ''}" data-gloss-opt="jp" aria-pressed="${isJpMode}" title="i+0 Japanese-only monolingual gloss">JP</button>
          </div>
          <button type="button" class="ks-btn ks-btn-icon ${this.popoverPlayingAudio ? 'ks-btn-active' : ''}" data-pop-audio="play" aria-pressed="${this.popoverPlayingAudio}" title="${this.popoverPlayingAudio ? 'Stop sentence audio' : 'Play captured sentence audio'}" aria-label="${this.popoverPlayingAudio ? 'Stop sentence audio' : 'Play sentence audio'}">${this.popoverPlayingAudio ? OVERLAY_ICONS.stop : OVERLAY_ICONS.volume}</button>
          <button type="button" class="ks-btn ks-btn-icon" data-pop-close aria-label="Close dictionary popup" title="Close (Esc)">${OVERLAY_ICONS.close}</button>
        </div>
      </div>
      <div class="ks-pop-senses ${isJpMode ? 'ks-hidden' : ''}" aria-live="polite">${sensesHtml}</div>
      <div class="ks-pop-mono ${!isJpMode ? 'ks-hidden' : ''}" data-pop-mono aria-live="polite"></div>
      ${matchPickerHtml}
      <div class="ks-pop-flashback-slot ks-hidden" data-pop-flashback></div>
      <div class="ks-status-row" role="group" aria-label="Word mastery status">
        <button type="button" class="ks-status-btn ${currentStatus === 'known' ? 'active-known' : ''}" data-set-status="known" aria-pressed="${currentStatus === 'known'}" title="Mark as Known (1)">Known<kbd class="ks-pop-kbd">1</kbd></button>
        <button type="button" class="ks-status-btn ${currentStatus === 'learning' ? 'active-learning' : ''}" data-set-status="learning" aria-pressed="${currentStatus === 'learning'}" title="Mark as Learning (2)">Learning<kbd class="ks-pop-kbd">2</kbd></button>
        <button type="button" class="ks-status-btn ${currentStatus === 'unknown' ? 'active-unknown' : ''}" data-set-status="unknown" aria-pressed="${currentStatus === 'unknown'}" title="Mark as Unknown (3)">Unknown<kbd class="ks-pop-kbd">3</kbd></button>
        <button type="button" class="ks-status-btn ${currentStatus === 'ignored' ? 'active-ignored' : ''}" data-set-status="ignored" aria-pressed="${currentStatus === 'ignored'}" title="Ignore word (4)">Ignored<kbd class="ks-pop-kbd">4</kbd></button>
      </div>
      <div class="ks-pop-actions">
        <button type="button" class="ks-btn ks-btn-primary" data-mine="ghost" title="Ghost-mine straight to Anki without pausing (M)">${OVERLAY_ICONS.zap} Ghost Mine <kbd class="ks-pop-kbd">M</kbd></button>
        <button type="button" class="ks-btn" data-mine="card" title="Open Card Creator modal">${this.settings.anki.enabled ? 'Edit Card' : 'Mine Card'}</button>
      </div>
    `;

    if (hadPopoverFocus || this.popoverOpenedViaKeyboard) {
      const targetEl = restoreSelector
        ? this.popoverEl.querySelector<HTMLElement>(restoreSelector)
        : this.popoverEl.querySelector<HTMLElement>('button:not([disabled])');
      (targetEl ?? this.popoverEl).focus();
    }

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-match-idx]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextIdx = Number(btn.dataset.matchIdx);
        if (!Number.isInteger(nextIdx) || nextIdx < 0 || nextIdx >= this.activePopoverMatches.length) {
          return;
        }
        if (nextIdx === this.activePopoverMatchIndex) return;
        const chosen = this.activePopoverMatches[nextIdx];
        this.renderPopoverContent(token, chosen, false, this.activePopoverMatches, nextIdx);
        this.repositionOpenPopover();
      });
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-gloss-opt]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.dataset.glossOpt === 'jp' ? 'jp' : 'en';
        if (mode === this.popoverGlossMode) return;
        this.setPopoverGlossMode(mode, word, reading, sentence);
      });
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-set-status]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const status = btn.dataset.setStatus as WordStatus;
        void this.applyPopoverWordStatus(status);
      });
    });

    const popCloseBtn = this.popoverEl.querySelector<HTMLButtonElement>('[data-pop-close]');
    popCloseBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closePopover(true);
    });

    const popAudioBtn = this.popoverEl.querySelector<HTMLButtonElement>('[data-pop-audio="play"]');
    const syncAudioBtn = (playing: boolean) => {
      const liveBtn = this.popoverEl.querySelector<HTMLButtonElement>('[data-pop-audio="play"]');
      if (!liveBtn || !liveBtn.isConnected) return;
      liveBtn.innerHTML = playing ? OVERLAY_ICONS.stop : OVERLAY_ICONS.volume;
      liveBtn.classList.toggle('ks-btn-active', playing);
      liveBtn.setAttribute('aria-pressed', String(playing));
      const label = playing ? 'Stop sentence audio' : 'Play captured sentence audio';
      liveBtn.title = label;
      liveBtn.setAttribute('aria-label', label);
    };
    popAudioBtn?.addEventListener('click', async (e) => {
      e.stopPropagation();
      this.stopFlashbackAudio();
      if (this.popoverPlayingAudio) {
        this.popoverAudioSeq++;
        stopActiveBase64Audio();
        this.popoverPlayingAudio = false;
        syncAudioBtn(false);
        return;
      }
      if (popAudioBtn.disabled) return;
      const audioSeq = ++this.popoverAudioSeq;
      popAudioBtn.disabled = true;
      try {
        const range = this.getActiveAudioRange();
        const audioRes = await this.clipCapture.fetchSentenceAudio(range, true);
        if (audioSeq !== this.popoverAudioSeq || !this.popoverEl.classList.contains('ks-open')) {
          return;
        }
        if (audioRes?.audioBase64) {
          this.popoverPlayingAudio = true;
          syncAudioBtn(true);
          const liveBtn = this.popoverEl.querySelector<HTMLButtonElement>('[data-pop-audio="play"]');
          if (liveBtn) liveBtn.disabled = false;
          await playBase64Audio(audioRes.audioBase64, audioRes.mimeType, () => {
            if (audioSeq !== this.popoverAudioSeq) return;
            this.popoverPlayingAudio = false;
            syncAudioBtn(false);
          });
        } else {
          this.showToast('Enable Sentence Audio in the KotoStream popup to play clips.');
        }
      } finally {
        if (audioSeq === this.popoverAudioSeq) {
          const liveBtn = this.popoverEl.querySelector<HTMLButtonElement>('[data-pop-audio="play"]');
          if (liveBtn && liveBtn.isConnected) liveBtn.disabled = false;
        }
      }
    });

    const ghostBtn = this.popoverEl.querySelector<HTMLButtonElement>('[data-mine="ghost"]');
    ghostBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.triggerGhostMineFromHotkey();
    });

    const mineBtn = this.popoverEl.querySelector<HTMLButtonElement>('[data-mine="card"]');
    mineBtn?.addEventListener('click', async (e) => {
      e.stopPropagation();
      mineBtn.disabled = true;
      mineBtn.textContent = this.settings.anki.openPreviewBeforeSaving ? 'Preparing…' : 'Mining…';
      await this.startMineWorkflow(token.surface, word, reading, activeEntry);
      mineBtn.disabled = false;
      mineBtn.textContent = this.settings.anki.enabled ? 'Edit Card' : 'Mine Card';
    });

    if (isJpMode) {
      void this.renderOrFetchMonolingualGloss(word, reading, sentence);
    }

    if (this.activePopoverFlashbackWord === word) {
      if (this.activePopoverFlashback) {
        this.renderPopoverFlashback(this.activePopoverFlashback);
      }
    } else {
      void this.fetchPopoverFlashbacks(word);
    }
  }

  private repositionOpenPopover() {
    if (this.popoverEl.classList.contains('ks-open') && this.popoverTriggerEl?.isConnected) {
      this.positionPopoverAboveSubtitles(
        this.popoverTriggerEl,
        Boolean(this.popoverTriggerMeta?.fromPanel)
      );
    }
  }

  private stopFlashbackAudio() {
    if (this.activeFlashbackAudio) {
      try {
        this.activeFlashbackAudio.onended = null;
        this.activeFlashbackAudio.onerror = null;
        this.activeFlashbackAudio.pause();
      } catch {
        // ignore
      }
      this.activeFlashbackAudio = null;
    }
    if (this.popoverPlayingFlashback) {
      stopActiveBase64Audio();
      this.popoverPlayingFlashback = false;
    }
    const fbPlayBtn = this.popoverEl.querySelector<HTMLButtonElement>('[data-pop-fb-play]');
    if (fbPlayBtn) {
      fbPlayBtn.textContent = '▶';
      fbPlayBtn.classList.remove('ks-btn-active');
      fbPlayBtn.setAttribute('aria-pressed', 'false');
      fbPlayBtn.title = 'Replay flashback audio';
    }
  }

  private setPopoverGlossMode(
    mode: 'en' | 'jp',
    word: string,
    reading: string,
    sentence: string
  ) {
    this.popoverGlossMode = mode;
    const toggleWrap = this.popoverEl.querySelector<HTMLElement>('[data-pop-gloss-mode]');
    if (toggleWrap) {
      toggleWrap.dataset.popGlossMode = mode;
    }
    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-gloss-opt]').forEach((btn) => {
      const active = btn.dataset.glossOpt === mode;
      btn.classList.toggle('ks-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const sensesEl = this.popoverEl.querySelector<HTMLElement>('.ks-pop-senses');
    const monoEl = this.popoverEl.querySelector<HTMLElement>('[data-pop-mono]');
    if (mode === 'en') {
      sensesEl?.classList.remove('ks-hidden');
      monoEl?.classList.add('ks-hidden');
      this.repositionOpenPopover();
    } else {
      sensesEl?.classList.add('ks-hidden');
      monoEl?.classList.remove('ks-hidden');
      void this.renderOrFetchMonolingualGloss(word, reading, sentence);
    }
  }

  private async renderOrFetchMonolingualGloss(
    word: string,
    reading: string,
    sentence: string,
    forceRetry = false
  ) {
    const monoEl = this.popoverEl.querySelector<HTMLElement>('[data-pop-mono]');
    if (!monoEl) return;

    const cacheKey = `${word}::${sentence}`;
    if (!forceRetry) {
      const cached = this.monolingualCache.get(cacheKey);
      if (cached) {
        this.renderMonolingualPanel(cached);
        this.repositionOpenPopover();
        return;
      }
    }

    monoEl.innerHTML = `
      <div class="ks-pop-mono-loading">
        <div class="ks-pop-mono-loading-label">${OVERLAY_ICONS.sparkles} Generating i+0 Japanese gloss…</div>
        <div class="ks-shimmer-line"></div>
        <div class="ks-shimmer-line mid"></div>
      </div>
    `;
    this.repositionOpenPopover();

    if (!forceRetry && this.activeMonoRequestKey === cacheKey) {
      return;
    }

    const reqSeq = ++this.popoverMonoSeq;
    this.activeMonoRequestKey = cacheKey;

    const knownSample: string[] = [];
    let knownCount = 0;
    for (const key in this.vocabMap) {
      const entry = this.vocabMap[key];
      if (entry && entry.status === 'known') {
        knownCount++;
        if (knownSample.length < 60) {
          knownSample.push(entry.word || key);
        }
      }
    }

    try {
      const res = await safeSendMessage<
        | ({ ok?: boolean; gloss?: MonolingualGloss; error?: string } & Partial<MonolingualGloss>)
        | undefined
      >({
        type: 'GENERATE_MONOLINGUAL_GLOSS',
        word,
        reading: reading || undefined,
        sentence,
        knownSample,
        knownCount,
      });

      if (this.activeMonoRequestKey === cacheKey) {
        this.activeMonoRequestKey = null;
      }
      if (
        reqSeq !== this.popoverMonoSeq ||
        !this.popoverEl.classList.contains('ks-open') ||
        this.activePopoverWord !== word ||
        this.popoverGlossMode !== 'jp'
      ) {
        return;
      }

      const gloss: MonolingualGloss | null =
        res?.gloss && res.gloss.glossJp
          ? res.gloss
          : res?.glossJp
            ? {
                word: res.word || word,
                glossJp: res.glossJp,
                exampleJp: res.exampleJp,
                knownBand: res.knownBand,
                providerUsed: res.providerUsed,
                model: res.model,
                cached: res.cached,
              }
            : null;

      if (gloss && gloss.glossJp.trim()) {
        this.monolingualCache.set(cacheKey, gloss);
        if (this.monolingualCache.size > 200) {
          const oldest = this.monolingualCache.keys().next().value;
          if (oldest) this.monolingualCache.delete(oldest);
        }
        this.renderMonolingualPanel(gloss);
      } else {
        const errMsg =
          res?.error ||
          'Sign in to KotoStream Cloud or add an OpenRouter API key in Settings for i+0 glosses.';
        this.renderMonolingualError(errMsg, word, reading, sentence);
      }
      this.repositionOpenPopover();
    } catch (err) {
      if (this.activeMonoRequestKey === cacheKey) {
        this.activeMonoRequestKey = null;
      }
      if (
        reqSeq !== this.popoverMonoSeq ||
        !this.popoverEl.classList.contains('ks-open') ||
        this.activePopoverWord !== word ||
        this.popoverGlossMode !== 'jp'
      ) {
        return;
      }
      const errMsg = err instanceof Error ? err.message : 'Could not generate i+0 Japanese gloss.';
      this.renderMonolingualError(errMsg, word, reading, sentence);
      this.repositionOpenPopover();
    }
  }

  private renderMonolingualPanel(gloss: MonolingualGloss) {
    const monoEl = this.popoverEl.querySelector<HTMLElement>('[data-pop-mono]');
    if (!monoEl) return;
    const bandLabel = gloss.knownBand ? `i+0 · ${gloss.knownBand}` : 'i+0';
    monoEl.innerHTML = `
      <div class="ks-pop-mono-card">
        <div class="ks-pop-mono-meta">
          <span class="ks-pop-mono-tag">${escapeHtml(bandLabel)}</span>
          ${gloss.cached ? `<span class="ks-pop-mono-cached">cached</span>` : ''}
        </div>
        <div class="ks-pop-mono-gloss">${escapeHtml(gloss.glossJp)}</div>
        ${gloss.exampleJp ? `<div class="ks-pop-mono-example">例: ${escapeHtml(gloss.exampleJp)}</div>` : ''}
      </div>
    `;
  }

  private renderMonolingualError(
    errorMsg: string,
    word: string,
    reading: string,
    sentence: string
  ) {
    const monoEl = this.popoverEl.querySelector<HTMLElement>('[data-pop-mono]');
    if (!monoEl) return;
    monoEl.innerHTML = `
      <div class="ks-pop-mono-error">
        <div class="ks-pop-mono-error-text">${escapeHtml(errorMsg)}</div>
        <div class="ks-pop-mono-error-actions">
          <button type="button" class="ks-btn ks-btn-xs" data-mono-fallback-en>Switch to EN</button>
          <button type="button" class="ks-btn ks-btn-xs" data-mono-retry>Retry</button>
        </div>
      </div>
    `;
    monoEl.querySelector<HTMLButtonElement>('[data-mono-fallback-en]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setPopoverGlossMode('en', word, reading, sentence);
    });
    monoEl.querySelector<HTMLButtonElement>('[data-mono-retry]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.renderOrFetchMonolingualGloss(word, reading, sentence, true);
    });
  }

  private async fetchPopoverFlashbacks(word: string) {
    const seq = ++this.popoverFlashbackSeq;
    this.activePopoverFlashbackWord = word;
    this.activePopoverFlashback = null;

    const res = await safeSendMessage<
      | { ok?: boolean; flashbacks?: FlashbackMemory[]; memories?: FlashbackMemory[] }
      | FlashbackMemory[]
    >({
      type: 'GET_FLASHBACKS',
      word,
      excludeSourceUrl: window.location.href,
    });

    if (
      seq !== this.popoverFlashbackSeq ||
      !this.popoverEl.classList.contains('ks-open') ||
      this.activePopoverWord !== word
    ) {
      return;
    }

    const list = Array.isArray(res) ? res : (res?.flashbacks ?? res?.memories ?? []);
    const fb = list[0] ?? null;
    this.activePopoverFlashback = fb;
    if (fb) {
      this.renderPopoverFlashback(fb);
      this.repositionOpenPopover();
    }
  }

  private renderPopoverFlashback(fb: FlashbackMemory) {
    const slot = this.popoverEl.querySelector<HTMLElement>('[data-pop-flashback]');
    if (!slot) return;

    const thumbSrc = fb.screenshotUrl || fb.screenshotDataUrl;
    const hasAudio = Boolean(fb.audioBase64 || fb.audioUrl);
    const sourceTitle = fb.sourceTitle?.trim() || 'Previous Episode';

    slot.classList.remove('ks-hidden');
    slot.innerHTML = `
      <div class="ks-pop-fb-card">
        <div class="ks-pop-fb-label">✦ Déjà Vu · from「${escapeHtml(sourceTitle)}」</div>
        <div class="ks-pop-fb-body">
          ${thumbSrc ? `<img class="ks-pop-fb-thumb" src="${escapeHtml(thumbSrc)}" alt="" loading="lazy" />` : ''}
          <div class="ks-pop-fb-sentence" title="${escapeHtml(fb.sentence)}">${escapeHtml(fb.sentence)}</div>
          ${
            hasAudio
              ? `<button type="button" class="ks-btn ks-btn-icon ks-pop-fb-play" data-pop-fb-play aria-pressed="false" title="Replay flashback audio" aria-label="Replay flashback audio">▶</button>`
              : ''
          }
        </div>
      </div>
    `;

    const playBtn = slot.querySelector<HTMLButtonElement>('[data-pop-fb-play]');
    playBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.popoverPlayingFlashback || this.activeFlashbackAudio) {
        this.stopFlashbackAudio();
        return;
      }
      if (this.popoverPlayingAudio) {
        this.popoverAudioSeq++;
        stopActiveBase64Audio();
        this.popoverPlayingAudio = false;
        const mainBtn = this.popoverEl.querySelector<HTMLButtonElement>('[data-pop-audio="play"]');
        if (mainBtn) {
          mainBtn.innerHTML = OVERLAY_ICONS.volume;
          mainBtn.classList.remove('ks-btn-active');
          mainBtn.setAttribute('aria-pressed', 'false');
        }
      }

      const setBtnPlaying = (playing: boolean) => {
        if (!playBtn.isConnected) return;
        playBtn.textContent = playing ? '■' : '▶';
        playBtn.classList.toggle('ks-btn-active', playing);
        playBtn.setAttribute('aria-pressed', String(playing));
        playBtn.title = playing ? 'Stop flashback audio' : 'Replay flashback audio';
      };

      if (fb.audioBase64) {
        this.popoverPlayingFlashback = true;
        setBtnPlaying(true);
        void playBase64Audio(fb.audioBase64, fb.audioMimeType || 'audio/wav', () => {
          this.popoverPlayingFlashback = false;
          setBtnPlaying(false);
        });
      } else if (fb.audioUrl) {
        const audio = new Audio(fb.audioUrl);
        this.activeFlashbackAudio = audio;
        setBtnPlaying(true);
        const finish = () => {
          if (this.activeFlashbackAudio === audio) {
            this.activeFlashbackAudio = null;
          }
          setBtnPlaying(false);
        };
        audio.onended = finish;
        audio.onerror = finish;
        void audio.play().catch(finish);
      }
    });
  }

  private async captureVideoFrameWithOptions(options: {
    format: ScreenshotFormat;
    maxHeight: number;
    quality: number;
  }): Promise<{
    dataUrl?: string;
    format?: ScreenshotFormat;
    meta?: string;
  }> {
    // Ensure we capture the currently connected, visible <video> (sites like Prime Video can swap <video> elements)
    let video = this.video;
    if (!video || !video.isConnected || video.getBoundingClientRect().width < 40) {
      const fresh = this.adapter.findVideo();
      if (fresh) {
        video = fresh;
        this.video = fresh;
      }
    }

    const savedSidebarScroll = this.sidebarListEl.scrollTop;
    const hosts = Array.from(document.querySelectorAll<HTMLElement>('#kotostream-overlay-host'));
    if (!hosts.includes(this.host)) hosts.push(this.host);
    const savedHostStyles = hosts.map((el) => ({
      el,
      display: [el.style.getPropertyValue('display'), el.style.getPropertyPriority('display')] as const,
      visibility: [el.style.getPropertyValue('visibility'), el.style.getPropertyPriority('visibility')] as const,
      opacity: [el.style.getPropertyValue('opacity'), el.style.getPropertyPriority('opacity')] as const,
    }));

    const shot = await captureCleanVideoScreenshot(
      video,
      options,
      () => {
        for (const { el } of savedHostStyles) {
          el.style.setProperty('display', 'none', 'important');
          el.style.setProperty('visibility', 'hidden', 'important');
          el.style.setProperty('opacity', '0', 'important');
        }
      },
      () => {
        for (const { el, display, visibility, opacity } of savedHostStyles) {
          if (display[0]) el.style.setProperty('display', display[0], display[1]);
          else el.style.removeProperty('display');
          if (visibility[0]) el.style.setProperty('visibility', visibility[0], visibility[1]);
          else el.style.removeProperty('visibility');
          if (opacity[0]) el.style.setProperty('opacity', opacity[0], opacity[1]);
          else el.style.removeProperty('opacity');
        }
        this.sidebarListEl.scrollTop = savedSidebarScroll;
      }
    );
    if (!shot) return {};
    return {
      dataUrl: shot.dataUrl,
      format: shot.format,
      meta: `${shot.width}×${shot.height} ${shot.format.toUpperCase()} (${shot.method === 'canvas' ? 'clean frame' : 'DRM video crop'})`,
    };
  }

  private async captureVideoFrame(): Promise<{
    dataUrl?: string;
    format?: ScreenshotFormat;
    meta?: string;
  }> {
    if (!this.settings.anki.includeScreenshot) return {};
    return this.captureVideoFrameWithOptions({
      format: this.settings.anki.screenshotFormat,
      maxHeight: this.settings.anki.screenshotMaxHeight,
      quality: this.settings.anki.screenshotQuality,
    });
  }

  private getSurroundingSubtitleContext(currentSentence: string): {
    contextBefore: string[];
    contextAfter: string[];
  } {
    const cleanLine = (t: string) => t.replace(/\n+/g, ' ').trim();
    const targetClean = cleanLine(currentSentence);

    if (this.loadedFileSubtitles.length > 0) {
      const targetCue =
        this.activeCuesForCurrentSub.find((c) => cleanLine(c.text) === targetClean) ??
        this.activeCuesForCurrentSub[0];

      const idx = targetCue
        ? this.loadedFileSubtitles.findIndex((c) => c.id === targetCue.id)
        : this.loadedFileSubtitles.findIndex((c) => cleanLine(c.text) === targetClean);

      if (idx >= 0) {
        const contextBefore = this.loadedFileSubtitles
          .slice(Math.max(0, idx - 3), idx)
          .map((c) => cleanLine(c.text))
          .filter((l) => l && l !== targetClean);
        const contextAfter = this.loadedFileSubtitles
          .slice(idx + 1, idx + 2)
          .map((c) => cleanLine(c.text))
          .filter((l) => l && l !== targetClean);
        return { contextBefore, contextAfter };
      }
    }

    // subtitleHistory is stored newest-first (unshift), so slice from index 0 and reverse to chronological order
    const historyBefore = this.subtitleHistory
      .slice(0, 4)
      .reverse()
      .map((c) => cleanLine(c.text))
      .filter((l) => l && l !== targetClean)
      .slice(-3);
    return { contextBefore: historyBefore, contextAfter: [] };
  }

  private async fetchSentenceTranslation(
    sentence: string,
    targetWord?: string
  ): Promise<{ translation: string; providerUsed: string }> {
    if (!this.settings.anki.autoTranslate || this.settings.anki.translationProvider === 'off') {
      return { translation: '', providerUsed: 'off' };
    }
    const { contextBefore, contextAfter } = this.getSurroundingSubtitleContext(sentence);
    const res = await safeSendMessage<{ translation?: string; providerUsed?: string }>({
      type: 'TRANSLATE_SENTENCE',
      sentence,
      targetWord,
      contextBefore,
      contextAfter,
      showTitle: this.adapter.getMediaTitle(),
    });
    return {
      translation: res?.translation?.trim() ?? '',
      providerUsed: res?.providerUsed ?? '',
    };
  }

  private getActiveAudioRange(): {
    startTimeSec?: number;
    endTimeSec?: number;
    durationMs: number;
  } {
    if (this.activeRowRange && this.activeRowRange.endSec > this.activeRowRange.startSec) {
      const { startSec, endSec } = this.activeRowRange;
      return {
        startTimeSec: startSec,
        endTimeSec: endSec,
        durationMs: Math.min(15000, Math.max(1800, Math.round((endSec - startSec) * 1000) + 700)),
      };
    }

    const subStart = this.currentSubtitle?.videoTimeSec;
    const subEnd = this.currentSubtitle?.endTimeSec;
    if (subStart !== undefined && subEnd !== undefined && subEnd > subStart) {
      const offset = this.currentSubtitle?.source === 'file' ? this.subtitleOffsetSec : 0;
      const startSec = Math.max(0, subStart + offset);
      const endSec = Math.max(startSec + 0.5, subEnd + offset);
      return {
        startTimeSec: startSec,
        endTimeSec: endSec,
        durationMs: Math.min(15000, Math.max(1800, Math.round((endSec - startSec) * 1000) + 700)),
      };
    }

    return { durationMs: 4500 };
  }

  private getAudioRangeForCue(cue?: SubtitleLine | null): {
    startTimeSec?: number;
    endTimeSec?: number;
    durationMs: number;
  } {
    const targetCue = cue ?? this.currentSubtitle;
    const subStart = targetCue?.videoTimeSec;
    if (subStart !== undefined) {
      const offset = targetCue?.source === 'file' ? this.subtitleOffsetSec : 0;
      const startSec = Math.max(0, subStart + offset);
      const rawEnd =
        targetCue?.endTimeSec !== undefined && targetCue.endTimeSec > subStart
          ? targetCue.endTimeSec + offset
          : Math.max(startSec + 2.5, this.video?.currentTime ?? startSec + 2.5);
      const endSec = Math.max(startSec + 0.5, rawEnd);
      return {
        startTimeSec: startSec,
        endTimeSec: endSec,
        durationMs: Math.min(15000, Math.max(1800, Math.round((endSec - startSec) * 1000) + 700)),
      };
    }
    return { durationMs: 4500 };
  }

  private async triggerGhostMineFromHotkey(): Promise<void> {
    // 1. If dictionary popover is open, mine that exact hovered/clicked word and close popover cleanly
    if (this.popoverEl.classList.contains('ks-open') && this.activeToken) {
      const token = this.activeToken;
      const entry = this.activePopoverEntry;
      const lookupContext = this.activeLookupContext;
      const sentence =
        this.activeRowSentence ??
        this.currentSubtitle?.text.replace(/\n+/g, ' ').trim() ??
        token.surface;
      const audioRange = this.getActiveAudioRange();
      this.closePopover();
      await this.ghostMineTarget({ token, entry, sentence, audioRange, lookupContext });
      return;
    }

    // 2. Otherwise mine from the active subtitle cue without pausing or opening any modal
    if (!this.currentSubtitle || !this.currentSubtitle.text.trim()) {
      this.showToast('No active subtitle line to ghost-mine.', 2200);
      return;
    }

    const difficulty = this.lastCueDifficulty ?? analyzeCueDifficulty(this.lastRenderedTokens);
    let targetToken: Token | undefined;
    if (difficulty.kind === '1T' && difficulty.oneTargetToken) {
      targetToken = difficulty.oneTargetToken;
    } else {
      targetToken = this.lastRenderedTokens.find((t) => t.isWord && t.status === 'unknown');
    }

    if (!targetToken) {
      this.showToast('Line is already 100% known — hover a word + press M to mine it.', 2500);
      return;
    }

    const matchingRow = this.lastRenderedRows.find((r) =>
      r.tokens.some((t) => t.surface === targetToken.surface && t.baseForm === targetToken.baseForm)
    );
    const matchingTokenIdx = matchingRow
      ? matchingRow.tokens.findIndex(
          (t) => t.surface === targetToken.surface && t.baseForm === targetToken.baseForm
        )
      : -1;
    const sentence =
      matchingRow?.text ?? this.currentSubtitle.text.replace(/\n+/g, ' ').trim();
    const audioRange = this.getAudioRangeForCue(matchingRow?.cue ?? this.currentSubtitle);
    const lookupContext =
      matchingRow && matchingTokenIdx >= 0
        ? buildLookupContextFromTokens(matchingRow.tokens, matchingTokenIdx, sentence)
        : {
            sentence,
            pos: targetToken.pos,
            posDetail: targetToken.posDetail,
            conjugatedType: targetToken.conjugatedType,
          };

    await this.ghostMineTarget({
      token: targetToken,
      entry: null,
      sentence,
      audioRange,
      lookupContext,
    });
  }

  private async ghostMineTarget(opts: {
    token: Token | null;
    entry?: DictionaryEntry | null;
    sentence: string;
    audioRange: { startTimeSec?: number; endTimeSec?: number; durationMs: number };
    extraNotes?: string;
    lookupContext?: LookupContext;
  }): Promise<void> {
    const { token, sentence, audioRange, extraNotes, lookupContext } = opts;
    const lockKey = token?.baseForm || token?.surface || sentence.slice(0, 24);
    if (this.ghostMiningWords.has(lockKey)) return;
    this.ghostMiningWords.add(lockKey);

    const displayWord = opts.entry?.word || token?.baseForm || token?.surface || sentence.slice(0, 18);
    this.showToast(`Ghost-mining「${displayWord}」…`, 4000);

    try {
      const effectiveCtx =
        lookupContext ??
        (token
          ? {
              sentence,
              pos: token.pos,
              posDetail: token.posDetail,
              conjugatedType: token.conjugatedType,
            }
          : undefined);
      const cachedRaw = token
        ? this.matchesCache.get(token.baseForm) ?? this.matchesCache.get(token.surface)
        : undefined;
      const cachedRanked =
        token && cachedRaw && cachedRaw.length > 0
          ? rankDictionaryMatches(cachedRaw, {
              word: token.baseForm,
              surface: token.surface,
              context: effectiveCtx,
            })
          : [];
      const cachedEntry =
        opts.entry ??
        cachedRanked[0] ??
        (token ? lookupLocal(token.baseForm) ?? lookupLocal(token.surface) : null);

      const needDictLookup = Boolean(token && !cachedEntry);
      const wantScreenshot = this.settings.anki.includeScreenshot;
      const wantAudio = this.settings.anki.includeAudio;
      const wantTranslation =
        this.settings.anki.autoTranslate && this.settings.anki.translationProvider !== 'off';

      const [shotRes, audioRes, dictRes, transRes] = await Promise.allSettled([
        wantScreenshot ? this.captureVideoFrame() : Promise.resolve({}),
        wantAudio
          ? safeSendMessage<{ audioBase64?: string; mimeType?: string; durationSec?: number }>({
              type: 'REQUEST_RECENT_AUDIO',
              durationMs: audioRange.durationMs,
              startTimeSec: audioRange.startTimeSec,
              endTimeSec: audioRange.endTimeSec,
            })
          : Promise.resolve(undefined),
        needDictLookup && token
          ? safeSendMessage<{ entry?: DictionaryEntry | null; matches?: DictionaryEntry[] }>({
              type: 'LOOKUP_WORD',
              word: token.baseForm,
              surface: token.surface,
              context: effectiveCtx,
            })
          : Promise.resolve({ entry: cachedEntry, matches: cachedRanked }),
        wantTranslation
          ? this.fetchSentenceTranslation(sentence, displayWord)
          : Promise.resolve({ translation: '', providerUsed: 'off' }),
      ]);

      const shot =
        shotRes.status === 'fulfilled'
          ? (shotRes.value as { dataUrl?: string; format?: ScreenshotFormat })
          : {};
      let audio = audioRes.status === 'fulfilled' ? audioRes.value : undefined;
      if (wantAudio && !audio?.audioBase64) {
        const directFallback = this.directAudioBuffer.extractAudio(audioRange);
        if (directFallback?.audioBase64) {
          audio = directFallback;
        }
      }
      const dictMatches =
        dictRes.status === 'fulfilled' && dictRes.value?.matches && dictRes.value.matches.length > 0
          ? dictRes.value.matches
          : dictRes.status === 'fulfilled' && dictRes.value?.entry
            ? [dictRes.value.entry]
            : cachedEntry
              ? [cachedEntry]
              : [];
      const dictEntry = dictMatches[0] ?? cachedEntry;
      const translation =
        transRes.status === 'fulfilled' ? transRes.value?.translation?.trim() ?? '' : '';

      if (dictMatches.length > 0 && token) {
        this.matchesCache.set(token.baseForm, dictMatches);
        if (dictEntry?.reading) {
          this.readingCache[token.baseForm] = dictEntry.reading;
          this.readingCache[token.surface] = dictEntry.reading;
        }
      }

      const resolvedWord = dictEntry?.word || token?.baseForm || token?.surface || sentence.slice(0, 32);
      const resolvedReading = dictEntry?.reading || token?.reading || '';
      const dictMeaning = dictEntry?.senses
        .slice(0, 3)
        .map((s) => s.definitions.slice(0, 3).join('; '))
        .join('\n');
      const resolvedMeaning =
        token?.isMwe && token.mweMeaning
          ? dictMeaning
            ? `${token.mweMeaning}\n${dictMeaning}`
            : token.mweMeaning
          : dictMeaning || '(No definition)';

      const now = Date.now();
      const card: MinedCard = {
        id: `ghost_${now}_${Math.random().toString(36).slice(2, 8)}`,
        word: resolvedWord,
        surfaceWord: token?.surface ?? resolvedWord,
        reading: resolvedReading,
        meaning: resolvedMeaning,
        sentence,
        translation: translation || undefined,
        notes: extraNotes?.trim() || undefined,
        cardType: this.settings.anki.cardType,
        sourceTitle: this.adapter.getMediaTitle(),
        sourceUrl: window.location.href,
        hasScreenshot: Boolean(shot.dataUrl),
        screenshotDataUrl: shot.dataUrl,
        screenshotFormat: shot.format,
        hasAudio: Boolean(audio?.audioBase64),
        audioBase64: audio?.audioBase64,
        audioMimeType: audio?.mimeType,
        createdAt: now,
      };

      // Update local vocabMap immediately so the subtitle re-renders live without waiting
      const existing = this.vocabMap[card.word];
      this.vocabMap[card.word] = {
        ...existing,
        word: card.word,
        reading: card.reading || existing?.reading || '',
        meaning: card.meaning || existing?.meaning || '',
        status: 'learning',
        encounters: (existing?.encounters ?? 0) + 1,
        firstSeenAt: existing?.firstSeenAt ?? now,
        updatedAt: now,
      };
      if (token && token.baseForm !== card.word) {
        const aliasExisting = this.vocabMap[token.baseForm];
        this.vocabMap[token.baseForm] = {
          ...aliasExisting,
          word: token.baseForm,
          reading: card.reading || aliasExisting?.reading || '',
          meaning: card.meaning || aliasExisting?.meaning || '',
          status: 'learning',
          encounters: (aliasExisting?.encounters ?? 0) + 1,
          firstSeenAt: aliasExisting?.firstSeenAt ?? now,
          updatedAt: now,
        };
      }
      this.renderCurrentSubtitle();
      this.refreshBrowserLineStatuses();
      if (this.pixelRubyOpen) {
        this.renderPixelRubyBoxes();
      }

      // Persist word status locally-first (IndexedDB + Cloud if signed in) in parallel with Anki ghost-mine
      void setWordStatus(card.word, 'learning', {
        reading: card.reading,
        meaning: card.meaning,
      }).catch(() => {});

      const rawResp = await safeSendMessage<{
        ok?: boolean;
        result?: {
          sent: boolean;
          queued: boolean;
          upgraded?: boolean;
          outboxCount?: number;
          error?: string;
        };
        sent?: boolean;
        queued?: boolean;
        upgraded?: boolean;
        outboxCount?: number;
        error?: string;
      }>({
        type: 'ANKI_GHOST_MINE',
        card,
        autoUpgradeDuplicate: this.settings.anki.autoUpgradeDuplicates,
      });

      const res = rawResp?.result ?? rawResp;
      const missingAudioHint =
        wantAudio && !card.hasAudio ? ' · press Alt+A once for DRM audio' : '';
      if (res?.sent && res.upgraded) {
        this.showToast(`↑ Upgraded Anki note「${card.word}」${missingAudioHint}`, 2800);
      } else if (res?.sent) {
        this.showToast(`⚡ Ghost-mined「${card.word}」→ Anki${missingAudioHint}`, 2800);
      } else if (res?.queued) {
        const count = typeof res.outboxCount === 'number' ? res.outboxCount : 1;
        this.showToast(`📥 Queued「${card.word}」for Anki (${count} waiting)${missingAudioHint}`, 2800);
      } else if (!this.settings.anki.enabled) {
        this.showToast(`Marked「${card.word}」learning (enable Anki in Settings to export)`, 2500);
      } else {
        const errMsg = res?.error || rawResp?.error || 'Could not reach AnkiConnect';
        this.showToast(`Anki mine failed for「${card.word}」: ${errMsg}`, 2500);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Ghost-mine failed';
      this.showToast(`Ghost-mine failed: ${msg}`, 2500);
    } finally {
      this.ghostMiningWords.delete(lockKey);
    }
  }

  private clearPixelRubyLayer(closeRelatedPopover = true) {
    const isPixelRubyPopover =
      this.popoverEl.classList.contains('ks-open') &&
      (Boolean(this.popoverTriggerMeta?.cueId?.startsWith('pixelruby-')) ||
        Boolean(this.popoverTriggerEl && this.pixelRubyLayerEl.contains(this.popoverTriggerEl)));

    this.pixelRubyRequestSeq++;
    this.pixelRubyOpen = false;
    this.pixelRubyScanning = false;
    this.pixelRubyBoxes = [];
    this.pixelRubyLayerEl.classList.remove('ks-open');
    this.pixelRubyLayerEl.innerHTML = '';

    this.pixelRubyBtn.disabled = false;
    this.pixelRubyBtn.classList.remove('ks-syncing', 'ks-btn-active');
    this.pixelRubyBtn.setAttribute('aria-pressed', 'false');

    if (closeRelatedPopover && isPixelRubyPopover) {
      this.closePopover();
    }
    if (document.fullscreenElement) {
      this.resetFullscreenIdleTimer();
    }
  }

  private async togglePixelRuby() {
    if (this.pixelRubyOpen || this.pixelRubyScanning) {
      this.clearPixelRubyLayer();
      return;
    }

    let video = this.video;
    if (!video || !video.isConnected || video.getBoundingClientRect().width < 40) {
      const fresh = this.adapter.findVideo();
      if (fresh) {
        video = fresh;
        this.video = fresh;
      }
    }

    if (!video || !video.isConnected || video.getBoundingClientRect().width < 40) {
      this.showToast('No visible video found for PixelRuby OCR.');
      return;
    }

    if (!video.paused && !video.ended) {
      video.pause();
    }

    const reqSeq = ++this.pixelRubyRequestSeq;
    this.pixelRubyScanning = true;
    this.pixelRubyBtn.disabled = true;
    this.pixelRubyBtn.classList.add('ks-syncing');
    this.toolbarEl.classList.remove('ks-toolbar-idle');
    this.showToast('🔍 Scanning scene text (PixelRuby)…', 12000);

    try {
      const rawVideoRect = video.getBoundingClientRect();
      const objectFit =
        typeof getComputedStyle === 'function' ? getComputedStyle(video).objectFit : 'contain';
      const renderedVideoRect = computeRenderedVideoRect(
        {
          left: rawVideoRect.left,
          top: rawVideoRect.top,
          width: rawVideoRect.width,
          height: rawVideoRect.height,
        },
        video.videoWidth,
        video.videoHeight,
        objectFit
      );
      const rawHostRect = this.host.getBoundingClientRect();
      const containerRect =
        rawHostRect.width > 0 && rawHostRect.height > 0
          ? {
              left: rawHostRect.left,
              top: rawHostRect.top,
              width: rawHostRect.width,
              height: rawHostRect.height,
            }
          : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

      const shot = await this.captureVideoFrameWithOptions({
        format: 'webp',
        maxHeight: 720,
        quality: 0.85,
      });

      if (reqSeq !== this.pixelRubyRequestSeq) return;
      if (!shot.dataUrl) {
        this.clearPixelRubyLayer(false);
        this.showToast('Could not capture video frame for PixelRuby OCR.', 3200);
        return;
      }

      const raw = await safeSendMessage<{
        ok?: boolean;
        result?: SceneOcrResult;
        regions?: PixelRubyRegion[];
        providerUsed?: string;
        model?: string;
        cached?: boolean;
        error?: string;
      }>({
        type: 'ANALYZE_SCENE_OCR',
        screenshotDataUrl: shot.dataUrl,
        language: this.getTargetLanguage(),
        showTitle: this.adapter.getMediaTitle(),
      });

      if (reqSeq !== this.pixelRubyRequestSeq) return;

      const regions: PixelRubyRegion[] = Array.isArray(raw?.result?.regions)
        ? raw.result.regions
        : Array.isArray(raw?.regions)
          ? raw.regions
          : [];

      if (regions.length === 0) {
        this.clearPixelRubyLayer(false);
        this.showToast(
          raw?.error || 'PixelRuby: no readable scene text found in this frame.',
          3400
        );
        return;
      }

      const projected = projectSceneOcrRegions(regions, renderedVideoRect, containerRect);
      if (projected.length === 0) {
        this.clearPixelRubyLayer(false);
        this.showToast('PixelRuby: no readable scene text found in this frame.', 3000);
        return;
      }

      this.pixelRubyScanning = false;
      this.pixelRubyOpen = true;
      this.pixelRubyBoxes = projected;
      this.pixelRubyBtn.disabled = false;
      this.pixelRubyBtn.classList.remove('ks-syncing');
      this.pixelRubyBtn.classList.add('ks-btn-active');
      this.pixelRubyBtn.setAttribute('aria-pressed', 'true');
      this.hideToast();
      this.renderPixelRubyBoxes();
    } catch (err) {
      if (reqSeq !== this.pixelRubyRequestSeq) return;
      const msg = err instanceof Error ? err.message : 'PixelRuby OCR scan failed.';
      this.clearPixelRubyLayer(false);
      this.showToast(msg, 3400);
    }
  }

  private renderPixelRubyBoxes() {
    if (!this.pixelRubyOpen || this.pixelRubyBoxes.length === 0) {
      this.pixelRubyLayerEl.classList.remove('ks-open');
      this.pixelRubyLayerEl.innerHTML = '';
      return;
    }

    const lang = this.getTargetLanguage();
    const count = this.pixelRubyBoxes.length;
    this.pixelRubyLayerEl.innerHTML = '';
    this.pixelRubyLayerEl.classList.add('ks-open');

    const badge = document.createElement('div');
    badge.className = 'ks-pixelruby-badge';
    badge.setAttribute('role', 'status');
    badge.innerHTML = `
      ${OVERLAY_ICONS.scan}
      <span>PixelRuby · ${count} ${count === 1 ? 'region' : 'regions'} · Esc or Play to close</span>
      <button type="button" class="ks-btn ks-btn-icon ks-pixelruby-badge-close" data-pixelruby-close title="Close PixelRuby (Esc / Alt+X)" aria-label="Close PixelRuby">${OVERLAY_ICONS.close}</button>
    `;
    badge.querySelector<HTMLButtonElement>('[data-pixelruby-close]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.clearPixelRubyLayer();
    });
    this.pixelRubyLayerEl.appendChild(badge);

    const allOcrTokens: Token[] = [];

    this.pixelRubyBoxes.forEach((box, boxIdx) => {
      const boxEl = document.createElement('div');
      boxEl.className = 'ks-pixelruby-box';
      if (box.isVertical) {
        boxEl.classList.add('ks-pixelruby-vertical');
      }
      boxEl.style.left = `${Math.round(box.left)}px`;
      boxEl.style.top = `${Math.round(box.top)}px`;
      boxEl.style.minWidth = `${Math.round(box.width)}px`;
      boxEl.style.minHeight = `${Math.round(box.height)}px`;
      boxEl.style.fontSize = `${box.fontSizePx}px`;

      const regionText = box.region.text.trim();
      const tokens = tokenizeForLanguage(regionText, lang, this.vocabMap, this.readingCache);
      const wordTokens = tokens.filter((t) => t.isWord);
      const fallbackReading = box.region.reading?.trim();
      if (fallbackReading && wordTokens.length === 1 && !wordTokens[0].reading) {
        wordTokens[0].reading = fallbackReading;
      }

      allOcrTokens.push(...tokens);
      const ocrCueId = `pixelruby-${boxIdx}`;

      for (let tokenIdx = 0; tokenIdx < tokens.length; tokenIdx++) {
        const token = tokens[tokenIdx];
        const span = document.createElement('span');
        span.className = `ks-token ks-pixelruby-token ks-status-${token.status}`;
        if (token.isWord) {
          span.classList.add('ks-word');
          span.dataset.tokenSurface = token.surface;
        }
        if (
          this.popoverEl.classList.contains('ks-open') &&
          this.activeToken &&
          token.isWord &&
          token.surface === this.activeToken.surface &&
          this.activePopoverCueId === ocrCueId
        ) {
          span.classList.add('ks-selected');
        }
        const isLeech = Boolean(
          this.settings.overlay.highlightAnkiLeeches && token.isWord && token.isLeech
        );
        if (isLeech) {
          span.classList.add('ks-token-leech');
        }
        if (
          !isLeech &&
          ((token.status === 'unknown' && !this.settings.overlay.highlightUnknown) ||
            (token.status === 'learning' && !this.settings.overlay.highlightLearning))
        ) {
          span.classList.add('ks-no-highlight');
        }

        // Crisp furigana ONLY on unknown/learning kanji tokens, leaving known words clean
        this.appendTokenText(span, token, 'unknown_and_learning');

        if (token.isWord) {
          span.setAttribute('role', 'button');
          span.tabIndex = 0;
          const captureOcrContext = () => {
            this.activeRowSentence = regionText;
            this.activeLookupContext = buildLookupContextFromTokens(tokens, tokenIdx, regionText);
            this.activePopoverCueId = ocrCueId;
            if (this.video && Number.isFinite(this.video.currentTime)) {
              const t = this.video.currentTime;
              this.activeRowRange = {
                startSec: Math.max(0, t - 2),
                endSec: t + 2,
              };
            } else {
              this.activeRowRange = null;
            }
          };
          span.addEventListener('mouseenter', () => {
            this.handleTokenHover(token, span, false, captureOcrContext);
          });
          span.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.hoverSwitchTimer) {
              clearTimeout(this.hoverSwitchTimer);
              this.hoverSwitchTimer = null;
            }
            captureOcrContext();
            this.popoverPinned = true;
            void this.openPopoverForToken(token, span, false, false);
          });
          span.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            e.stopPropagation();
            captureOcrContext();
            this.popoverPinned = true;
            void this.openPopoverForToken(token, span, false, true);
          });
        }

        boxEl.appendChild(span);
      }

      boxEl.addEventListener('mouseleave', () => {
        if (this.hoverSwitchTimer) {
          clearTimeout(this.hoverSwitchTimer);
          this.hoverSwitchTimer = null;
        }
        this.schedulePopoverClose();
      });

      this.pixelRubyLayerEl.appendChild(boxEl);
    });

    this.prefetchSubtitleWords(allOcrTokens);
  }

  private positionSubtextLens() {
    if (!this.subtextOpen) return;
    const subRect = this.subtitleBoxEl.getBoundingClientRect();
    if (subRect.height > 0 && subRect.top > 0) {
      const bottomPx = Math.max(84, window.innerHeight - subRect.top + 14);
      const maxH = Math.max(200, Math.min(440, subRect.top - 78));
      this.subtextEl.style.bottom = `${bottomPx}px`;
      this.subtextEl.style.maxHeight = `${maxH}px`;
    } else {
      this.subtextEl.style.bottom = '';
      this.subtextEl.style.maxHeight = '';
    }
  }

  private closeSubtextLens() {
    if (!this.subtextOpen) return;
    this.subtextOpen = false;
    this.subtextRequestSeq++;
    this.subtextEl.classList.remove('ks-open');
    this.lastSubtextState = null;
    if (document.fullscreenElement) {
      this.resetFullscreenIdleTimer();
    }
  }

  private async openSubtextLens() {
    let sentence = '';
    let targetToken: Token | null = null;
    let audioRange = this.getAudioRangeForCue(this.currentSubtitle);

    if (this.popoverEl.classList.contains('ks-open') && this.activeToken) {
      targetToken = this.activeToken;
      sentence =
        this.activeRowSentence ??
        this.currentSubtitle?.text.replace(/\n+/g, ' ').trim() ??
        targetToken.surface;
      audioRange = this.getActiveAudioRange();
      this.closePopover();
    } else if (this.currentSubtitle?.text.trim()) {
      sentence = this.currentSubtitle.text.replace(/\n+/g, ' ').trim();
      const diff = this.lastCueDifficulty ?? analyzeCueDifficulty(this.lastRenderedTokens);
      targetToken =
        diff.oneTargetToken ??
        diff.unknownTokens[0] ??
        diff.learningTokens[0] ??
        this.lastRenderedTokens.find((t) => t.isWord && t.status !== 'ignored') ??
        null;
    } else if (this.subtitleHistory.length > 0) {
      const recent = this.subtitleHistory[0];
      sentence = recent.text.replace(/\n+/g, ' ').trim();
      audioRange = this.getAudioRangeForCue(recent);
    }

    if (!sentence) {
      this.showToast('No active subtitle line to analyze.', 2200);
      return;
    }

    const reqSeq = ++this.subtextRequestSeq;
    this.subtextOpen = true;
    this.toolbarEl.classList.remove('ks-toolbar-idle');
    this.lastSubtextState = { sentence, targetToken, analysis: null, audioRange };
    this.subtextEl.classList.toggle('ks-sidebar-open', this.sidebarEl.classList.contains('ks-open'));
    this.subtextEl.classList.add('ks-open');
    this.renderSubtextLens({ loading: true, sentence });
    this.positionSubtextLens();

    const { contextBefore, contextAfter } = this.getSurroundingSubtitleContext(sentence);
    const showTitle = this.adapter.getMediaTitle();

    let screenshotDataUrl: string | undefined;
    try {
      const shot = await this.captureVideoFrameWithOptions({
        format: 'webp',
        maxHeight: 720,
        quality: 0.82,
      });
      screenshotDataUrl = shot.dataUrl;
    } catch {
      // Screenshot is optional — proceed with text context
    }

    if (reqSeq !== this.subtextRequestSeq || !this.subtextOpen) return;

    try {
      const raw = await safeSendMessage<{
        ok?: boolean;
        analysis?: SubtextAnalysis;
        whoToWhom?: string;
        registerShift?: string;
        whyItStings?: string;
        literalVsActual?: string;
        providerUsed?: string;
        model?: string;
        cached?: boolean;
        error?: string;
      }>({
        type: 'ANALYZE_SUBTEXT',
        sentence,
        targetWord: targetToken?.baseForm,
        contextBefore,
        contextAfter,
        showTitle,
        screenshotDataUrl,
      });

      if (reqSeq !== this.subtextRequestSeq || !this.subtextOpen) return;

      const analysis: SubtextAnalysis | null =
        raw?.analysis ??
        (raw && (raw.whoToWhom || raw.registerShift || raw.whyItStings)
          ? {
              whoToWhom: raw.whoToWhom ?? '',
              registerShift: raw.registerShift ?? '',
              whyItStings: raw.whyItStings ?? '',
              literalVsActual: raw.literalVsActual,
              providerUsed: raw.providerUsed,
              model: raw.model,
              cached: raw.cached,
            }
          : null);

      if (analysis && (analysis.whoToWhom || analysis.registerShift || analysis.whyItStings)) {
        this.lastSubtextState = { sentence, targetToken, analysis, audioRange };
        this.renderSubtextLens({ loading: false, sentence, analysis, targetToken });
        window.requestAnimationFrame(() => this.positionSubtextLens());
      } else {
        const errMsg =
          raw?.error ||
          'Sign in to KotoStream Cloud or add an OpenRouter API key in Settings to use Subtext Lens.';
        this.renderSubtextLens({ loading: false, sentence, error: errMsg });
        window.requestAnimationFrame(() => this.positionSubtextLens());
      }
    } catch (err) {
      if (reqSeq !== this.subtextRequestSeq || !this.subtextOpen) return;
      const errMsg = err instanceof Error ? err.message : 'Failed to analyze scene subtext.';
      this.renderSubtextLens({ loading: false, sentence, error: errMsg });
      window.requestAnimationFrame(() => this.positionSubtextLens());
    }
  }

  private renderSubtextLens(state: {
    loading: boolean;
    sentence: string;
    analysis?: SubtextAnalysis;
    targetToken?: Token | null;
    error?: string;
  }) {
    const headerHtml = `
      <div class="ks-subtext-header">
        <div class="ks-subtext-title">${OVERLAY_ICONS.subtext}<span>Subtext Lens</span></div>
        <div class="ks-subtext-header-right">
          <kbd class="ks-pop-kbd">X</kbd>
          <button type="button" class="ks-btn ks-btn-icon" data-subtext-close aria-label="Close Subtext Lens" title="Close (X / Esc)">${OVERLAY_ICONS.close}</button>
        </div>
      </div>
      <div class="ks-subtext-quote">${escapeHtml(state.sentence)}</div>
    `;

    if (state.loading) {
      this.subtextEl.innerHTML = `
        ${headerHtml}
        <div class="ks-subtext-body">
          <div class="ks-subtext-loading" aria-live="polite">
            <div class="ks-subtext-loading-label">${OVERLAY_ICONS.sparkles} Analyzing scene subtext…</div>
            <div class="ks-shimmer-line"></div>
            <div class="ks-shimmer-line mid"></div>
            <div class="ks-shimmer-line short"></div>
          </div>
        </div>
      `;
    } else if (state.error || !state.analysis) {
      this.subtextEl.innerHTML = `
        ${headerHtml}
        <div class="ks-subtext-body">
          <div class="ks-subtext-error">${escapeHtml(state.error ?? 'Could not analyze subtext.')}</div>
        </div>
        <div class="ks-subtext-footer">
          <span class="ks-subtext-meta">Press X or Esc to dismiss</span>
          <button type="button" class="ks-btn" data-subtext-retry>Retry</button>
        </div>
      `;
    } else {
      const a = state.analysis;
      const metaParts = [
        a.cached ? 'Cached' : '',
        a.model ? a.model.split('/').pop() ?? a.model : '',
      ].filter(Boolean);
      const targetHint = state.targetToken?.baseForm
        ? `「${state.targetToken.baseForm}」`
        : '';

      this.subtextEl.innerHTML = `
        ${headerHtml}
        <div class="ks-subtext-body">
          <div class="ks-subtext-section">
            <div class="ks-subtext-label">Who → Whom</div>
            <div class="ks-subtext-value">${escapeHtml(a.whoToWhom || '—')}</div>
          </div>
          <div class="ks-subtext-section">
            <div class="ks-subtext-label">Register &amp; Tone</div>
            <div class="ks-subtext-value">${escapeHtml(a.registerShift || '—')}</div>
          </div>
          <div class="ks-subtext-section">
            <div class="ks-subtext-label">Why It Stings</div>
            <div class="ks-subtext-value">${escapeHtml(a.whyItStings || '—')}</div>
          </div>
          ${
            a.literalVsActual
              ? `<div class="ks-subtext-section">
                   <div class="ks-subtext-label">Literal vs Actual</div>
                   <div class="ks-subtext-value">${escapeHtml(a.literalVsActual)}</div>
                 </div>`
              : ''
          }
        </div>
        <div class="ks-subtext-footer">
          <span class="ks-subtext-meta">${escapeHtml(metaParts.join(' · ') || 'Scene nuance')}</span>
          <button type="button" class="ks-btn ks-btn-primary" data-subtext-mine>${OVERLAY_ICONS.zap} Mine ${escapeHtml(targetHint)} with Subtext → Anki</button>
        </div>
      `;
    }

    const closeBtn = this.subtextEl.querySelector<HTMLButtonElement>('[data-subtext-close]');
    closeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeSubtextLens();
    });

    const retryBtn = this.subtextEl.querySelector<HTMLButtonElement>('[data-subtext-retry]');
    retryBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.openSubtextLens();
    });

    const mineSubtextBtn = this.subtextEl.querySelector<HTMLButtonElement>('[data-subtext-mine]');
    mineSubtextBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const ctx = this.lastSubtextState;
      if (!ctx?.analysis) return;
      const a = ctx.analysis;
      const noteLines = [
        `Who → Whom: ${a.whoToWhom}`,
        `Register & Tone: ${a.registerShift}`,
        `Why It Stings: ${a.whyItStings}`,
        ...(a.literalVsActual ? [`Literal vs Actual: ${a.literalVsActual}`] : []),
      ];
      this.closeSubtextLens();
      void this.ghostMineTarget({
        token: ctx.targetToken,
        entry: null,
        sentence: ctx.sentence,
        audioRange: ctx.audioRange,
        extraNotes: noteLines.join('\n'),
      });
    });
  }

  private async startMineWorkflow(
    surfaceWord: string,
    word: string,
    reading: string,
    entry: DictionaryEntry | null
  ) {
    if (this.miningInProgress) return;
    this.miningInProgress = true;
    try {
      if (this.video && !this.video.paused) {
        this.video.pause();
        this.pausedByOverlay = true;
      }

      const sentence = this.activeRowSentence ?? this.currentSubtitle?.text ?? word;
      const meaning =
        entry?.senses
          .slice(0, 3)
          .map((s) => s.definitions.slice(0, 3).join('; '))
          .join('\n') ||
        this.activeToken?.mweMeaning ||
        '(No definition)';

      const returnFocusEl = this.popoverTriggerEl;
      this.cardReturnMeta = this.popoverTriggerMeta;
      if (this.hoverCloseTimer) {
        clearTimeout(this.hoverCloseTimer);
        this.hoverCloseTimer = null;
      }
      if (this.hoverSwitchTimer) {
        clearTimeout(this.hoverSwitchTimer);
        this.hoverSwitchTimer = null;
      }
      if (this.popoverPlayingAudio) {
        stopActiveBase64Audio();
        this.popoverPlayingAudio = false;
      }
      this.stopFlashbackAudio();
      this.popoverFlashbackSeq++;
      this.activePopoverFlashbackWord = null;
      this.activePopoverFlashback = null;
      this.popoverMonoSeq++;
      this.activeMonoRequestKey = null;
      this.popoverEl.classList.remove('ks-open');
      this.shadow.querySelectorAll('.ks-selected').forEach((el) => el.classList.remove('ks-selected'));
      this.activeToken = null;
      this.activePopoverEntry = null;
      this.activePopoverMatches = [];
      this.activePopoverMatchIndex = 0;
      this.activeLookupContext = undefined;
      this.activePopoverWord = null;
      this.activePopoverReading = '';
      this.activePopoverMatchedAlias = null;
      this.activePopoverCueId = null;
      this.popoverTriggerEl = null;
      this.popoverTriggerMeta = null;
      this.popoverPinned = false;

      const draft: CardDraft = {
        word,
        surfaceWord,
        reading,
        meaning,
        sentence,
        translation: '',
        notes: '',
        cardType: this.settings.anki.cardType,
        sourceTitle: this.adapter.getMediaTitle(),
        sourceUrl: window.location.href,
        translating: this.settings.anki.autoTranslate && this.settings.anki.translationProvider !== 'off',
        capturingShot: this.settings.anki.includeScreenshot,
      };

      const range = this.getActiveAudioRange();

      const translationPromise = draft.translating
        ? this.fetchSentenceTranslation(sentence, word)
        : Promise.resolve({ translation: '', providerUsed: 'off' });

      const shot = await this.captureVideoFrame();
      if (this.settings.anki.includeAudio || !this.settings.anki.openPreviewBeforeSaving) {
        this.showToast('Preparing card…');
      }
      const audioRes = this.settings.anki.includeAudio
        ? await this.clipCapture.fetchSentenceAudio(range, true)
        : undefined;

      draft.screenshotDataUrl = shot.dataUrl;
      draft.screenshotFormat = shot.format;
      draft.screenshotMeta = shot.meta;
      draft.capturingShot = false;
      draft.audioBase64 = audioRes?.audioBase64;
      draft.audioMimeType = audioRes?.mimeType;
      draft.audioDurationSec = audioRes?.durationSec;

      if (!this.settings.anki.openPreviewBeforeSaving) {
        const transRes = await translationPromise;
        draft.translation = transRes.translation;
        draft.translating = false;
        await this.commitCardDraft(draft);
        this.cardReturnMeta = null;
        this.resumeVideoIfPausedByOverlay();
        return;
      }

      this.hideToast();
      this.cardModal.open(draft, returnFocusEl);

      if (draft.translating) {
        void translationPromise
          .then((transRes) => {
            this.cardModal.applyAsyncTranslation(draft, transRes.translation, transRes.providerUsed);
          })
          .catch(() => {
            this.cardModal.applyAsyncTranslation(draft, '', 'error');
          });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to prepare card';
      this.showToast(msg);
      this.cardReturnMeta = null;
      this.resumeVideoIfPausedByOverlay();
    } finally {
      this.miningInProgress = false;
    }
  }

  private async commitCardDraft(d: CardDraft) {
    const cleanWord = d.word.trim() || d.surfaceWord;
    const cleanReading = d.reading.trim();
    const cleanMeaning = d.meaning.trim() || '(No definition)';
    const now = Date.now();

    let card: MinedCard;
    let savedToCloud = false;
    try {
      card = await addMinedCard({
        word: cleanWord,
        surfaceWord: d.surfaceWord,
        reading: cleanReading,
        meaning: cleanMeaning,
        sentence: d.sentence.trim(),
        translation: d.translation.trim() || undefined,
        notes: d.notes.trim() || undefined,
        cardType: d.cardType,
        sourceTitle: d.sourceTitle.trim() || this.adapter.getMediaTitle(),
        sourceUrl: d.sourceUrl,
        screenshotDataUrl: d.screenshotDataUrl,
        screenshotFormat: d.screenshotFormat,
        audioBase64: d.audioBase64,
        audioMimeType: d.audioMimeType,
      });
      savedToCloud = true;
    } catch (err) {
      if (!this.settings.anki.enabled) {
        throw err;
      }
      card = {
        id: `local_${now}_${Math.random().toString(36).slice(2, 8)}`,
        word: cleanWord,
        surfaceWord: d.surfaceWord,
        reading: cleanReading,
        meaning: cleanMeaning,
        sentence: d.sentence.trim(),
        translation: d.translation.trim() || undefined,
        notes: d.notes.trim() || undefined,
        cardType: d.cardType,
        sourceTitle: d.sourceTitle.trim() || this.adapter.getMediaTitle(),
        sourceUrl: d.sourceUrl,
        hasScreenshot: Boolean(d.screenshotDataUrl),
        screenshotDataUrl: d.screenshotDataUrl,
        screenshotFormat: d.screenshotFormat,
        hasAudio: Boolean(d.audioBase64),
        audioBase64: d.audioBase64,
        audioMimeType: d.audioMimeType,
        createdAt: now,
      };
      void setWordStatus(card.word, 'learning', {
        reading: card.reading,
        meaning: card.meaning,
      }).catch(() => {});
    }

    this.vocabMap[card.word] = {
      ...this.vocabMap[card.word],
      word: card.word,
      reading: card.reading,
      meaning: card.meaning,
      status: 'learning',
      encounters: (this.vocabMap[card.word]?.encounters ?? 0) + 1,
      firstSeenAt: this.vocabMap[card.word]?.firstSeenAt ?? now,
      updatedAt: now,
    };
    this.renderCurrentSubtitle();
    this.refreshBrowserLineStatuses();
    if (this.pixelRubyOpen) {
      this.renderPixelRubyBoxes();
    }

    if (this.settings.anki.enabled) {
      try {
        const noteId = await exportCardToAnki(card, this.settings.anki);
        if (savedToCloud) {
          await markCardSentToAnki(card.id, noteId);
        }
        this.showToast(`Created “${card.word}” → Exported to Anki!`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'AnkiConnect unavailable';
        this.showToast(
          savedToCloud
            ? `Saved to history (Anki failed: ${msg})`
            : `Anki export failed: ${msg}`
        );
      }
    } else {
      this.showToast(`Saved “${card.word}” to Mined Cards!`);
    }
  }

  private resumeVideoIfPausedByOverlay() {
    if (this.pausedByOverlay && this.settings.overlay.autoResumeOnLeave && this.video?.paused) {
      void this.video.play().catch(() => {});
    }
    this.pausedByOverlay = false;
  }

  private handleCardModalClose() {
    const returnMeta = this.cardReturnMeta;
    this.cardReturnMeta = null;
    const activeInShadow = this.shadow.activeElement;
    if (!activeInShadow && returnMeta) {
      this.resolveFocusReturnTarget(null, returnMeta)?.focus();
    }
    this.resumeVideoIfPausedByOverlay();
  }

  private schedulePopoverClose() {
    if (this.cardModal.isOpen || this.popoverPinned) return;
    if (this.hoverCloseTimer) clearTimeout(this.hoverCloseTimer);
    this.hoverCloseTimer = window.setTimeout(() => {
      this.closePopover();
    }, 240);
  }

  private closePopover(restoreFocus = false) {
    if (this.cardModal.isOpen) return;
    if (this.hoverCloseTimer) {
      clearTimeout(this.hoverCloseTimer);
      this.hoverCloseTimer = null;
    }
    if (this.hoverSwitchTimer) {
      clearTimeout(this.hoverSwitchTimer);
      this.hoverSwitchTimer = null;
    }
    this.popoverAudioSeq++;
    if (this.popoverPlayingAudio) {
      stopActiveBase64Audio();
      this.popoverPlayingAudio = false;
    }
    this.stopFlashbackAudio();
    this.popoverFlashbackSeq++;
    this.activePopoverFlashbackWord = null;
    this.activePopoverFlashback = null;
    this.popoverMonoSeq++;
    this.activeMonoRequestKey = null;
    const wasOpen = this.popoverEl.classList.contains('ks-open');
    const triggerEl = this.popoverTriggerEl;
    const triggerMeta = this.popoverTriggerMeta;
    const focusInsidePopover = Boolean(
      this.shadow.activeElement && this.popoverEl.contains(this.shadow.activeElement)
    );
    const shouldRestore = restoreFocus && (this.popoverOpenedViaKeyboard || focusInsidePopover);
    this.popoverEl.classList.remove('ks-open');
    this.shadow.querySelectorAll('.ks-selected').forEach((el) => el.classList.remove('ks-selected'));
    this.activeToken = null;
    this.activePopoverEntry = null;
    this.activePopoverMatches = [];
    this.activePopoverMatchIndex = 0;
    this.activeLookupContext = undefined;
    this.activePopoverWord = null;
    this.activePopoverReading = '';
    this.activePopoverMatchedAlias = null;
    this.activePopoverCueId = null;
    this.popoverTriggerEl = null;
    this.popoverTriggerMeta = null;
    this.popoverOpenedViaKeyboard = false;
    this.popoverPinned = false;

    if (wasOpen) {
      if (shouldRestore) {
        this.resolveFocusReturnTarget(triggerEl, triggerMeta)?.focus();
      }
      this.resumeVideoIfPausedByOverlay();
      if (document.fullscreenElement) {
        this.resetFullscreenIdleTimer();
      }
    }
  }

  private async toggleLiveCapture() {
    if (this.toggleCaptureBtn.disabled) return;
    this.toggleCaptureBtn.disabled = true;
    try {
      const isActive =
        this.captureState.status === 'prescanning' ||
        this.captureState.status === 'listening' ||
        this.captureState.status === 'transcribing' ||
        this.captureState.status === 'starting';

      const type = isActive ? 'STOP_CAPTURE' : 'START_CAPTURE';
      const nextState = await safeSendMessage<CaptureState>({ type });
      if (nextState?.status) {
        this.updateCaptureState(nextState);
      }
    } finally {
      this.toggleCaptureBtn.disabled = false;
    }
  }

  private async cycleFuriganaMode() {
    const order: FuriganaMode[] = ['unknown_and_learning', 'all', 'off'];
    const idx = order.indexOf(this.settings.overlay.furiganaMode);
    const nextMode = order[(idx + 1) % order.length];
    this.settings = {
      ...this.settings,
      overlay: { ...this.settings.overlay, furiganaMode: nextMode },
    };
    this.updateFuriganaLabel();
    this.renderCurrentSubtitle();
    if (this.sidebarEl.classList.contains('ks-open') && this.sidebarMode === 'browser') {
      this.renderSubtitleBrowser();
    }
    await saveSettings(this.settings);
    this.showToast(`Furigana: ${nextMode === 'unknown_and_learning' ? 'Smart' : nextMode === 'all' ? 'All' : 'Off'}`);
  }

  private updateFuriganaLabel() {
    const mode = this.settings.overlay.furiganaMode;
    const val = mode === 'all' ? 'All' : mode === 'off' ? 'Off' : 'Smart';
    this.furiganaBtn.setAttribute('aria-label', `Furigana: ${val} (Alt+F)`);
    this.furiganaBtn.innerHTML = `<span class="ks-btn-prefix">Furigana: </span><span class="ks-btn-prefix-short" aria-hidden="true">Furi: </span>${val}`;
    window.requestAnimationFrame(() => this.syncToolbarOverflowMask());
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Migaku-style Subtitle Browser & Library Sidebar
  // ─────────────────────────────────────────────────────────────────────────────

  private getBrowserLines(): SubtitleLine[] {
    if (this.browserLinesCache) return this.browserLinesCache;
    this.browserLinesCache =
      this.loadedFileSubtitles.length > 0
        ? this.loadedFileSubtitles
        : [...this.subtitleHistory].reverse();
    this.browserLinesById.clear();
    for (const cue of this.browserLinesCache) {
      this.browserLinesById.set(cue.id, cue);
    }
    return this.browserLinesCache;
  }

  private getBrowserActiveIdx(lines: SubtitleLine[]): number {
    if (this.loadedFileSubtitles.length === 0) {
      return Math.max(0, lines.length - 1);
    }
    if (this.browserActiveIds.size > 0) {
      const idx = lines.findIndex((c) => this.browserActiveIds.has(c.id));
      if (idx >= 0) return idx;
    }
    if (this.video && lines.length > 0 && lines[0].videoTimeSec !== undefined) {
      const t = this.video.currentTime - this.subtitleOffsetSec;
      return findCueIndexNearTime(lines, t);
    }
    return 0;
  }

  private renderSubtitleBrowser() {
    this.sidebarSearchWrapEl.classList.remove('ks-hidden');
    this.sidebarLibCtaEl.classList.add('ks-hidden');
    this.sidebarFollowHeaderBtn.classList.remove('ks-hidden');
    const titleEl = this.sidebarEl.querySelector('.ks-sidebar-header span');
    const allLines = this.getBrowserLines();

    if (allLines.length === 0) {
      this.sidebarFollowHeaderBtn.classList.add('ks-hidden');
      if (titleEl) titleEl.textContent = 'Subtitles';
      this.sidebarListEl.removeAttribute('role');
      this.sidebarListEl.innerHTML = `<div class="ks-sidebar-empty">No subtitles yet. Load an .srt/.ass file, pick from Library, or run AI Pre-Scan.</div>`;
      this.browserWindowRange = null;
      return;
    }

    const q = this.browserSearchQuery.toLowerCase();
    const lines = q ? allLines.filter((c) => c.text.toLowerCase().includes(q)) : allLines;

    const isLive = this.loadedFileSubtitles.length === 0;
    if (titleEl) {
      const label = isLive
        ? 'Subtitles · Live AI'
        : this.activeTrackName
          ? `Subtitles · ${this.activeTrackName}`
          : 'Subtitles';
      titleEl.textContent = q
        ? `${label} (${lines.length}/${allLines.length})`
        : `${label} (${allLines.length} lines)`;
    }

    if (lines.length === 0) {
      this.sidebarListEl.removeAttribute('role');
      this.sidebarListEl.innerHTML = `<div class="ks-sidebar-empty">No lines match “${escapeHtml(this.browserSearchQuery)}”.</div>`;
      this.browserWindowRange = null;
      return;
    }

    this.sidebarListEl.setAttribute('role', 'list');

    const activeIdx = this.getBrowserActiveIdx(lines);
    const centerIdx = !q && this.browserWindowCenterIdx !== null ? this.browserWindowCenterIdx : activeIdx;
    const start = q ? 0 : Math.max(0, centerIdx - BROWSER_WINDOW_LINES);
    const end = q
      ? Math.min(lines.length, BROWSER_WINDOW_LINES * 2)
      : Math.min(lines.length, centerIdx + BROWSER_WINDOW_LINES + 1);
    const visible = lines.slice(start, end);
    this.browserWindowRange = { start, end };

    const frag = document.createDocumentFragment();
    if (!q && start > 0) {
      const earlierWrap = document.createElement('div');
      earlierWrap.setAttribute('role', 'listitem');
      earlierWrap.innerHTML = `<button type="button" class="ks-btn ks-sidebar-load-more" data-browser-page="earlier">Load earlier lines (${start} above)</button>`;
      frag.appendChild(earlierWrap);
    }

    const allTokens: Token[] = [];
    const lineContainers: Array<{ cue: SubtitleLine; el: HTMLElement }> = [];

    for (let i = 0; i < visible.length; i++) {
      const cue = visible[i];
      const itemEl = document.createElement('div');
      itemEl.className = 'ks-history-item';
      itemEl.dataset.subId = cue.id;
      itemEl.setAttribute('role', 'listitem');
      if (this.browserActiveIds.has(cue.id)) {
        itemEl.classList.add('ks-active');
        itemEl.setAttribute('aria-current', 'true');
      }
      if (isLive && start + i === lines.length - 1) {
        itemEl.classList.add('ks-active');
        itemEl.setAttribute('aria-current', 'true');
      }
      const timeLabel =
        cue.videoTimeSec !== undefined
          ? formatSeconds(cue.videoTimeSec)
          : new Date(cue.timestampMs).toLocaleTimeString();
      const timeHtml =
        cue.videoTimeSec !== undefined
          ? `<button type="button" class="ks-history-seek" data-seek-sub="${escapeHtml(cue.id)}" title="Seek video to ${escapeHtml(timeLabel)}" aria-label="Seek to ${escapeHtml(timeLabel)}">${OVERLAY_ICONS.play}<span>${escapeHtml(timeLabel)}</span></button>`
          : `<span>${escapeHtml(timeLabel)}</span>`;
      const badge = isLive ? (cue.latencyMs ? `${cue.latencyMs}ms` : cue.source) : `#${start + i + 1}`;
      itemEl.innerHTML = `
        <div class="ks-history-meta">${timeHtml}<span>${escapeHtml(badge)}</span></div>
        <div class="ks-history-text"></div>
      `;
      frag.appendChild(itemEl);
      lineContainers.push({ cue, el: itemEl });
    }

    if (!q && end < lines.length) {
      const laterWrap = document.createElement('div');
      laterWrap.setAttribute('role', 'listitem');
      laterWrap.innerHTML = `<button type="button" class="ks-btn ks-sidebar-load-more" data-browser-page="later">Load later lines (${lines.length - end} below)</button>`;
      frag.appendChild(laterWrap);
    } else if (q && end < lines.length) {
      const truncWrap = document.createElement('div');
      truncWrap.setAttribute('role', 'listitem');
      truncWrap.className = 'ks-sidebar-trunc-note';
      truncWrap.textContent = `Showing first ${end} of ${lines.length} matches — refine filter to narrow results.`;
      frag.appendChild(truncWrap);
    }

    this.sidebarListEl.innerHTML = '';
    this.sidebarListEl.appendChild(frag);

    if (this.browserTokenObserver) {
      this.browserTokenObserver.disconnect();
      this.browserTokenObserver = null;
    }

    const lazyTargets: Array<{ cue: SubtitleLine; el: HTMLElement; textEl: HTMLElement }> = [];
    const activeRelIdx = activeIdx - start;

    for (let i = 0; i < lineContainers.length; i++) {
      const { cue, el } = lineContainers[i];
      const textEl = el.querySelector<HTMLElement>('.ks-history-text')!;
      const nearActive = Math.abs(i - activeRelIdx) <= 10;
      const tokens = this.renderBrowserLineTokens(cue, textEl, nearActive);
      if (Math.abs(i - activeRelIdx) <= 6) {
        allTokens.push(...tokens);
      }
      if (!nearActive) {
        lazyTargets.push({ cue, el, textEl });
      }
    }

    if (
      lazyTargets.length > 0 &&
      this.getTargetLanguage() === 'ja' &&
      typeof IntersectionObserver !== 'undefined'
    ) {
      const targetMap = new Map<Element, { cue: SubtitleLine; textEl: HTMLElement }>();
      this.browserTokenObserver = new IntersectionObserver(
        (entries, obs) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const info = targetMap.get(entry.target);
            obs.unobserve(entry.target);
            if (!info) continue;
            const lineText = info.cue.text.replace(/\n/g, ' ').trim();
            if (lineText && !this.morphemeCache.has(lineText)) {
              this.requestMeCabTokenization(lineText, undefined, {
                cueId: info.cue.id,
                container: info.textEl,
              });
            }
          }
        },
        { root: this.sidebarListEl, rootMargin: '240px 0px' }
      );
      for (const item of lazyTargets) {
        targetMap.set(item.el, { cue: item.cue, textEl: item.textEl });
        this.browserTokenObserver.observe(item.el);
      }
    }

    this.prefetchSubtitleWords(allTokens);

    if (this.browserFollowLive) {
      this.scrollBrowserToActive();
    }
  }

  private renderBrowserLineTokens(
    cue: SubtitleLine,
    textEl: HTMLElement,
    requestMeCab = true
  ): Token[] {
    const lineText = cue.text.replace(/\n/g, ' ').trim();
    textEl.innerHTML = '';
    if (!lineText) return [];

    const { tokens, usedMeCab } = this.tokenizeLine(lineText);

    if (!usedMeCab && requestMeCab) {
      this.requestMeCabTokenization(lineText, undefined, { cueId: cue.id, container: textEl });
    }

    const furiganaMode = this.settings.overlay.furiganaMode;

    for (let tokenIdx = 0; tokenIdx < tokens.length; tokenIdx++) {
      const token = tokens[tokenIdx];
      const span = document.createElement('span');
      span.className = `ks-token ks-status-${token.status}`;
      if (token.isWord) {
        span.classList.add('ks-word');
        span.dataset.tokenSurface = token.surface;
      }
      if (
        this.popoverEl.classList.contains('ks-open') &&
        this.activeToken &&
        token.isWord &&
        token.surface === this.activeToken.surface &&
        this.activePopoverCueId === cue.id
      ) {
        span.classList.add('ks-selected');
      }
      const isLeech = Boolean(
        this.settings.overlay.highlightAnkiLeeches && token.isWord && token.isLeech
      );
      if (isLeech) {
        span.classList.add('ks-token-leech');
      }
      if (
        !isLeech &&
        ((token.status === 'unknown' && !this.settings.overlay.highlightUnknown) ||
          (token.status === 'learning' && !this.settings.overlay.highlightLearning))
      ) {
        span.classList.add('ks-no-highlight');
      }

      this.appendTokenText(span, token, furiganaMode);

      if (token.isWord) {
        span.setAttribute('role', 'button');
        span.tabIndex = 0;
        const captureRowContext = () => {
          this.activeRowSentence = lineText;
          this.activeLookupContext = buildLookupContextFromTokens(tokens, tokenIdx, lineText);
          this.activePopoverCueId = cue.id;
          if (cue.videoTimeSec !== undefined) {
            this.activeRowRange = {
              startSec: Math.max(0, cue.videoTimeSec + this.subtitleOffsetSec),
              endSec: Math.max(
                0,
                (cue.endTimeSec ?? cue.videoTimeSec + 4) + this.subtitleOffsetSec
              ),
            };
          } else {
            this.activeRowRange = null;
          }
        };
        span.addEventListener('mouseenter', () => {
          this.handleTokenHover(token, span, true, captureRowContext);
        });
        span.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.hoverSwitchTimer) {
            clearTimeout(this.hoverSwitchTimer);
            this.hoverSwitchTimer = null;
          }
          captureRowContext();
          this.popoverPinned = true;
          void this.openPopoverForToken(token, span, true, false);
        });
        span.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          e.stopPropagation();
          captureRowContext();
          this.popoverPinned = true;
          void this.openPopoverForToken(token, span, true, true);
        });
      }

      textEl.appendChild(span);
    }

    return tokens;
  }

  private updateBrowserActive() {
    if (this.sidebarMode !== 'browser') return;
    const lines = this.getBrowserLines();
    if (lines.length === 0) return;

    const activeIdx = this.getBrowserActiveIdx(lines);
    if (this.captureState.status === 'prescanning') return;

    if (this.browserWindowRange && this.browserFollowLive && !this.browserSearchQuery) {
      const nearStart =
        activeIdx - this.browserWindowRange.start < 5 && this.browserWindowRange.start > 0;
      const nearEnd =
        this.browserWindowRange.end - 1 - activeIdx < 5 && this.browserWindowRange.end < lines.length;
      if (nearStart || nearEnd) {
        this.renderSubtitleBrowser();
        return;
      }
    }

    this.sidebarListEl
      .querySelectorAll('.ks-history-item.ks-active')
      .forEach((el) => {
        el.classList.remove('ks-active');
        el.removeAttribute('aria-current');
      });
    const items = this.sidebarListEl.querySelectorAll<HTMLElement>('.ks-history-item');
    let activeEl: HTMLElement | null = null;
    for (const el of items) {
      if (el.dataset.subId && this.browserActiveIds.has(el.dataset.subId)) {
        el.classList.add('ks-active');
        el.setAttribute('aria-current', 'true');
        activeEl = activeEl ?? el;
      }
    }
    if (this.loadedFileSubtitles.length === 0 && !activeEl && items.length > 0) {
      const last = items[items.length - 1];
      last.classList.add('ks-active');
      last.setAttribute('aria-current', 'true');
      activeEl = last;
    }

    if (this.browserFollowLive && activeEl) {
      this.scrollBrowserToActive();
    }
  }

  private scrollBrowserToActive() {
    const activeEl = this.sidebarListEl.querySelector<HTMLElement>('.ks-history-item.ks-active');
    if (!activeEl) return;
    const listRect = this.sidebarListEl.getBoundingClientRect();
    const elRect = activeEl.getBoundingClientRect();
    const target =
      this.sidebarListEl.scrollTop +
      (elRect.top - listRect.top) -
      listRect.height / 2 +
      elRect.height / 2;
    this.sidebarListEl.scrollTop = Math.max(0, target);
  }

  private updateLiveBrowser() {
    if (this.loadedFileSubtitles.length > 0) return;
    if (!this.browserFollowLive) return;
    this.renderSubtitleBrowser();
  }

  private setBrowserFollow(follow: boolean) {
    this.browserFollowLive = follow;
    if (follow) {
      this.browserWindowCenterIdx = null;
    }
    this.sidebarFollowHeaderBtn.classList.toggle('ks-btn-active', follow);
    this.sidebarFollowHeaderBtn.setAttribute('aria-pressed', String(follow));
    this.sidebarFollowHeaderBtn.title = follow
      ? 'Auto-scroll to current subtitle (on)'
      : 'Auto-scroll paused — click to follow live';
    if (follow && this.sidebarMode === 'browser') {
      this.updateBrowserActive();
    }
  }

  private patchBrowserLines(compound: string) {
    if (this.sidebarMode !== 'browser') return;
    const lines = this.getBrowserLines();
    if (lines.length === 0) return;
    const items = this.sidebarListEl.querySelectorAll<HTMLElement>('.ks-history-item');
    for (const item of items) {
      const cueId = item.dataset.subId;
      if (!cueId) continue;
      const cue = this.browserLinesById.get(cueId);
      if (!cue || !cue.text.replace(/\n/g, '').includes(compound)) continue;
      const textEl = item.querySelector<HTMLElement>('.ks-history-text');
      if (textEl) {
        this.renderBrowserLineTokens(cue, textEl, false);
      }
    }
  }

  private refreshBrowserLineStatuses() {
    if (!this.sidebarEl.classList.contains('ks-open') || this.sidebarMode !== 'browser') return;
    const lines = this.getBrowserLines();
    if (lines.length === 0) return;

    const items = this.sidebarListEl.querySelectorAll<HTMLElement>('.ks-history-item');
    for (const item of items) {
      const cueId = item.dataset.subId;
      const textEl = item.querySelector<HTMLElement>('.ks-history-text');
      if (!cueId || !textEl) continue;
      const cue = this.browserLinesById.get(cueId);
      if (!cue) continue;

      const lineText = cue.text.replace(/\n/g, ' ').trim();
      const { tokens: freshTokens } = this.tokenizeLine(lineText);
      const renderedTokens = Array.from(textEl.querySelectorAll<HTMLElement>('.ks-token'));
      const changed =
        renderedTokens.length !== freshTokens.length ||
        freshTokens.some((t, i) => {
          const m = renderedTokens[i].className.match(/ks-status-([a-z_]+)/);
          return !m || m[1] !== t.status;
        });
      if (changed) {
        this.renderBrowserLineTokens(cue, textEl, false);
      }
    }
  }

  private async renderLibrarySidebar() {
    this.sidebarSearchWrapEl.classList.add('ks-hidden');
    this.sidebarLibCtaEl.classList.remove('ks-hidden');
    this.sidebarFollowHeaderBtn.classList.add('ks-hidden');
    const titleEl = this.sidebarEl.querySelector('.ks-sidebar-header span');
    if (titleEl) titleEl.textContent = 'Subtitle Library';

    this.sidebarListEl.removeAttribute('role');
    this.sidebarListEl.innerHTML = `<div class="ks-sidebar-empty">Loading library…</div>`;

    let lib: SavedSubtitleTrack[];
    try {
      lib = await getSubtitleLibrary();
    } catch {
      if (this.sidebarMode === 'library' && this.sidebarEl.classList.contains('ks-open')) {
        this.sidebarListEl.innerHTML = `<div class="ks-sidebar-empty">Could not load Subtitle Library. Reload this page if the extension was updated.</div>`;
      }
      return;
    }
    if (this.sidebarMode !== 'library' || !this.sidebarEl.classList.contains('ks-open')) {
      return;
    }

    if (lib.length === 0 && this.availableNativeTracks.length === 0) {
      this.sidebarListEl.removeAttribute('role');
      this.sidebarListEl.innerHTML = `<div class="ks-sidebar-empty">No saved subtitle tracks yet. Search Jimaku.cc or import/pre-generate an .srt file in the Dashboard!</div>`;
      return;
    }

    this.sidebarListEl.setAttribute('role', 'list');
    const nativeItemsHtml = this.availableNativeTracks
      .map((nt, idx) => {
        const expectedId = `netflix:${nt.movieId || 'current'}:${nt.trackId}`;
        const isCurrent = this.activeTrackId === expectedId;
        const badge = nt.isClosedCaptions ? 'Netflix · CC' : 'Netflix Native';
        return `
          <div role="listitem">
            <button type="button" class="ks-history-item ks-lib-item-btn ${isCurrent ? 'ks-lib-current' : ''}" data-native-track-idx="${idx}" aria-pressed="${isCurrent}">
              <div class="ks-history-meta">
                <span>${escapeHtml(badge)} · ${escapeHtml(nt.format.toUpperCase())}</span>
                <span>${isCurrent ? 'Active' : 'Built-in'}</span>
              </div>
              <div class="ks-history-text ks-lib-item-title">${escapeHtml(nt.displayName)}</div>
              <div class="ks-lib-item-file">${escapeHtml(this.adapter.getMediaTitle())}</div>
            </button>
          </div>`;
      })
      .join('');

    const savedItemsHtml = lib
      .map((track) => {
        const isCurrent = track.id === this.activeTrackId;
        const sourceLabel =
          track.source === 'generated'
            ? 'AI Pre-Scan'
            : track.source === 'file'
              ? 'Local File'
              : track.source === 'netflix'
                ? 'Netflix'
                : track.source === 'youtube'
                  ? 'YouTube'
                  : track.source === 'kotomesh'
                    ? 'KotoMesh'
                    : 'Jimaku';
        return `
          <div role="listitem">
            <button type="button" class="ks-history-item ks-lib-item-btn ${isCurrent ? 'ks-lib-current' : ''}" data-track-id="${escapeHtml(track.id)}" aria-pressed="${isCurrent}">
              <div class="ks-history-meta">
                <span>${escapeHtml(sourceLabel)} · ${track.cues.length} lines</span>
                <span>${isCurrent ? 'Active' : this.formatOffset(track.offsetSec)}</span>
              </div>
              <div class="ks-history-text ks-lib-item-title">${escapeHtml(track.title || track.fileName)}</div>
              <div class="ks-lib-item-file">${escapeHtml(track.fileName)}</div>
            </button>
          </div>`;
      })
      .join('');

    this.sidebarListEl.innerHTML = `${nativeItemsHtml}${savedItemsHtml}`;
  }

  public hideToast() {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toastEl.classList.remove('ks-visible');
  }

  public showToast(message: string, durationMs = 3000) {
    if (!this.settings.enabled) return;
    this.toastEl.textContent = message;
    this.toastEl.classList.add('ks-visible');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('ks-visible');
    }, durationMs);
  }
}
