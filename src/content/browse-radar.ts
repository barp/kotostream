import type {
  EpisodeProfile,
  EpisodeRadarScore,
  ExtensionMessage,
  VocabEntry,
} from '../types';
import {
  extractMediaKeyFromUrl,
  normalizeProfileTitle,
  scoreProfileAgainstVocab,
} from '../core/episode-profile';
import { buildReadingIndex, type ReadingIndex } from '../core/tokenizer';

type BrowsePlatform = 'netflix' | 'youtube';

interface TrackedCard {
  cardEl: HTMLElement;
  thumbEl: HTMLElement;
  mediaKey?: string;
  titleNorm?: string;
  visible: boolean;
}

const STYLE_ID = 'ks-browse-radar-style';
const BADGE_CLASS = 'ks-radar-badge';
const ANCHOR_CLASS = 'ks-radar-anchor';
const MUTATION_DEBOUNCE_MS = 350;
const QUERY_FLUSH_DELAY_MS = 80;
const MAX_BATCH_SIZE = 30;

const NETFLIX_CARD_SELECTOR =
  '.title-card, .title-card-container, .slider-item, a[href*="/watch/"], a[href*="/title/"]';
const YOUTUBE_CARD_SELECTOR =
  'ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer';

const RADAR_STYLES = `
.${ANCHOR_CLASS} {
  position: relative !important;
}
.${BADGE_CLASS} {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 25;
  pointer-events: none;
  user-select: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 11px;
  font-weight: 700;
  line-height: 1.35;
  letter-spacing: 0.01em;
  color: #f8fafc;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
  border: 1px solid rgba(255, 255, 255, 0.16);
  white-space: nowrap;
  max-width: calc(100% - 12px);
  overflow: hidden;
  text-overflow: ellipsis;
}
.${BADGE_CLASS}.ks-radar-high {
  background: rgba(5, 150, 105, 0.88);
  border-color: rgba(52, 211, 153, 0.45);
}
.${BADGE_CLASS}.ks-radar-mid {
  background: rgba(79, 70, 229, 0.88);
  border-color: rgba(129, 140, 248, 0.45);
}
.${BADGE_CLASS}.ks-radar-low {
  background: rgba(217, 119, 6, 0.88);
  border-color: rgba(251, 191, 36, 0.45);
}
`;

function detectBrowsePlatform(): BrowsePlatform | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const host = window.location.hostname.toLowerCase();
  if (host === 'netflix.com' || host.endsWith('.netflix.com')) return 'netflix';
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) return 'youtube';
  return null;
}

function isRadarOwnedNode(node: Node): boolean {
  return node instanceof HTMLElement && node.classList.contains(BADGE_CLASS);
}

function extractProfilesFromResponse(response: unknown): EpisodeProfile[] {
  if (!response) return [];
  if (Array.isArray(response)) return response as EpisodeProfile[];
  if (typeof response === 'object') {
    const obj = response as Record<string, unknown>;
    if (Array.isArray(obj.profiles)) return obj.profiles as EpisodeProfile[];
    if (Array.isArray(obj.data)) return obj.data as EpisodeProfile[];
  }
  return [];
}

function getTierClass(knownPercent: number): string {
  if (knownPercent >= 85) return 'ks-radar-high';
  if (knownPercent >= 70) return 'ks-radar-mid';
  return 'ks-radar-low';
}

export class BrowseRadarController {
  private readonly platform: BrowsePlatform | null;
  private vocabMap: Record<string, VocabEntry> = {};
  private readingIndex: ReadingIndex = new Map();
  private enabled = false;

  private mutationObserver: MutationObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private scanTimer: number | null = null;
  private flushTimer: number | null = null;
  private flushing = false;

  private readonly trackedCards = new Map<HTMLElement, TrackedCard>();
  private readonly queriedMediaKeys = new Set<string>();
  private readonly queriedTitleNorms = new Set<string>();
  private readonly pendingMediaKeys = new Set<string>();
  private readonly pendingTitleNorms = new Set<string>();

