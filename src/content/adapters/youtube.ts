import type { YouTubeCaptionTrackInfo } from '../../types';
import { extractYouTubeCaptionTracksFromHtml } from '../../core/youtube-subtitles';
import { selectPrimaryVideo, type SiteAdapter } from './base';

/**
 * Scans inline `<script>` elements in the current YouTube document for embedded
 * `ytInitialPlayerResponse` captionTracks without using `eval` or leaving the
 * isolated content-script world. Short-circuits as soon as tracks are found.
 */
export function detectYouTubeCaptionTracksInPage(): YouTubeCaptionTrackInfo[] {
  if (typeof document === 'undefined' || !document.scripts) {
    return [];
  }

  for (let i = 0; i < document.scripts.length; i++) {
    const scriptText = document.scripts[i]?.textContent;
    if (!scriptText || !scriptText.includes('captionTracks')) continue;

    const tracks = extractYouTubeCaptionTracksFromHtml(scriptText);
    if (tracks.length > 0) {
      return tracks;
    }
  }

  return [];
}

export const youtubeAdapter: SiteAdapter = {
  id: 'youtube',
  displayName: 'YouTube',

  matches(url: URL): boolean {
    return url.hostname.toLowerCase().includes('youtube.com');
  },

  findVideo(): HTMLVideoElement | null {
    const main = document.querySelector<HTMLVideoElement>('video.html5-main-video');
    if (main) return main;
    return selectPrimaryVideo(Array.from(document.querySelectorAll('video')));
  },

  findOverlayContainer(video: HTMLVideoElement): HTMLElement {
    if (document.fullscreenElement instanceof HTMLElement) {
      return document.fullscreenElement;
    }
    return (
      document.querySelector<HTMLElement>('.html5-video-player') ??
      video.parentElement ??
      document.body
    );
  },

  getMediaTitle(): string {
    const h1 = document.querySelector<HTMLElement>('h1.ytd-watch-metadata yt-formatted-string');
    return h1?.textContent?.trim() || document.title.replace(/\s*-\s*YouTube$/, '').trim() || 'YouTube';
  },
};
