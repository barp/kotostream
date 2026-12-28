import {
  NETFLIX_BRIDGE_CHANNEL,
  extractMovieIdFromUrl,
  extractNetflixJapaneseTracks,
  extractNetflixManifestUrlEntries,
  isAllowedNetflixSubtitleUrl,
  isJapaneseSubtitleDocument,
  type NetflixManifestUrlEntry,
  type NetflixSubtitleTrackInfo,
} from '../core/netflix-subtitles';

interface BridgeWindow extends Window {
  __kotostreamNetflixBridgeInstalled?: boolean;
}

function initNetflixBridge() {
  const win = window as BridgeWindow;
  if (win.__kotostreamNetflixBridgeInstalled) return;
  win.__kotostreamNetflixBridgeInstalled = true;

  const tracksByMovieId = new Map<string, NetflixSubtitleTrackInfo[]>();
  const directTextByMovieId = new Map<string, { url: string; text: string; unverified: boolean }>();
  const urlMetaByUrl = new Map<string, NetflixManifestUrlEntry>();

  const rememberUrlEntries = (entries: NetflixManifestUrlEntry[]) => {
    for (const entry of entries) {
      if (!entry.movieId || !entry.url) continue;
      urlMetaByUrl.delete(entry.url);
      urlMetaByUrl.set(entry.url, entry);
      if (urlMetaByUrl.size > 600) {
        const oldest = urlMetaByUrl.keys().next().value;
        if (oldest !== undefined) urlMetaByUrl.delete(oldest);
      }
    }
  };

  const rememberTracks = (movieId: string, tracks: NetflixSubtitleTrackInfo[]) => {
    if (!movieId || !/^\d+$/.test(movieId) || tracks.length === 0) return;

    // Replace with the fresh manifest's tracks so expired/stale URLs from an earlier
    // manifest never outrank fresh tracks for the same movieId.
    const dedupedMap = new Map<string, NetflixSubtitleTrackInfo>();
    for (const t of tracks) {
      dedupedMap.set(`${t.trackId}:${t.urls[0]}`, { ...t, movieId });
    }
    const freshTracks = Array.from(dedupedMap.values());
    tracksByMovieId.delete(movieId);
    tracksByMovieId.set(movieId, freshTracks);
    if (tracksByMovieId.size > 30) {
      const oldest = tracksByMovieId.keys().next().value;
      if (oldest !== undefined) tracksByMovieId.delete(oldest);
    }

    window.postMessage(
      {
        channel: NETFLIX_BRIDGE_CHANNEL,
        type: 'TRACKS_DISCOVERED',
        movieId,
        tracks: freshTracks,
      },
      '*'
    );
  };

  const inspectDirectSubtitlePayload = (url: string, text: string) => {
    if (!text || text.length < 40 || text.length > 5_000_000) return;
    if (!isAllowedNetflixSubtitleUrl(url)) return;

    const head = text.slice(0, 1200);
    const isTtml = /<(?:[a-z0-9_-]+:)?tt(?:\s|>)/i.test(head) && /<p(?:\s|>)/i.test(text);
    const isVtt = /^\s*(?:\uFEFF)?WEBVTT/i.test(head);
    if (!isTtml && !isVtt) return;

    const meta = urlMetaByUrl.get(url);
    let movieId = '';
    let unverified = false;

    if (meta) {
      // Authoritative match from a parsed Netflix manifest: never let non-Japanese or
      // forced-narrative tracks hijack an episode, and always bind to the manifest's movieId
      // (NOT window.location.href, which may still point at the previous episode during prefetch).
      if (!meta.isJapanese || meta.isForcedNarrative) return;
      movieId = meta.movieId;
      unverified = false;
    } else {
      // Unknown URL (not seen in any intercepted manifest).
      if (!isJapaneseSubtitleDocument(text)) return;

      const currentUrlMovieId = extractMovieIdFromUrl(window.location.href);
      if (!currentUrlMovieId) return;

      // If we already captured the real manifest for the currently playing episode, an unknown
      // subtitle URL does NOT belong to this episode (e.g. prefetched next episode, preview,
      // trailer, or mid-roll ad) — never attribute it to the current episode!
      if (tracksByMovieId.has(currentUrlMovieId)) return;

      movieId = currentUrlMovieId;
      unverified = true;
    }

    if (!movieId) return;

    directTextByMovieId.delete(movieId);
    directTextByMovieId.set(movieId, { url, text, unverified });
    if (directTextByMovieId.size > 20) {
      const oldest = directTextByMovieId.keys().next().value;
      if (oldest !== undefined) directTextByMovieId.delete(oldest);
    }

    window.postMessage(
      {
        channel: NETFLIX_BRIDGE_CHANNEL,
        type: 'DIRECT_SUBTITLE_TEXT',
        movieId,
        url,
        text,
        unverified,
      },
      '*'
    );
  };

  // 1. Intercept JSON.parse in MAIN world to read decrypted Netflix MSL playback manifests
  const originalJsonParse = JSON.parse;
  JSON.parse = function patchedJsonParse(
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown
  ) {
    const parsed = originalJsonParse.call(this, text, reviver);
    try {
      if (typeof text === 'string' && text.includes('"timedtexttracks"')) {
        // Never pass window.location.href as a fallback movieId: real Netflix playback
        // manifests explicitly declare movieId/viewableId, and guessing from the URL would
        // misattribute ad/preview/auxiliary manifests to the currently playing episode.
        const urlEntries = extractNetflixManifestUrlEntries(parsed, '');
        if (urlEntries.length > 0) {
          rememberUrlEntries(urlEntries);
        }

        const jpTracks = extractNetflixJapaneseTracks(parsed, '');
        if (jpTracks.length > 0) {
          const grouped = new Map<string, NetflixSubtitleTrackInfo[]>();
          for (const track of jpTracks) {
            if (!track.movieId || !/^\d+$/.test(track.movieId)) continue;
            const list = grouped.get(track.movieId) ?? [];
            list.push(track);
            grouped.set(track.movieId, list);
          }
          for (const [mid, list] of grouped.entries()) {
            rememberTracks(mid, list);
          }
        }
      }
    } catch {
      // Never interfere with Netflix's JSON parsing
    }
    return parsed;
  };

  // 2. Passively observe direct subtitle downloads via XMLHttpRequest
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function patchedOpen(
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    try {
      (this as XMLHttpRequest & { __ksUrl?: string }).__ksUrl =
        typeof url === 'string' ? url : url.toString();
    } catch {
      // ignore
    }
    return (origXhrOpen as (...args: unknown[]) => void).call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function patchedSend(body?: Document | XMLHttpRequestBodyInit | null) {
    try {
      const url = (this as XMLHttpRequest & { __ksUrl?: string }).__ksUrl;
      if (url && isAllowedNetflixSubtitleUrl(url)) {
        this.addEventListener(
          'load',
          () => {
            try {
              if (this.status >= 200 && this.status < 300) {
                if (this.responseType === '' || this.responseType === 'text') {
                  inspectDirectSubtitlePayload(url, this.responseText);
                } else if (this.responseType === 'arraybuffer' && this.response instanceof ArrayBuffer) {
                  if (this.response.byteLength > 40 && this.response.byteLength < 5_000_000) {
                    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(this.response);
                    inspectDirectSubtitlePayload(url, decoded);
                  }
                }
              }
            } catch {
              // ignore
            }
          },
          { once: true }
        );
      }
    } catch {
      // ignore
    }
    return origXhrSend.call(this, body);
  };

  // 3. Passively observe direct subtitle downloads via fetch
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function patchedFetch(input: RequestInfo | URL, init?: RequestInit) {
      const promise = origFetch.call(this, input, init);
      try {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input?.url;
        if (url && isAllowedNetflixSubtitleUrl(url)) {
          promise
            .then((res) => {
              if (!res.ok) return;
              const ct = (res.headers.get('content-type') ?? '').toLowerCase();
              if (
                ct.includes('video') ||
                ct.includes('audio') ||
                ct.includes('image') ||
                ct.includes('octet-stream')
              ) {
                return;
              }
              return res
                .clone()
                .text()
                .then((text) => inspectDirectSubtitlePayload(url, text))
                .catch(() => {});
            })
            .catch(() => {});
        }
      } catch {
        // ignore
      }
      return promise;
    };
  }

  // 4. Respond to requests from KotoStream's isolated-world content script
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || typeof event.data !== 'object') return;
    const msg = event.data as {
      channel?: string;
      type?: string;
      movieId?: string;
      requestId?: string;
      url?: string;
    };
    if (msg.channel !== NETFLIX_BRIDGE_CHANNEL) return;

    if (msg.type === 'REQUEST_TRACKS') {
      const movieId = msg.movieId || extractMovieIdFromUrl(window.location.href) || '';
      if (!movieId || !/^\d+$/.test(movieId)) return;
      const tracks = tracksByMovieId.get(movieId) ?? [];
      if (tracks.length > 0) {
        window.postMessage(
          {
            channel: NETFLIX_BRIDGE_CHANNEL,
            type: 'TRACKS_DISCOVERED',
            movieId,
            tracks,
          },
          '*'
        );
      }
      const direct = directTextByMovieId.get(movieId);
      if (direct && (!direct.unverified || tracks.length === 0)) {
        window.postMessage(
          {
            channel: NETFLIX_BRIDGE_CHANNEL,
            type: 'DIRECT_SUBTITLE_TEXT',
            movieId,
            url: direct.url,
            text: direct.text,
            unverified: direct.unverified,
          },
          '*'
        );
      }
    } else if (msg.type === 'FETCH_TRACK_URL' && msg.requestId && msg.url) {
      if (!isAllowedNetflixSubtitleUrl(msg.url)) {
        window.postMessage(
          {
            channel: NETFLIX_BRIDGE_CHANNEL,
            type: 'FETCH_TRACK_RESULT',
            requestId: msg.requestId,
            error: 'Blocked non-Netflix subtitle URL',
          },
          '*'
        );
        return;
      }
      origFetch
        .call(window, msg.url)
        .then(async (res) => {
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const text = await res.text();
          window.postMessage(
            {
              channel: NETFLIX_BRIDGE_CHANNEL,
              type: 'FETCH_TRACK_RESULT',
              requestId: msg.requestId,
              text,
            },
            '*'
          );
        })
        .catch((err: unknown) => {
          window.postMessage(
            {
              channel: NETFLIX_BRIDGE_CHANNEL,
              type: 'FETCH_TRACK_RESULT',
              requestId: msg.requestId,
              error: err instanceof Error ? err.message : 'Fetch failed',
            },
            '*'
          );
        });
    }
  });
}

initNetflixBridge();