  private readonly profilesByMediaKey = new Map<string, EpisodeProfile>();
  private readonly profilesByTitleNorm = new Map<string, EpisodeProfile>();
  private readonly scoreCache = new Map<string, EpisodeRadarScore>();

  constructor(platform?: BrowsePlatform | null) {
    this.platform = platform !== undefined ? platform : detectBrowsePlatform();
  }

  start(vocabMap: Record<string, VocabEntry>, enabled: boolean): void {
    this.vocabMap = vocabMap;
    this.readingIndex = buildReadingIndex(vocabMap);
    this.scoreCache.clear();

    if (!this.platform) return;
    this.setEnabled(enabled);
  }

  updateVocab(vocabMap: Record<string, VocabEntry>): void {
    this.vocabMap = vocabMap;
    this.readingIndex = buildReadingIndex(vocabMap);
    this.scoreCache.clear();

    if (!this.platform || !this.enabled) return;
    this.renderAllMatchedCards();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!this.platform) return;

    if (enabled) {
      this.ensureStyleInjected();
      this.startObservers();
      this.scanDom();
      this.renderAllMatchedCards();
    } else {
      this.stopObservers();
      this.clearAllBadges();
      this.trackedCards.clear();
    }
  }

  destroy(): void {
    this.setEnabled(false);
    this.removeStyleElement();
    this.profilesByMediaKey.clear();
    this.profilesByTitleNorm.clear();
    this.scoreCache.clear();
    this.queriedMediaKeys.clear();
    this.queriedTitleNorms.clear();
    this.pendingMediaKeys.clear();
    this.pendingTitleNorms.clear();
  }

  private ensureStyleInjected(): void {
    if (typeof document === 'undefined') return;
    if (document.getElementById(STYLE_ID)) return;

    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = RADAR_STYLES;
    (document.head ?? document.documentElement)?.appendChild(style);
  }

  private removeStyleElement(): void {
    if (typeof document === 'undefined') return;
    document.getElementById(STYLE_ID)?.remove();
  }

  private startObservers(): void {
    if (typeof document === 'undefined') return;

    if (!this.intersectionObserver && typeof IntersectionObserver !== 'undefined') {
      this.intersectionObserver = new IntersectionObserver(
        (entries) => {
          if (!this.enabled) return;
          let queuedAny = false;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const cardEl = entry.target as HTMLElement;
            const tracked = this.trackedCards.get(cardEl);
            if (!tracked) continue;

            tracked.visible = true;
            if (!this.tryRenderCard(tracked)) {
              if (this.queueCardForQuery(tracked)) {
                queuedAny = true;
              }
            }
          }
          if (queuedAny) {
            this.scheduleQueryFlush();
          }
        },
        { rootMargin: '250px 0px' }
      );
    }

    if (!this.mutationObserver && typeof MutationObserver !== 'undefined') {
      this.mutationObserver = new MutationObserver((mutations) => {
        if (!this.enabled) return;
        if (typeof chrome !== 'undefined' && chrome.runtime && !chrome.runtime.id) {
          this.destroy();
          return;
        }

        // Ignore mutations caused exclusively by our own badge insertions/updates
        const hasRelevantMutation = mutations.some((m) => {
          if (isRadarOwnedNode(m.target)) return false;
          for (const n of m.addedNodes) {
            if (!isRadarOwnedNode(n)) return true;
          }
          for (const n of m.removedNodes) {
            if (!isRadarOwnedNode(n)) return true;
          }
          return false;
        });

        if (!hasRelevantMutation) return;
        this.scheduleDomScan();
      });

      const root = document.body ?? document.documentElement;
      if (root) {
        this.mutationObserver.observe(root, { childList: true, subtree: true });
      }
    }
  }

  private stopObservers(): void {
    if (this.scanTimer !== null) {
      window.clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
  }

  private scheduleDomScan(): void {
    if (this.scanTimer !== null) {
      window.clearTimeout(this.scanTimer);
    }
    this.scanTimer = window.setTimeout(() => {
      this.scanTimer = null;
      if (!this.enabled) return;
      this.scanDom();
    }, MUTATION_DEBOUNCE_MS);
  }

  private scanDom(): void {
    if (!this.enabled || !this.platform || typeof document === 'undefined') return;

    // Prune disconnected cards
    for (const [cardEl] of this.trackedCards) {
      if (!cardEl.isConnected) {
        this.intersectionObserver?.unobserve(cardEl);
        this.trackedCards.delete(cardEl);
      }
    }

    const candidates =
      this.platform === 'netflix'
        ? this.discoverNetflixCards()
        : this.discoverYouTubeCards();

    let queuedAny = false;
    for (const discovered of candidates) {
      const existing = this.trackedCards.get(discovered.cardEl);
      if (existing) {
        const identityChanged =
          existing.mediaKey !== discovered.mediaKey ||
          existing.titleNorm !== discovered.titleNorm;

        existing.thumbEl = discovered.thumbEl;
        existing.mediaKey = discovered.mediaKey;
        existing.titleNorm = discovered.titleNorm;

        if (identityChanged) {
          // Handle SPA-recycled card renderers cleanly
          if (!this.tryRenderCard(existing)) {
            this.removeBadgeFromCard(existing.cardEl);
            if (existing.visible && this.queueCardForQuery(existing)) {
              queuedAny = true;
            }
          }
        }
        continue;
      }

      const immediatelyVisible = !this.intersectionObserver;
      const tracked: TrackedCard = {
        ...discovered,
        visible: immediatelyVisible,
      };
      this.trackedCards.set(discovered.cardEl, tracked);

      if (this.intersectionObserver) {
        this.intersectionObserver.observe(discovered.cardEl);
      }

      // If we already have a cached profile, stamp right away without waiting
      if (!this.tryRenderCard(tracked) && immediatelyVisible) {
        if (this.queueCardForQuery(tracked)) {
          queuedAny = true;
        }
      }
    }

    if (queuedAny) {
      this.scheduleQueryFlush();
    }
  }

  private discoverNetflixCards(): Array<Omit<TrackedCard, 'visible'>> {
    const rawElements = Array.from(document.querySelectorAll<HTMLElement>(NETFLIX_CARD_SELECTOR));
    const seen = new Set<HTMLElement>();
    const results: Array<Omit<TrackedCard, 'visible'>> = [];

    for (const el of rawElements) {
      // Never stamp badges inside the active video player chrome
      if (el.closest('.watch-video, .NFPlayer, [data-uia="player"]')) continue;

      // Avoid double-tracking nested wrappers (.slider-item > .title-card-container > .title-card > a)
      if (
        (el.classList.contains('slider-item') || el.classList.contains('title-card-container')) &&
        el.querySelector('.title-card')
      ) {
        continue;
      }
      if (el.tagName === 'A' && el.closest('.title-card, .title-card-container, .slider-item')) {
        continue;
      }
      if (seen.has(el)) continue;
      seen.add(el);

      const link =
        el.tagName === 'A'
          ? (el as HTMLAnchorElement)
          : el.querySelector<HTMLAnchorElement>('a[href*="/watch/"], a[href*="/title/"]');

      let mediaKey: string | undefined;
      const href = link?.getAttribute('href');
      if (href) {
        try {
          const absUrl = new URL(href, window.location.origin).href;
          const extracted = extractMediaKeyFromUrl(absUrl);
          if (extracted.platform === 'netflix') {
            mediaKey = extracted.mediaKey;
          }
        } catch {
          // Ignore malformed href
        }
      }

      const rawTitle =
        link?.getAttribute('aria-label')?.trim() ||
        el.getAttribute('aria-label')?.trim() ||
        el.querySelector<HTMLImageElement>('img[alt]')?.getAttribute('alt')?.trim() ||
        el.querySelector<HTMLElement>('.fallback-text')?.textContent?.trim() ||
        el.querySelector<HTMLElement>('[aria-label]')?.getAttribute('aria-label')?.trim() ||
        '';
      const titleNorm = rawTitle ? normalizeProfileTitle(rawTitle) : undefined;

      if (!mediaKey && !titleNorm) continue;

      const thumbEl =
        el.querySelector<HTMLElement>('.boxart-container, .title-card-image, .ptrack-content') ??
        el;

      results.push({ cardEl: el, thumbEl, mediaKey, titleNorm });
    }

    return results;
  }

  private discoverYouTubeCards(): Array<Omit<TrackedCard, 'visible'>> {
    const cards = Array.from(document.querySelectorAll<HTMLElement>(YOUTUBE_CARD_SELECTOR));
    const results: Array<Omit<TrackedCard, 'visible'>> = [];

    for (const cardEl of cards) {
      const link = cardEl.querySelector<HTMLAnchorElement>(
        'a[href*="watch?v="], a[href*="/shorts/"]'
      );

      let mediaKey: string | undefined;
      const href = link?.getAttribute('href');
      if (href) {
        try {
          const absUrl = new URL(href, window.location.origin).href;
          const extracted = extractMediaKeyFromUrl(absUrl);
          if (extracted.platform === 'youtube') {
            mediaKey = extracted.mediaKey;
          }
        } catch {
          // Ignore malformed href
        }
      }

      const titleEl = cardEl.querySelector<HTMLElement>('#video-title');
      const rawTitle =
        titleEl?.getAttribute('title')?.trim() ||
        titleEl?.textContent?.trim() ||
        cardEl.querySelector<HTMLElement>('a#video-title-link')?.getAttribute('title')?.trim() ||
        '';
      const titleNorm = rawTitle ? normalizeProfileTitle(rawTitle) : undefined;

      if (!mediaKey && !titleNorm) continue;

      const thumbEl =
        cardEl.querySelector<HTMLElement>(
          'ytd-thumbnail, #thumbnail, .yt-thumbnail-view-model'
        ) ?? cardEl;

      results.push({ cardEl, thumbEl, mediaKey, titleNorm });
    }

    return results;
  }

  private queueCardForQuery(card: TrackedCard): boolean {
    let added = false;
    if (card.mediaKey && !this.queriedMediaKeys.has(card.mediaKey)) {
      this.pendingMediaKeys.add(card.mediaKey);
      added = true;
    }
    if (card.titleNorm && !this.queriedTitleNorms.has(card.titleNorm)) {
      this.pendingTitleNorms.add(card.titleNorm);
      added = true;
    }
    return added;
  }

  private scheduleQueryFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flushQueryQueue();
    }, QUERY_FLUSH_DELAY_MS);
  }

  private async flushQueryQueue(): Promise<void> {
    if (this.flushing || !this.enabled) return;
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
    if (!chrome.runtime.id) {
      this.destroy();
      return;
    }

    this.flushing = true;
    try {
      while (
        this.enabled &&
        (this.pendingMediaKeys.size > 0 || this.pendingTitleNorms.size > 0)
      ) {
        const batchMediaKeys = Array.from(this.pendingMediaKeys).slice(0, MAX_BATCH_SIZE);
        const batchTitleNorms = Array.from(this.pendingTitleNorms).slice(0, MAX_BATCH_SIZE);

        for (const key of batchMediaKeys) {
          this.pendingMediaKeys.delete(key);
          this.queriedMediaKeys.add(key);
        }
        for (const norm of batchTitleNorms) {
          this.pendingTitleNorms.delete(norm);
          this.queriedTitleNorms.add(norm);
        }

        const message: ExtensionMessage = {
          type: 'QUERY_EPISODE_PROFILES',
          mediaKeys: batchMediaKeys.length > 0 ? batchMediaKeys : undefined,
          titleNorms: batchTitleNorms.length > 0 ? batchTitleNorms : undefined,
        };

        try {
          const response = await chrome.runtime.sendMessage(message);
          if (!this.enabled) return;

          const profiles = extractProfilesFromResponse(response);
          if (profiles.length > 0) {
            this.ingestProfiles(profiles);
            this.renderAllMatchedCards();
          }
        } catch {
          // Extension context invalidated or background unavailable — stop gracefully
          if (!chrome.runtime?.id) {
            this.destroy();
            return;
          }
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private ingestProfiles(profiles: EpisodeProfile[]): void {
    for (const profile of profiles) {
      if (!profile || !profile.mediaKey) continue;
      this.profilesByMediaKey.set(profile.mediaKey, profile);
      this.scoreCache.delete(profile.mediaKey);

      if (profile.titleNorm) {
        const prev = this.profilesByTitleNorm.get(profile.titleNorm);
        if (!prev || profile.updatedAt >= prev.updatedAt) {
          this.profilesByTitleNorm.set(profile.titleNorm, profile);
        }
      }
    }
  }

  private findMatchingProfile(card: TrackedCard): EpisodeProfile | undefined {
    if (card.mediaKey) {
      const byKey = this.profilesByMediaKey.get(card.mediaKey);
      if (byKey) return byKey;
    }
    if (card.titleNorm) {
      return this.profilesByTitleNorm.get(card.titleNorm);
    }
    return undefined;
  }

  private getScore(profile: EpisodeProfile): EpisodeRadarScore {
    let score = this.scoreCache.get(profile.mediaKey);
    if (!score) {
      score = scoreProfileAgainstVocab(profile, this.vocabMap, this.readingIndex);
      this.scoreCache.set(profile.mediaKey, score);
    }
    return score;
  }

  private renderAllMatchedCards(): void {
    if (!this.enabled) return;
    for (const card of this.trackedCards.values()) {
      if (!card.cardEl.isConnected) continue;
      this.tryRenderCard(card);
    }
  }

  private tryRenderCard(card: TrackedCard): boolean {
    const profile = this.findMatchingProfile(card);
    if (!profile) return false;

    const score = this.getScore(profile);
    this.stampBadge(card, score);
    return true;
  }

  private stampBadge(card: TrackedCard, score: EpisodeRadarScore): void {
    const container = card.thumbEl.isConnected ? card.thumbEl : card.cardEl;
    if (!container.isConnected) return;

    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const pos = window.getComputedStyle(container).position;
      if (pos === 'static') {
        container.classList.add(ANCHOR_CLASS);
      }
    } else {
      container.classList.add(ANCHOR_CLASS);
    }

    const tierClass = getTierClass(score.knownPercent);
    const fullClass = `${BADGE_CLASS} ${tierClass}`;
    const label = `${score.knownPercent}% Known · ${score.oneTargetCount} 1T`;
    const tooltip = `${score.title} — ${score.knownPercent}% known · ${score.oneTargetCount} 1T lines · ${score.unknownUniqueCount} unknown words`;

    let badge = container.querySelector<HTMLDivElement>(`:scope > .${BADGE_CLASS}`);
    if (!badge) {
      // Clean up any stale badge nested elsewhere in the card
      this.removeBadgeFromCard(card.cardEl);
      badge = document.createElement('div');
      badge.className = fullClass;
      badge.textContent = label;
      badge.title = tooltip;
      badge.setAttribute('data-ks-media-key', score.mediaKey);
      container.appendChild(badge);
      return;
    }

    if (badge.className !== fullClass) badge.className = fullClass;
    if (badge.textContent !== label) badge.textContent = label;
    if (badge.title !== tooltip) badge.title = tooltip;
    if (badge.getAttribute('data-ks-media-key') !== score.mediaKey) {
      badge.setAttribute('data-ks-media-key', score.mediaKey);
    }
  }

  private removeBadgeFromCard(cardEl: HTMLElement): void {
    cardEl.querySelectorAll(`.${BADGE_CLASS}`).forEach((el) => el.remove());
  }

  private clearAllBadges(): void {
    if (typeof document === 'undefined') return;
    document.querySelectorAll(`.${BADGE_CLASS}`).forEach((el) => el.remove());
    document.querySelectorAll(`.${ANCHOR_CLASS}`).forEach((el) => el.classList.remove(ANCHOR_CLASS));
  }
}
