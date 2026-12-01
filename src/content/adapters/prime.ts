import { selectPrimaryVideo, type SiteAdapter } from './base';

const EPISODE_HINT_REGEX =
  /(?:\bS[0-9０-９]+\s*[,·•.\s-]*E(?:p\.?)?\s*[0-9０-９]+|\bSeason\s*[0-9０-９]+.*?\bE(?:p\.?|pisode)?\s*[0-9０-９]+|\b\d+x\d{1,4}\b|\bEpisode\s*[0-9０-９]+|\bEp\.?\s*[0-9０-９]+|\bE[0-9０-９]{1,4}\b|エピソード\s*[0-9０-９]+|第\s*[0-9０-９]+\s*話|[0-9０-９]+\s*話|(?:^|\s)[#＃♯]\s*[0-9０-９]{1,4}(?=\D|$)|^[0-9０-９]{1,4}(?:\.\s+\S|．\s*[^\d０-９\s]))/i;

function cleanPrimeDocumentTitle(docTitle: string): string {
  return docTitle
    .replace(/\s*(?:[—–―－─‒−‐‑-]|[|｜])\s*(?:Amazon\s*)?Prime Video.*$/i, '')
    .replace(/^\s*(?:Amazon(?:\.co\.jp|\.com)?|Prime Video)\s*[:：]\s*/i, '')
    .replace(/^\s*(?:Amazon\s*)?Prime Video\s*$/i, '')
    .replace(/^\s*Watch\s+/i, '')
    .replace(/を観る\s*$/, '')
    .trim();
}

// Cache the last observed player title + episode text per URL, because Prime Video
// hides/unmounts its player header overlay as soon as the mouse leaves the video to click the popup!
let cachedUrl = '';
let cachedTitle = '';
let cachedEpisodeText = '';

function findEpisodeTextViaTreeWalker(root: Node): string {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  let inspected = 0;

  while ((node = walker.nextNode()) && inspected < 1500) {
    inspected++;
    const parent = node.parentElement;
    if (!parent) continue;
    const tag = parent.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
    if (parent.closest('#kotostream-overlay-host')) continue;

    const text = node.nodeValue?.trim() || '';
    if (text.length < 2 || text.length > 120) continue;

    if (EPISODE_HINT_REGEX.test(text)) {
      return text;
    }
  }
  return '';
}

function scanPrimePlayerMetadata(): { title: string; episodeText: string } {
  if (window.location.href !== cachedUrl) {
    cachedUrl = window.location.href;
    cachedTitle = '';
    cachedEpisodeText = '';
  }

  // 1. Direct Prime Video selectors (fast, keeps cache fresh across in-player episode switches)
  const titleEl = document.querySelector<HTMLElement>(
    '.atvwebplayersdk-title-text, [class*="atvwebplayersdk-title-text"], [data-automation-id="title"], .dv-node-dp-title, h1[data-automation-id="title"]'
  );
  const directTitle = titleEl?.textContent?.trim();
  const subtitleEl = document.querySelector<HTMLElement>(
    '.atvwebplayersdk-subtitle-text, [class*="atvwebplayersdk-subtitle-text"], [data-automation-id="subtitle"], [data-automation-id="ep-title"], .dv-node-dp-episode-title'
  );
  const directEp = subtitleEl?.textContent?.trim();

  if (directTitle) {
    if (cachedTitle && directTitle !== cachedTitle && !directEp) {
      cachedEpisodeText = '';
    }
    cachedTitle = directTitle;
  }
  if (directEp) {
    cachedEpisodeText = directEp;
  }

  // 2. Check browser MediaSession metadata (Prime populates this for OS media controls!)
  const msMeta = typeof navigator !== 'undefined' ? navigator.mediaSession?.metadata : null;
  if (msMeta && (!cachedTitle || !cachedEpisodeText || !EPISODE_HINT_REGEX.test(cachedEpisodeText))) {
    const msTitle = msMeta.title?.trim() || '';
    const msAlbum = msMeta.album?.trim() || '';
    const msArtist = msMeta.artist?.trim() || '';

    // When both album (series) and title (episode) exist, prefer album as the series title
    if (
      !cachedTitle &&
      msAlbum &&
      !/prime video/i.test(msAlbum) &&
      !EPISODE_HINT_REGEX.test(msAlbum)
    ) {
      cachedTitle = msAlbum;
      if (!cachedEpisodeText && msTitle && msTitle !== msAlbum && !/prime video/i.test(msTitle)) {
        cachedEpisodeText = msTitle;
      }
    }

    const msParts = [msTitle, msAlbum, msArtist].filter(Boolean);
    for (const part of msParts) {
      if (EPISODE_HINT_REGEX.test(part)) {
        if (!directEp) cachedEpisodeText = part;
      } else if (!cachedTitle && !/prime video/i.test(part)) {
        cachedTitle = part;
      }
    }
  }

  // 3. Class-agnostic TreeWalker scan inside Prime's player container (works even with hashed CSS classes!)
  if (!cachedEpisodeText || !EPISODE_HINT_REGEX.test(cachedEpisodeText)) {
    const playerRoot =
      document.querySelector('#dv-web-player, .webPlayerSDKContainer, .cascadesContainer, [class*="webPlayer"]') ??
      document.body;
    if (playerRoot) {
      const found = findEpisodeTextViaTreeWalker(playerRoot);
      if (found) {
        cachedEpisodeText = found;
      }
    }
  }

  return {
    title: cachedTitle || cleanPrimeDocumentTitle(document.title),
    episodeText: cachedEpisodeText,
  };
}

export const primeVideoAdapter: SiteAdapter = {
  id: 'prime',
  displayName: 'Amazon Prime Video',

  matches(url: URL): boolean {
    const host = url.hostname.toLowerCase();
    if (host.includes('primevideo.com')) return true;
    if (host.includes('amazon.')) {
      return (
        url.pathname.includes('/gp/video') ||
        url.pathname.includes('/video/') ||
        Boolean(document.querySelector('#dv-web-player, .webPlayerSDKContainer'))
      );
    }
    return false;
  },

  findVideo(): HTMLVideoElement | null {
    const scopedVideos = Array.from(
      document.querySelectorAll<HTMLVideoElement>(
        '#dv-web-player video, .webPlayerSDKContainer video, .cascadesContainer video, .rendererContainer video'
      )
    );
    const primary = selectPrimaryVideo(scopedVideos);
    if (primary) return primary;

    return selectPrimaryVideo(Array.from(document.querySelectorAll('video')));
  },

  findOverlayContainer(video: HTMLVideoElement): HTMLElement {
    if (document.fullscreenElement instanceof HTMLElement) {
      return document.fullscreenElement;
    }

    const candidates = [
      document.querySelector<HTMLElement>('.webPlayerSDKContainer'),
      document.querySelector<HTMLElement>('#dv-web-player'),
      document.querySelector<HTMLElement>('.cascadesContainer'),
      video.parentElement,
    ];

    for (const el of candidates) {
      if (el) return el;
    }
    return document.body;
  },

  getMediaTitle(): string {
    const { title, episodeText } = scanPrimePlayerMetadata();
    if (title && episodeText && !title.includes(episodeText)) {
      return `${title} — ${episodeText}`;
    }
    return title || episodeText || 'Amazon Prime Video';
  },
};
