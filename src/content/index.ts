import type { ExtensionMessage, SavedSubtitleTrack } from '../types';
import { getSettings, getVocabMap } from '../core/storage';
import { parseMediaTitle } from '../core/title-parser';
import { buildEpisodeProfile, extractMediaKeyFromUrl } from '../core/episode-profile';
import { tokenizeForLanguage } from '../core/language-pack';
import { primeVideoAdapter } from './adapters/prime';
import { youtubeAdapter } from './adapters/youtube';
import { netflixAdapter } from './adapters/netflix';
import { crunchyrollAdapter } from './adapters/crunchyroll';
import { genericAdapter } from './adapters/generic';
import type { SiteAdapter } from './adapters/base';
import { OverlayManager } from './overlay/OverlayManager';
import { startVideoPrescan, stopVideoPrescan } from './prescan';
import { NetflixSubtitleController } from './netflix-subtitles-loader';
import { BrowseRadarController } from './browse-radar';

const ADAPTERS: SiteAdapter[] = [
  primeVideoAdapter,
  youtubeAdapter,
  netflixAdapter,
  crunchyrollAdapter,
  genericAdapter,
];

function selectAdapter(): SiteAdapter {
  const url = new URL(window.location.href);
  return ADAPTERS.find((a) => a.matches(url)) ?? genericAdapter;
}

