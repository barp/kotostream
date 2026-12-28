import { describe, expect, it } from 'vitest';
import {
  doesDomSubtitleMatchTrack,
  extractMovieIdFromUrl,
  extractNetflixJapaneseTracks,
  extractNetflixManifestUrlEntries,
  isAllowedNetflixSubtitleUrl,
  isJapaneseLanguage,
  isJapaneseSubtitleDocument,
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

  it('drops ad manifests and manifests without an explicit numeric movieId to prevent episode cross-contamination', () => {
    const idlessManifest = {
      result: {
        timedtexttracks: [
          {
            language: 'ja',
            languageDescription: 'Japanese',
            trackType: 'PRIMARY',
            ttDownloadables: {
              'dfxp-ls-sdh': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/idless-ja.xml' },
              },
            },
          },
        ],
      },
    };
    expect(extractNetflixJapaneseTracks(idlessManifest)).toEqual([]);

    const adManifest = {
      result: {
        adverts: {
          adBreaks: [
            {
              ads: [
                {
                  movieId: 777777,
                  isAd: true,
                  timedtexttracks: [
                    {
                      language: 'ja',
                      languageDescription: 'Japanese',
                      ttDownloadables: {
                        'dfxp-ls-sdh': {
                          downloadUrls: { '1': 'https://c1.nflxvideo.net/ad-ja.xml' },
                        },
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    };
    expect(extractNetflixJapaneseTracks(adManifest)).toEqual([]);
  });

  it('isolates multi-episode viewables maps and skips binary/image profiles while keeping fallbackUrls', () => {
    const multiEpisode = {
      result: {
        viewables: {
          '81000001': {
            timedtexttracks: [
              {
                new_track_id: 'T:ep1:ja',
                language: 'ja',
                languageDescription: 'Japanese',
                trackType: 'PRIMARY',
                ttDownloadables: {
                  'nflx-cmisc': {
                    downloadUrls: { '1': 'https://c1.nflxvideo.net/ep1-binary.cmisc' },
                  },
                  'imsc1.1': {
                    isImageBased: true,
                    downloadUrls: { '1': 'https://c1.nflxvideo.net/ep1-img.xml' },
                  },
                  'dfxp-ls-sdh': {
                    downloadUrls: { '1': 'https://c1.nflxvideo.net/ep1-ja.xml' },
                  },
                  'webvtt-lssdh-ios8': {
                    downloadUrls: { '1': 'https://c1.nflxvideo.net/ep1-ja.vtt' },
                  },
                },
              },
            ],
          },
          '81000002': {
            timedtexttracks: [
              {
                new_track_id: 'T:ep2:ja',
                language: 'ja',
                languageDescription: 'Japanese',
                trackType: 'PRIMARY',
                ttDownloadables: {
                  'dfxp-ls-sdh': {
                    downloadUrls: { '1': 'https://c1.nflxvideo.net/ep2-ja.xml' },
                  },
                },
              },
            ],
          },
        },
      },
    };

    const tracks = extractNetflixJapaneseTracks(multiEpisode);
    expect(tracks).toHaveLength(2);
    const ep1 = tracks.find((t) => t.movieId === '81000001');
    const ep2 = tracks.find((t) => t.movieId === '81000002');
    expect(ep1?.urls).toEqual(['https://c1.nflxvideo.net/ep1-ja.xml']);
    expect(ep1?.fallbackUrls).toEqual(['https://c1.nflxvideo.net/ep1-ja.vtt']);
    expect(ep2?.urls).toEqual(['https://c1.nflxvideo.net/ep2-ja.xml']);
  });

  it('indexes all manifest URLs with exact movieId, language, and forced-narrative metadata', () => {
    const manifest = {
      result: {
        movieId: 82000002,
        timedtexttracks: [
          {
            new_track_id: 'T:en',
            language: 'en',
            languageDescription: 'English',
            trackType: 'PRIMARY',
            ttDownloadables: {
              'dfxp-ls-sdh': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/ep2-en.xml' },
              },
            },
          },
          {
            new_track_id: 'T:ja:forced',
            language: 'ja',
            languageDescription: 'Japanese (Forced)',
            trackType: 'FORCED_NARRATIVE',
            isForcedNarrative: true,
            ttDownloadables: {
              'dfxp-ls-sdh': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/ep2-ja-forced.xml' },
              },
            },
          },
          {
            new_track_id: 'T:ja:full',
            language: 'ja',
            languageDescription: 'Japanese',
            trackType: 'PRIMARY',
            ttDownloadables: {
              'dfxp-ls-sdh': {
                downloadUrls: { '1': 'https://c1.nflxvideo.net/ep2-ja-full.xml' },
              },
            },
          },
        ],
      },
    };

    const entries = extractNetflixManifestUrlEntries(manifest);
    expect(entries).toHaveLength(3);
    expect(entries.find((e) => e.url.endsWith('ep2-en.xml'))).toMatchObject({
      movieId: '82000002',
      isJapanese: false,
      isForcedNarrative: false,
    });
    expect(entries.find((e) => e.url.endsWith('ep2-ja-forced.xml'))).toMatchObject({
      movieId: '82000002',
      isJapanese: true,
      isForcedNarrative: true,
    });
    expect(entries.find((e) => e.url.endsWith('ep2-ja-full.xml'))).toMatchObject({
      movieId: '82000002',
      isJapanese: true,
      isForcedNarrative: false,
    });
  });

  it('distinguishes Japanese TTML/VTT documents from Chinese/English documents', () => {
    expect(
      isJapaneseSubtitleDocument('<tt xml:lang="zh-Hant"><body><div><p>今天天氣很好</p></div></body></tt>')
    ).toBe(false);
    expect(
      isJapaneseSubtitleDocument('WEBVTT\n\n00:01.000 --> 00:03.000\n今天天氣很好')
    ).toBe(false);
    expect(
      isJapaneseSubtitleDocument('<tt xml:lang="ja"><body><div><p>今日はいい天気</p></div></body></tt>')
    ).toBe(true);
    expect(
      isJapaneseSubtitleDocument('WEBVTT\n\n00:01.000 --> 00:03.000\n今日はいい天気ですね')
    ).toBe(true);
  });

  it('detects when live Netflix DOM Japanese dialogue matches or mismatches the loaded track', () => {
    const episodeCues = [
      { text: 'もうすぐ駅に着くから待っててね' },
      { text: '大丈夫、急がなくていいよ' },
      { text: '昨日の約束を覚えてる？' },
    ];

    // Exact or CC-annotated dialogue from the same episode matches
    expect(doesDomSubtitleMatchTrack('（電話の音）もうすぐ駅に着くから待っててね', episodeCues)).toBe(true);
    expect(doesDomSubtitleMatchTrack('昨日の約束を覚えてる？', episodeCues)).toBe(true);

    // Very short lines (< 5 Japanese chars after stripping CC) are treated as inconclusive (null)
    expect(doesDomSubtitleMatchTrack('（ため息）はい', episodeCues)).toBeNull();

    // Unrelated dialogue from a different episode returns false
    expect(doesDomSubtitleMatchTrack('宇宙船のエンジンが故障してしまった', episodeCues)).toBe(false);
  });
});
