import { selectPrimaryVideo, type SiteAdapter } from './base';

function cleanCrunchyrollDocumentTitle(docTitle: string): string {
  return docTitle
    .replace(/\s*[-—–|]\s*Watch on Crunchyroll\s*$/i, '')
    .replace(/\s*[-—–|]\s*Crunchyroll\s*$/i, '')
    .replace(/^\s*Crunchyroll\s*[-—–|:]\s*/i, '')
    .replace(/^\s*Crunchyroll\s*$/i, '')
    .trim();
}

export const crunchyrollAdapter: SiteAdapter = {
  id: 'crunchyroll',
  displayName: 'Crunchyroll',

  matches(url: URL): boolean {
    const host = url.hostname.toLowerCase();
    return host === 'crunchyroll.com' || host.endsWith('.crunchyroll.com');
  },

  findVideo(): HTMLVideoElement | null {
    const player0 = document.querySelector<HTMLVideoElement>('video#player0, #player0 video');
    if (player0) return player0;

    const videosWithSrc = Array.from(document.querySelectorAll<HTMLVideoElement>('video[src]'));
    if (videosWithSrc.length > 0) {
      return selectPrimaryVideo(videosWithSrc) ?? videosWithSrc[0];
    }

    return selectPrimaryVideo(Array.from(document.querySelectorAll('video')));
  },

  findOverlayContainer(video: HTMLVideoElement): HTMLElement {
    if (document.fullscreenElement instanceof HTMLElement) {
      return document.fullscreenElement;
    }

    const candidates = [
      document.querySelector<HTMLElement>('#vilosRoot'),
      document.querySelector<HTMLElement>('.vilos-player'),
      document.querySelector<HTMLElement>('[data-testid="vilos-player"]'),
      video.parentElement,
    ];

    for (const el of candidates) {
      if (el) return el;
    }
    return document.body;
  },

  getMediaTitle(): string {
    const showTitle = document
      .querySelector<HTMLElement>('.show-title-link, [data-testid="show-title-link"]')
      ?.textContent?.trim();

    const episodeTitle = document
      .querySelector<HTMLElement>('[data-testid="episode-title"], h1')
      ?.textContent?.trim();

    if (showTitle && episodeTitle) {
      if (episodeTitle.toLowerCase().includes(showTitle.toLowerCase())) {
        return episodeTitle;
      }
      if (showTitle.toLowerCase().includes(episodeTitle.toLowerCase())) {
        return showTitle;
      }
      return `${showTitle} — ${episodeTitle}`;
    }

    return episodeTitle || showTitle || cleanCrunchyrollDocumentTitle(document.title) || 'Crunchyroll';
  },
};
