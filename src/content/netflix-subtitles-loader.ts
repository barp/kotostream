import type { ExtensionMessage, SavedSubtitleTrack, SubtitleLine } from '../types';
import {
  NETFLIX_BRIDGE_CHANNEL,
  doesDomSubtitleMatchTrack,
  extractMovieIdFromUrl,
  isAllowedNetflixSubtitleUrl,
  isJapaneseSubtitleText,
  pickBestNetflixJapaneseTrack,
  type NetflixSubtitleTrackInfo,
} from '../core/netflix-subtitles';
import { parseSubtitleFile } from '../core/subtitle-parser';
import { normalizeVideoUrlKey } from '../core/storage';

const HIDE_NATIVE_STYLE_ID = 'kotostream-hide-netflix-native-subs';
const DOM_MISMATCH_THRESHOLD = 5;
const MIN_UNVERIFIED_DIRECT_CUES = 15;

export interface NetflixSubtitleControllerOptions {
  getMediaTitle: () => string;
  isEnabled: () => boolean;
  /** Returns true if a full track (saved, Jimaku, file, AI, or Netflix) is currently loaded for this episode */
  hasFullTrackLoaded: () => boolean;
  /** Returns true if the user manually chose or has a saved non-Netflix track for the current URL */
  hasUserTrackOverride: () => boolean;
  /** Returns the cues of the currently active track ONLY if its source is 'netflix' */
  getActiveNetflixCues?: () => SubtitleLine[] | null;
  /** Called immediately when the watched Netflix movieId changes (including popstate / SPA transitions) */
  onMovieChanged?: (movieId: string | null) => void;
  /** Called when an auto-loaded Netflix track fails live consistency against Netflix's native Japanese DOM */
  onTrackMismatch?: () => void;
  onAutoLoadTrack: (track: SavedSubtitleTrack) => void;
  onAvailableTracksChanged: (tracks: NetflixSubtitleTrackInfo[]) => void;
  onDomSubtitle: (text: string | null) => void;
}

/**
 * Coordinates with the MAIN-world `netflix-bridge.js` to discover, fetch, parse,
 * and auto-load Netflix's native Japanese subtitles on `netflix.com/watch/*`,
 * with smart native-overlay suppression, strict movieId isolation, and DOM fallback.
 */
export class NetflixSubtitleController {
  private opts: NetflixSubtitleControllerOptions;
  private started = false;
  private currentMovieId: string | null = null;
  private tracksByMovieId = new Map<string, NetflixSubtitleTrackInfo[]>();
  private parsedTrackCache = new Map<string, SavedSubtitleTrack>();
  private inFlightAutoLoadMovieId: string | null = null;
  private autoLoadedMovieId: string | null = null;
  private mismatchedMovieId: string | null = null;
  private pendingBridgeFetches = new Map<
    string,
    { resolve: (text: string) => void; reject: (err: Error) => void; timer: number }
  >();

  private domObserver: MutationObserver | null = null;
  private domCheckTimer: number | null = null;
  private lastDomSubtitleText = '';
  private lastCheckedDomText = '';
  private consecutiveDomMismatchCount = 0;
  private domFallbackActive = false;
  private nativeSubLooksNonJapanese = false;

  constructor(opts: NetflixSubtitleControllerOptions) {
    this.opts = opts;
  }

  public start() {
    if (this.started) return;
    this.started = true;
    window.addEventListener('message', this.handleWindowMessage);
    this.startDomObserver();
    this.syncUrl(window.location.href);
  }

  public stop() {
    if (!this.started) return;
    this.started = false;
    window.removeEventListener('message', this.handleWindowMessage);
    if (this.domObserver) {
      this.domObserver.disconnect();
      this.domObserver = null;
    }
    if (this.domCheckTimer !== null) {
      clearTimeout(this.domCheckTimer);
      this.domCheckTimer = null;
    }
    for (const pending of this.pendingBridgeFetches.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Netflix subtitle controller stopped'));
    }
    this.pendingBridgeFetches.clear();
    this.setNativeSubsHidden(false);
    this.domFallbackActive = false;
    this.lastDomSubtitleText = '';
  }

