import { describe, expect, it } from 'vitest';
import {
  extractMovieIdFromUrl,
  extractNetflixJapaneseTracks,
  isAllowedNetflixSubtitleUrl,
  isJapaneseLanguage,
  isJapaneseSubtitleText,
  pickBestNetflixJapaneseTrack,
} from '../src/core/netflix-subtitles';

describe('netflix-subtitles helpers', () => {
  it('extracts movieId from Netflix watch URLs', () => {
    expect(extractMovieIdFromUrl('https://www.netflix.com/watch/81234567?trackId=123')).toBe('81234567');
    expect(extractMovieIdFromUrl('https://netflix.com/watch/70204970')).toBe('70204970');
    expect(extractMovieIdFromUrl('https://www.netflix.com/browse')).toBeNull();
  });

  it('detects Japanese language codes and Japanese subtitle text', () => {
    expect(isJapaneseLanguage('ja')).toBe(true);
    expect(isJapaneseLanguage('ja-JP')).toBe(true);
    expect(isJapaneseLanguage('en', 'Japanese [CC]')).toBe(true);
    expect(isJapaneseLanguage('en', 'English')).toBe(false);

    expect(isJapaneseSubtitleText('今日はいい天気ですね。')).toBe(true);
    expect(isJapaneseSubtitleText('カタカナ')).toBe(true);
    expect(isJapaneseSubtitleText('Hello world!')).toBe(false);
  });

  it('validates allowed Netflix CDN subtitle URLs', () => {
    expect(isAllowedNetflixSubtitleUrl('https://ipv4-c001-nrt001-ix.1.oca.nflxvideo.net/?o=1&v=5')).toBe(true);
    expect(isAllowedNetflixSubtitleUrl('https://www.netflix.com/subtitle.xml')).toBe(true);
    expect(isAllowedNetflixSubtitleUrl('http://ipv4-c001.nflxvideo.net/?o=1')).toBe(false);
    expect(isAllowedNetflixSubtitleUrl('https://evil.example.com/nflxvideo.net/sub.xml')).toBe(false);
  });

  it('extracts and ranks Japanese tracks from a Netflix playback manifest', () => {
    const manifest = {
      result: {
        movieId: 81499847,
        timedtexttracks: [
          {
            isNoneTrack: true,
            language: 'ja',
            languageDescription: 'Off',
          },
          {
            language: 'en',
            languageDescription: 'English',
            trackType: 'PRIMARY',
            ttDownloadables: {
              'dfxp-ls-sdh': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/en.xml' },
              },
            },
          },
          {
            new_track_id: 'T:1:0;2;ja;0;1;',
            language: 'ja',
            languageDescription: 'Japanese (Forced)',
            trackType: 'FORCED_NARRATIVE',
            isForcedNarrative: true,
            ttDownloadables: {
              'dfxp-ls-sdh': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/ja-forced.xml' },
              },
            },
          },
          {
            new_track_id: 'T:1:0;2;ja;1;0;',
            language: 'ja',
            languageDescription: 'Japanese [CC]',
            trackType: 'ASSISTIVE',
            rawTrackType: 'closedcaptions',
            isForcedNarrative: false,
            ttDownloadables: {
              'webvtt-lssdh-ios8': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/ja-cc.vtt' },
              },
              'dfxp-ls-sdh': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/ja-cc.xml' },
              },
            },
          },
          {
            new_track_id: 'T:1:0;2;ja;0;0;',
            language: 'ja',
            languageDescription: 'Japanese',
            trackType: 'PRIMARY',
            rawTrackType: 'subtitles',
            isForcedNarrative: false,
            ttDownloadables: {
              'imsc1.1': {
                urls: [{ url: 'https://c1.nflxvideo.net/ja-primary.xml' }],
              },
            },
          },
        ],
      },
    };

    const tracks = extractNetflixJapaneseTracks(manifest);
    expect(tracks).toHaveLength(3);
    // Primary full Japanese track ranked first, then CC, then forced narrative last
    expect(tracks[0].displayName).toBe('Netflix · Japanese');
    expect(tracks[0].format).toBe('ttml');
    expect(tracks[0].urls).toEqual(['https://c1.nflxvideo.net/ja-primary.xml']);

    expect(tracks[1].displayName).toBe('Netflix · Japanese [CC]');
    expect(tracks[1].isClosedCaptions).toBe(true);
    // Prefers dfxp-ls-sdh XML over webvtt-lssdh-ios8
    expect(tracks[1].profile).toBe('dfxp-ls-sdh');
    expect(tracks[1].urls).toEqual(['https://c1.nflxvideo.net/ja-cc.xml']);

    expect(tracks[2].isForcedNarrative).toBe(true);

    const best = pickBestNetflixJapaneseTrack(tracks);
    expect(best?.trackId).toBe('T:1:0;2;ja;0;0;');
  });

  it('auto-picks Japanese [CC] when it is the only full Japanese track, and skips forced-only manifests', () => {
    const ccOnlyManifest = {
      result: {
        movieId: 99999,
        timedtexttracks: [
          {
            language: 'ja',
            languageDescription: 'Japanese [CC]',
            trackType: 'ASSISTIVE',
            isForcedNarrative: false,
            ttDownloadables: {
              'dfxp-ls-sdh': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/ja-cc.xml' },
              },
            },
          },
        ],
      },
    };
    const ccBest = pickBestNetflixJapaneseTrack(extractNetflixJapaneseTracks(ccOnlyManifest));
    expect(ccBest?.displayName).toBe('Netflix · Japanese [CC]');

    const forcedOnlyManifest = {
      result: {
        movieId: 88888,
        timedtexttracks: [
          {
            language: 'ja',
            languageDescription: 'Japanese (Forced)',
            trackType: 'FORCED_NARRATIVE',
            isForcedNarrative: true,
            ttDownloadables: {
              'dfxp-ls-sdh': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/ja-forced.xml' },
              },
            },
          },
        ],
      },
    };
    expect(pickBestNetflixJapaneseTrack(extractNetflixJapaneseTracks(forcedOnlyManifest))).toBeNull();
  });
});
