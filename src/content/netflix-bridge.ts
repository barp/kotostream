import {
  NETFLIX_BRIDGE_CHANNEL,
  extractMovieIdFromUrl,
  extractNetflixJapaneseTracks,
  isAllowedNetflixSubtitleUrl,
  isJapaneseSubtitleText,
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
  const directTextByMovieId = new Map<string, { url: string; text: string }>();
  const knownJapaneseUrls = new Set<string>();

  const rememberTracks = (movieId: string, tracks: NetflixSubtitleTrackInfo[]) => {
    if (tracks.length === 0) return;
    const key = movieId || extractMovieIdFromUrl(window.location.href) || '__current__';
    const existing = tracksByMovieId.get(key) ?? [];
    const mergedMap = new Map<string, NetflixSubtitleTrackInfo>();
    for (const t of [...existing, ...tracks]) {
      mergedMap.set(`${t.trackId}:${t.urls[0]}`, { ...t, movieId: t.movieId || key });
      for (const u of t.urls) knownJapaneseUrls.add(u);
    }
    const merged = Array.from(mergedMap.values());
    tracksByMovieId.set(key, merged);
    if (tracksByMovieId.size > 30) {
      const oldest = tracksByMovieId.keys().next().value;
      if (oldest !== undefined) tracksByMovieId.delete(oldest);
    }

    window.postMessage(
      {
        channel: NETFLIX_BRIDGE_CHANNEL,
        type: 'TRACKS_DISCOVERED',
        movieId: key,
        tracks: merged,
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

    const isKnownJpUrl = knownJapaneseUrls.has(url);
    const hasJaLangAttr = /xml:lang\s*=\s*["']ja(?:[-_][^"']*)?["']/i.test(head);
    const looksJapanese = isKnownJpUrl || hasJaLangAttr || isJapaneseSubtitleText(text.slice(0, 6000));
    if (!looksJapanese) return;

    const movieId = extractMovieIdFromUrl(window.location.href) || '__current__';
    directTextByMovieId.set(movieId, { url, text });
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
        const fallbackMovieId = extractMovieIdFromUrl(window.location.href) ?? '';
        const jpTracks = extractNetflixJapaneseTracks(parsed, fallbackMovieId);
        if (jpTracks.length > 0) {
          const grouped = new Map<string, NetflixSubtitleTrackInfo[]>();
          for (const track of jpTracks) {
            const mid = track.movieId || fallbackMovieId || '__current__';
            const list = grouped.get(mid) ?? [];
            list.push(track);
            grouped.set(mid, list);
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
      const movieId = msg.movieId || extractMovieIdFromUrl(window.location.href) || '__current__';
      const tracks = tracksByMovieId.get(movieId) ?? tracksByMovieId.get('__current__') ?? [];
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
      if (direct) {
        window.postMessage(
          {
            channel: NETFLIX_BRIDGE_CHANNEL,
            type: 'DIRECT_SUBTITLE_TEXT',
            movieId,
            url: direct.url,
            text: direct.text,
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