  public syncUrl(rawUrl: string) {
    const nextMovieId = extractMovieIdFromUrl(rawUrl);
    if (nextMovieId === this.currentMovieId) {
      this.syncNativeSubtitleSuppression();
      return;
    }

    this.currentMovieId = nextMovieId;
    this.inFlightAutoLoadMovieId = null;
    this.autoLoadedMovieId = null;
    this.mismatchedMovieId = null;
    this.lastDomSubtitleText = '';
    this.lastCheckedDomText = '';
    this.consecutiveDomMismatchCount = 0;
    this.domFallbackActive = false;
    this.nativeSubLooksNonJapanese = false;
    this.setNativeSubsHidden(false);

    // Notify host immediately so any loaded track from the previous episode is cleared
    // before we evaluate hasFullTrackLoaded() for the new movieId.
    this.opts.onMovieChanged?.(nextMovieId);

    if (!nextMovieId) {
      this.opts.onAvailableTracksChanged([]);
      return;
    }

    const cachedTracks = this.getFullJapaneseTracksForMovie(nextMovieId);
    this.opts.onAvailableTracksChanged(cachedTracks);

    // Ask MAIN-world bridge for any tracks discovered at document_start or pre-fetched by Netflix
    window.postMessage(
      {
        channel: NETFLIX_BRIDGE_CHANNEL,
        type: 'REQUEST_TRACKS',
        movieId: nextMovieId,
      },
      '*'
    );

    if (cachedTracks.length > 0) {
      void this.maybeAutoLoadForCurrentMovie();
    }
  }

  /**
   * Called after OverlayManager finishes checking saved tracks for the current URL
   * or when KotoStream is toggled on/off.
   */
  public refreshState() {
    if (!this.opts.isEnabled()) {
      this.setNativeSubsHidden(false);
      return;
    }
    this.syncNativeSubtitleSuppression();
    if (this.currentMovieId && !this.opts.hasUserTrackOverride() && !this.opts.hasFullTrackLoaded()) {
      void this.maybeAutoLoadForCurrentMovie();
    }
  }

  public getAvailableTracks(): NetflixSubtitleTrackInfo[] {
    if (!this.currentMovieId) return [];
    return this.getFullJapaneseTracksForMovie(this.currentMovieId);
  }

  /**
   * Fetches and parses a specific Netflix Japanese subtitle track (used both for default auto-load
   * and when switching tracks from the Library sidebar).
   */
  public async loadTrack(trackInfo: NetflixSubtitleTrackInfo): Promise<SavedSubtitleTrack | null> {
    const cacheKey = `${trackInfo.movieId}:${trackInfo.trackId}:${trackInfo.urls[0] ?? ''}`;
    const cached = this.parsedTrackCache.get(cacheKey);
    if (cached && cached.cues.length > 0) {
      this.consecutiveDomMismatchCount = 0;
      this.lastCheckedDomText = '';
      return {
        ...cached,
        title: this.opts.getMediaTitle() || cached.title,
      };
    }

    const candidateUrls = [...trackInfo.urls, ...(trackInfo.fallbackUrls ?? [])];
    let cues: SubtitleLine[] = [];
    for (const url of candidateUrls) {
      if (!isAllowedNetflixSubtitleUrl(url)) continue;
      const rawText = await this.fetchSubtitleText(url);
      if (!rawText) continue;
      const parsed = parseSubtitleFile(rawText);
      if (parsed.length > 0) {
        cues = parsed;
        break;
      }
    }

    if (cues.length === 0) return null;

    const now = Date.now();
    const canonicalUrlKey =
      trackInfo.movieId && /^\d+$/.test(trackInfo.movieId)
        ? `netflix.com/watch/${trackInfo.movieId}`
        : normalizeVideoUrlKey(window.location.href);

    const savedLikeTrack: SavedSubtitleTrack = {
      id: `netflix:${trackInfo.movieId || 'current'}:${trackInfo.trackId}`,
      title: this.opts.getMediaTitle() || 'Netflix',
      fileName: trackInfo.displayName,
      urlKey: canonicalUrlKey,
      offsetSec: 0,
      source: 'netflix',
      cues,
      createdAt: now,
      updatedAt: now,
    };

    this.parsedTrackCache.set(cacheKey, savedLikeTrack);
    if (this.parsedTrackCache.size > 20) {
      const oldest = this.parsedTrackCache.keys().next().value;
      if (oldest !== undefined) this.parsedTrackCache.delete(oldest);
    }

    this.consecutiveDomMismatchCount = 0;
    this.lastCheckedDomText = '';
    if (this.mismatchedMovieId === trackInfo.movieId) {
      this.mismatchedMovieId = null;
    }

    return savedLikeTrack;
  }