async function init() {
  // Prevent double initialization
  if ((window as unknown as { __kotostreamInit?: boolean }).__kotostreamInit) return;
  (window as unknown as { __kotostreamInit?: boolean }).__kotostreamInit = true;

  // Clean up any stale overlay host left in the DOM from before an extension reload
  document.querySelectorAll('#kotostream-overlay-host').forEach((el) => el.remove());

  const adapter = selectAdapter();
  const [settings, vocabMap] = await Promise.all([getSettings(), getVocabMap()]);
  let isEnabled = settings.enabled;
  let showBrowseRadar = settings.overlay.showBrowseRadar;
  let targetLanguage = settings.targetLanguage ?? 'ja';
  const overlay = new OverlayManager(adapter, settings, vocabMap);
  const browseRadar = new BrowseRadarController();
  let netflixSubs: NetflixSubtitleController | null = null;

  // Start Browse Radar immediately on Netflix & YouTube (including /browse and / home grids without a <video>)
  if (adapter.id === 'netflix' || adapter.id === 'youtube') {
    browseRadar.start(vocabMap, isEnabled && showBrowseRadar);
  }

  // Non-blocking Episode Profiling whenever a timed subtitle track is loaded on any video page
  let lastProfileSignature = '';
  let profileTimer: number | null = null;
  const scheduleEpisodeProfileUpsert = (track: SavedSubtitleTrack) => {
    if (!track.cues || track.cues.length === 0) return;
    if (profileTimer !== null) {
      window.clearTimeout(profileTimer);
      profileTimer = null;
    }

    const capturedUrl = window.location.href;
    const runProfile = () => {
      if (!chrome.runtime?.id) return;
      const { mediaKey, platform } = extractMediaKeyFromUrl(capturedUrl);
      if (!mediaKey || mediaKey === 'other:') return;

      const signature = `${mediaKey}::${track.id}::${track.cues.length}`;
      if (signature === lastProfileSignature) return;
      lastProfileSignature = signature;

      const title =
        adapter.getMediaTitle() || track.title || track.fileName || document.title || 'Episode';
      try {
        const profile = buildEpisodeProfile({
          mediaKey,
          title,
          platform,
          cues: track.cues,
          tokenizeCue:
            targetLanguage !== 'ja'
              ? (text) => tokenizeForLanguage(text, targetLanguage)
              : undefined,
        });
        if (profile.totalWords <= 0 || profile.cueCount <= 0) return;
        chrome.runtime
          .sendMessage({
            type: 'UPSERT_EPISODE_PROFILE',
            profile,
          } satisfies ExtensionMessage)
          .catch(() => {});
      } catch {
        // Non-critical telemetry/radar indexing — fail silently
      }
    };

    profileTimer = window.setTimeout(() => {
      profileTimer = null;
      const ric = (
        window as unknown as {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        }
      ).requestIdleCallback;
      if (typeof ric === 'function') {
        ric(runProfile, { timeout: 2000 });
      } else {
        runProfile();
      }
    }, 300);
  };

  overlay.setOnTrackLoaded(scheduleEpisodeProfileUpsert);

  const tryMount = () => {
    if (!isEnabled) return;
    const video = adapter.findVideo();
    if (video) {
      overlay.mount(video);
    } else {
      overlay.ensureMounted();
    }
    // Keep Prime Video's title/episode cache warm while player controls are visible in the DOM
    if (adapter.id === 'prime') {
      adapter.getMediaTitle();
    }
    if (netflixSubs) {
      netflixSubs.syncUrl(window.location.href);
    }
  };

  if (adapter.id === 'netflix') {
    netflixSubs = new NetflixSubtitleController({
      getMediaTitle: () => adapter.getMediaTitle(),
      isEnabled: () => isEnabled,
      hasFullTrackLoaded: () => overlay.hasFullTrackLoaded(),
      hasUserTrackOverride: () => overlay.hasUserTrackOverrideForCurrentUrl(),
      getActiveNetflixCues: () => overlay.getActiveNetflixTrackCues(),
      onMovieChanged: () => {
        overlay.syncUrlChange(window.location.href);
      },
      onTrackMismatch: () => {
        overlay.clearLoadedTrack();
        overlay.showToast('Detected mismatched Netflix subtitle track — switched to live captions');
      },
      onAutoLoadTrack: (track) => {
        if (!isEnabled) return;
        tryMount();
        overlay.applyLoadedTrack(track);
        overlay.showToast(`Loaded ${track.fileName} (${track.cues.length} lines)`);
      },
      onAvailableTracksChanged: (tracks) => {
        overlay.setAvailableNativeTracks(tracks);
      },
      onDomSubtitle: (text) => {
        if (!isEnabled) return;
        if (text) tryMount();
        overlay.setNativeDomSubtitle(text);
      },
    });

    overlay.setNativeTrackHandlers({
      onSelectNativeTrack: async (trackInfo) => {
        if (!netflixSubs) return;
        const loaded = await netflixSubs.loadTrack(trackInfo);
        if (loaded) {
          overlay.applyLoadedTrack(loaded);
          overlay.showToast(`Loaded ${loaded.fileName} (${loaded.cues.length} lines)`);
        } else {
          overlay.showToast(`Could not load ${trackInfo.displayName}`);
        }
      },
      onTrackStateChanged: () => {
        netflixSubs?.refreshState();
      },
    });

    netflixSubs.start();
    window.addEventListener('popstate', () => {
      overlay.syncUrlChange(window.location.href);
      netflixSubs?.syncUrl(window.location.href);
    });
  }

  tryMount();

  // Re-mount on SPA navigation, dynamic Prime Video player creation, and fullscreen transitions (throttled)
  let mountTimer: number | null = null;
  const observer = new MutationObserver(() => {
    if (!chrome.runtime?.id) {
      observer.disconnect();
      return;
    }
    if (!isEnabled) return;
    if (mountTimer !== null) return;
    mountTimer = window.setTimeout(() => {
      mountTimer = null;
      if (!chrome.runtime?.id) {
        observer.disconnect();
        return;
      }
      tryMount();
    }, 250);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  document.addEventListener('fullscreenchange', () => {
    if (!chrome.runtime?.id || !isEnabled) return;
    setTimeout(tryMount, 80);
  });

  if (adapter.id === 'youtube') {
    window.addEventListener('yt-navigate-finish', () => {
      if (!chrome.runtime?.id || !isEnabled) return;
      setTimeout(tryMount, 80);
    });
  }

  // Also capture Prime Video's episode header whenever the user hovers over the player (throttled)
  if (adapter.id === 'prime') {
    let lastMetaScan = 0;
    document.addEventListener(
      'mousemove',
      () => {
        if (!chrome.runtime?.id || !isEnabled) return;
        const now = Date.now();
        if (now - lastMetaScan > 600) {
          lastMetaScan = now;
          adapter.getMediaTitle();
        }
      },
      { passive: true }
    );
  }

  // Sync initial capture state from background worker
  if (chrome.runtime?.id) {
    try {
      chrome.runtime
        .sendMessage({ type: 'GET_CAPTURE_STATE' } satisfies ExtensionMessage)
        .then((res) => {
          if (res?.state) overlay.updateCaptureState(res.state);
        })
        .catch(() => {});
    } catch {
      // ignore
    }
  }

  // Listen to messages from background service worker & popup
  chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
    if (message.type === 'SUBTITLE_RECEIVED') {
      if (!isEnabled) return false;
      tryMount();
      overlay.setSubtitle(message.subtitle);
    } else if (message.type === 'CAPTURE_STATE_CHANGED') {
      overlay.updateCaptureState(message.state);
    } else if (message.type === 'GET_PAGE_MEDIA_INFO') {
      const rawTitle = adapter.getMediaTitle();
      const parsed = parseMediaTitle(rawTitle);
      sendResponse({
        rawTitle,
        showName: parsed.showName,
        episodeNumber: parsed.episodeNumber,
        url: window.location.href,
        activeTrackName: overlay.getActiveTrackName(),
      });
      return false;
    } else if (message.type === 'APPLY_SUBTITLE_TRACK') {
      if (!isEnabled) {
        sendResponse({ ok: false });
        return false;
      }
      tryMount();
      overlay.applyLoadedTrack(message.track);
      overlay.showToast(`Loaded subtitles: ${message.track.fileName} (${message.track.cues.length} lines)`);
      sendResponse({ ok: true });
      return false;
    } else if (message.type === 'SET_ENABLED') {
      isEnabled = message.enabled;
      if (!isEnabled) {
        stopVideoPrescan(false);
      }
      void getSettings().then((s) => {
        const synced = { ...s, enabled: message.enabled };
        showBrowseRadar = synced.overlay.showBrowseRadar;
        targetLanguage = synced.targetLanguage ?? 'ja';
        overlay.updateSettings(synced);
        browseRadar.setEnabled(isEnabled && showBrowseRadar);
        if (isEnabled) {
          tryMount();
        }
        netflixSubs?.refreshState();
      });
      sendResponse({ ok: true });
      return false;
    } else if (message.type === 'PRESCAN_START_VIDEO') {
      if (!isEnabled) {
        sendResponse({ ok: false, error: 'KotoStream is disabled.' });
        return false;
      }
      const video = adapter.findVideo();
      if (!video) {
        sendResponse({ ok: false, error: 'No video player found on this page.' });
        return false;
      }
      tryMount();
      const rawTitle = adapter.getMediaTitle();
      const parsed = parseMediaTitle(rawTitle);
      const displayTitle =
        parsed.showName && parsed.episodeNumber
          ? `${parsed.showName} Ep ${parsed.episodeNumber}`
          : parsed.showName || rawTitle || document.title || 'Episode';

      void startVideoPrescan(video, message.targetRate, (status) => {
        if (!chrome.runtime?.id) return;
        chrome.runtime
          .sendMessage({
            type: 'PRESCAN_VIDEO_STATUS',
            ...status,
          } satisfies ExtensionMessage)
          .catch(() => {});
      }).then((res) => {
        if (res.ok) {
          sendResponse({
            ok: true,
            durationSec: res.durationSec,
            actualRate: res.actualRate,
            title: displayTitle,
            url: window.location.href,
          });
        } else {
          sendResponse(res);
        }
      });
      return true;
    } else if (message.type === 'PRESCAN_STOP_VIDEO') {
      stopVideoPrescan(Boolean(message.rewindToStart));
      sendResponse({ ok: true });
      return false;
    } else if (message.type === 'VOCAB_UPDATED') {
      void getVocabMap().then((v) => {
        overlay.updateVocabMap(v);
        browseRadar.updateVocab(v);
      });
      sendResponse({ ok: true });
      return false;
    } else if (message.type === 'ARM_AUDIO_SHORTCUT') {
      if (!isEnabled) {
        sendResponse({ ok: false });
        return false;
      }
      tryMount();
      overlay.showToast('🎙 48 kHz audio buffer armed — play dialogue for clips & auto-sync!', 2500);
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  // Live-sync settings changes from popup/dashboard
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes.kotostream_settings) {
      void getSettings().then((s) => {
        isEnabled = s.enabled;
        showBrowseRadar = s.overlay.showBrowseRadar;
        targetLanguage = s.targetLanguage ?? 'ja';
        overlay.updateSettings(s);
        browseRadar.setEnabled(isEnabled && showBrowseRadar);
        if (isEnabled) {
          tryMount();
        }
        netflixSubs?.refreshState();
      });
    }
  });
}

void init();