  private getFullJapaneseTracksForMovie(movieId: string): NetflixSubtitleTrackInfo[] {
    if (!movieId || !/^\d+$/.test(movieId)) return [];
    const exact = this.tracksByMovieId.get(movieId) ?? [];
    return exact.filter((t) => !t.isForcedNarrative && t.urls.length > 0);
  }

  private purgeParsedCacheForMovie(movieId: string) {
    const prefix = `${movieId}:`;
    for (const key of Array.from(this.parsedTrackCache.keys())) {
      if (key.startsWith(prefix)) {
        this.parsedTrackCache.delete(key);
      }
    }
  }

  private handleWindowMessage = (event: MessageEvent) => {
    if (event.source !== window || !event.data || typeof event.data !== 'object') return;
    const msg = event.data as {
      channel?: string;
      type?: string;
      movieId?: string;
      tracks?: NetflixSubtitleTrackInfo[];
      url?: string;
      text?: string;
      unverified?: boolean;
      requestId?: string;
      error?: string;
    };
    if (msg.channel !== NETFLIX_BRIDGE_CHANNEL) return;

    if (msg.type === 'FETCH_TRACK_RESULT' && msg.requestId) {
      const pending = this.pendingBridgeFetches.get(msg.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingBridgeFetches.delete(msg.requestId);
      if (msg.text) {
        pending.resolve(msg.text);
      } else {
        pending.reject(new Error(msg.error || 'Netflix bridge fetch failed'));
      }
      return;
    }

    if (msg.type === 'TRACKS_DISCOVERED' && Array.isArray(msg.tracks)) {
      const movieId = typeof msg.movieId === 'string' && /^\d+$/.test(msg.movieId) ? msg.movieId : '';
      if (!movieId) return;

      const prevTracks = this.tracksByMovieId.get(movieId);
      const prevSig = prevTracks?.map((t) => `${t.trackId}:${t.urls[0] ?? ''}`).join('|') ?? '';
      const nextSig = msg.tracks.map((t) => `${t.trackId}:${t.urls[0] ?? ''}`).join('|');

      this.tracksByMovieId.delete(movieId);
      this.tracksByMovieId.set(movieId, msg.tracks);
      if (this.tracksByMovieId.size > 30) {
        const oldest = this.tracksByMovieId.keys().next().value;
        if (oldest !== undefined) this.tracksByMovieId.delete(oldest);
      }

      if (prevSig !== nextSig && this.mismatchedMovieId === movieId) {
        this.mismatchedMovieId = null;
      }

      if (this.currentMovieId && movieId === this.currentMovieId) {
        const fullTracks = this.getFullJapaneseTracksForMovie(this.currentMovieId);
        this.opts.onAvailableTracksChanged(fullTracks);
        if (fullTracks.length > 0) {
          void this.maybeAutoLoadForCurrentMovie();
        }
      }
      return;
    }

    if (msg.type === 'DIRECT_SUBTITLE_TEXT' && typeof msg.text === 'string' && msg.text.length > 0) {
      const movieId = typeof msg.movieId === 'string' && /^\d+$/.test(msg.movieId) ? msg.movieId : '';
      if (!this.currentMovieId || movieId !== this.currentMovieId) {
        return;
      }
      if (this.mismatchedMovieId === this.currentMovieId) {
        return;
      }
      if (!this.opts.isEnabled() || this.opts.hasUserTrackOverride() || this.opts.hasFullTrackLoaded()) {
        return;
      }
      // If we already have authoritative manifest tracks for this episode, ignore any
      // unverified XHR/fetch subtitle payload (which could be a prefetched next episode,
      // trailer, or ad).
      if (msg.unverified && this.getFullJapaneseTracksForMovie(this.currentMovieId).length > 0) {
        return;
      }

      const cues = parseSubtitleFile(msg.text);
      if (cues.length === 0) return;
      if (msg.unverified && cues.length < MIN_UNVERIFIED_DIRECT_CUES) {
        return;
      }

      const now = Date.now();
      const track: SavedSubtitleTrack = {
        id: `netflix:${this.currentMovieId}:direct`,
        title: this.opts.getMediaTitle() || 'Netflix',
        fileName: 'Netflix · Japanese',
        urlKey: `netflix.com/watch/${this.currentMovieId}`,
        offsetSec: 0,
        source: 'netflix',
        cues,
        createdAt: now,
        updatedAt: now,
      };
      this.autoLoadedMovieId = this.currentMovieId;
      this.domFallbackActive = false;
      this.consecutiveDomMismatchCount = 0;
      this.lastCheckedDomText = '';
      this.opts.onAutoLoadTrack(track);
      this.syncNativeSubtitleSuppression();
    }
  };

  private async maybeAutoLoadForCurrentMovie(): Promise<void> {
    if (!this.opts.isEnabled()) return;
    const movieId = this.currentMovieId;
    if (!movieId) return;
    if (this.mismatchedMovieId === movieId) return;
    if (this.opts.hasUserTrackOverride() || this.opts.hasFullTrackLoaded()) return;
    if (this.inFlightAutoLoadMovieId === movieId || this.autoLoadedMovieId === movieId) return;

    const candidates = this.getFullJapaneseTracksForMovie(movieId);
    const best = pickBestNetflixJapaneseTrack(candidates);
    if (!best) return;

    this.inFlightAutoLoadMovieId = movieId;
    try {
      const loaded = await this.loadTrack(best);
      if (!loaded) return;
      // Guard against SPA navigation or user manual override while fetch was in flight
      if (!this.opts.isEnabled() || this.currentMovieId !== movieId) return;
      if (this.mismatchedMovieId === movieId) return;
      if (this.opts.hasUserTrackOverride() || this.opts.hasFullTrackLoaded()) return;

      this.autoLoadedMovieId = movieId;
      this.domFallbackActive = false;
      this.consecutiveDomMismatchCount = 0;
      this.lastCheckedDomText = '';
      this.opts.onAutoLoadTrack(loaded);
      this.syncNativeSubtitleSuppression();
    } finally {
      if (this.inFlightAutoLoadMovieId === movieId) {
        this.inFlightAutoLoadMovieId = null;
      }
    }
  }

  private async fetchSubtitleText(url: string): Promise<string | null> {
    // 1. Prefer background service worker fetch (immune to Netflix page CSP / CORS)
    if (chrome.runtime?.id) {
      try {
        const res = (await chrome.runtime.sendMessage({
          type: 'NETFLIX_FETCH_SUBTITLE',
          url,
        } satisfies ExtensionMessage)) as { text?: string; error?: string } | undefined;
        if (res?.text) {
          return res.text;
        }
      } catch {
        // Fall through to MAIN-world bridge fetch
      }
    }

    // 2. Fallback: fetch from MAIN-world bridge (shares Netflix page origin/credentials)
    try {
      return await this.fetchViaBridge(url);
    } catch {
      return null;
    }
  }

  private fetchViaBridge(url: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const requestId = `nf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const timer = window.setTimeout(() => {
        this.pendingBridgeFetches.delete(requestId);
        reject(new Error('Netflix bridge fetch timed out'));
      }, 12000);

      this.pendingBridgeFetches.set(requestId, { resolve, reject, timer });
      window.postMessage(
        {
          channel: NETFLIX_BRIDGE_CHANNEL,
          type: 'FETCH_TRACK_URL',
          requestId,
          url,
        },
        '*'
      );
    });
  }

  private startDomObserver() {
    if (this.domObserver) return;
    this.domObserver = new MutationObserver(() => {
      if (this.domCheckTimer !== null) return;
      this.domCheckTimer = window.setTimeout(() => {
        this.domCheckTimer = null;
        this.inspectNativeSubtitleDom();
      }, 40);
    });
    this.domObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  private readNativeTimedText(): string {
    const container = document.querySelector<HTMLElement>('.player-timedtext');
    if (!container) return '';

    const extractNodeText = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) {
        return node.nodeValue ?? '';
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      const el = node as HTMLElement;
      const tag = el.tagName.toLowerCase();
      if (tag === 'rt' || tag === 'rp') return '';
      if (tag === 'br') return '\n';
      const rubyStyle = el.style?.getPropertyValue('ruby-position') || el.getAttribute('tts:ruby') || '';
      if (rubyStyle.toLowerCase() === 'text') return '';

      let out = '';
      for (const child of Array.from(el.childNodes)) {
        out += extractNodeText(child);
      }
      if (el.classList.contains('player-timedtext-text-container') && out.trim()) {
        out += '\n';
      }
      return out;
    };

    const raw = extractNodeText(container);
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  private inspectNativeSubtitleDom() {
    if (!this.opts.isEnabled() || !this.currentMovieId) {
      this.setNativeSubsHidden(false);
      return;
    }

    const text = this.readNativeTimedText();

    // Detect if user intentionally has non-Japanese subtitles (e.g. English) turned on in Netflix
    if (text) {
      this.nativeSubLooksNonJapanese = !isJapaneseSubtitleText(text);
    }

    if (this.opts.hasFullTrackLoaded()) {
      // Live consistency guard: if Netflix's own native `.player-timedtext` DOM is rendering
      // Japanese dialogue and 5 consecutive distinct dialogue lines do not appear anywhere in
      // an auto-loaded `netflix` track, that track belongs to a different episode/asset.
      // Automatically discard it and fall back cleanly to live Netflix DOM captions.
      if (text && isJapaneseSubtitleText(text) && text !== this.lastCheckedDomText) {
        this.lastCheckedDomText = text;
        const activeNetflixCues = this.opts.getActiveNetflixCues?.();
        if (activeNetflixCues && activeNetflixCues.length > 0) {
          const matched = doesDomSubtitleMatchTrack(text, activeNetflixCues);
          if (matched === true) {
            this.consecutiveDomMismatchCount = 0;
          } else if (matched === false) {
            this.consecutiveDomMismatchCount += 1;
            if (this.consecutiveDomMismatchCount >= DOM_MISMATCH_THRESHOLD) {
              this.consecutiveDomMismatchCount = 0;
              this.mismatchedMovieId = this.currentMovieId;
              this.autoLoadedMovieId = null;
              this.purgeParsedCacheForMovie(this.currentMovieId);
              this.opts.onTrackMismatch?.();
              this.domFallbackActive = true;
              this.setNativeSubsHidden(true);
              this.lastDomSubtitleText = text;
              this.opts.onDomSubtitle(text);
              return;
            }
          }
        }
      }

      this.domFallbackActive = false;
      this.syncNativeSubtitleSuppression();
      return;
    }

    // Fallback: if no full TTML/VTT track was captured (e.g. extension reloaded on an already-open tab),
    // mirror Netflix's live Japanese DOM subtitles into KotoStream for immediate hover & card mining.
    if (text && isJapaneseSubtitleText(text)) {
      this.domFallbackActive = true;
      this.setNativeSubsHidden(true);
      if (text !== this.lastDomSubtitleText) {
        this.lastDomSubtitleText = text;
        this.opts.onDomSubtitle(text);
      }
    } else if (this.domFallbackActive) {
      if (this.lastDomSubtitleText !== '') {
        this.lastDomSubtitleText = '';
        this.opts.onDomSubtitle(null);
      }
      if (text && !isJapaneseSubtitleText(text)) {
        this.domFallbackActive = false;
        this.setNativeSubsHidden(false);
      }
    }
  }

  private syncNativeSubtitleSuppression() {
    if (!this.opts.isEnabled() || !this.currentMovieId) {
      this.setNativeSubsHidden(false);
      return;
    }
    const shouldHide =
      (this.opts.hasFullTrackLoaded() || this.domFallbackActive) && !this.nativeSubLooksNonJapanese;
    this.setNativeSubsHidden(shouldHide);
  }

  private setNativeSubsHidden(hidden: boolean) {
    const existing = document.getElementById(HIDE_NATIVE_STYLE_ID);
    if (hidden) {
      if (!existing) {
        const style = document.createElement('style');
        style.id = HIDE_NATIVE_STYLE_ID;
        style.textContent = `.player-timedtext, .player-timedtext-text-container { opacity: 0 !important; pointer-events: none !important; }`;
        (document.head || document.documentElement).appendChild(style);
      }
    } else if (existing) {
      existing.remove();
    }
  }
}
