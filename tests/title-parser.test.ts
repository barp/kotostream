import { describe, expect, it } from 'vitest';
import { matchesEpisodeFilename, parseMediaTitle } from '../src/core/title-parser';

describe('parseMediaTitle', () => {
  it('extracts show name and episode number from Amazon Prime Video titles', () => {
    expect(parseMediaTitle('Jujutsu Kaisen — S1 E4 - Curse Womb Must Die')).toEqual({
      showName: 'Jujutsu Kaisen',
      episodeNumber: 4,
    });
    expect(parseMediaTitle('Watch Demon Slayer - Season 1 | Prime Video')).toEqual({
      showName: 'Demon Slayer',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('呪術廻戦 — シーズン1 エピソード12')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: 12,
    });
  });

  it('extracts Japanese episode numbers (第X話, X話) and Prime numbered subtitles (4. Title)', () => {
    expect(parseMediaTitle('葬送のフリーレン 第5話 - YouTube')).toEqual({
      showName: '葬送のフリーレン',
      episodeNumber: 5,
    });
    expect(parseMediaTitle('Frieren Ep. 3 - Netflix')).toEqual({
      showName: 'Frieren',
      episodeNumber: 3,
    });
    expect(parseMediaTitle('Jujutsu Kaisen — 4. Curse Womb Must Die')).toEqual({
      showName: 'Jujutsu Kaisen',
      episodeNumber: 4,
    });
    expect(parseMediaTitle('Chainsaw Man — E07 The Taste of a Kiss')).toEqual({
      showName: 'Chainsaw Man',
      episodeNumber: 7,
    });
  });

  it('strips episode names separated by ASCII hyphen or Japanese long dashes', () => {
    expect(parseMediaTitle('呪術廻戦 — 両面宿儺')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('呪術廻戦 ― 両面宿儺')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('呪術廻戦 － 両面宿儺')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('呪術廻戦 ー 両面宿儺')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('呪術廻戦 - 両面宿儺')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('呪術廻戦―両面宿儺')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('呪術廻戦－両面宿儺')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('Jujutsu Kaisen - Curse Womb Must Die')).toEqual({
      showName: 'Jujutsu Kaisen',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('進撃の巨人 - 二千年後の君へ -シガンシナ陥落①-')).toEqual({
      showName: '進撃の巨人',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('SPY×FAMILY — MISSION:1 オペレーション〈梟〉')).toEqual({
      showName: 'SPY×FAMILY',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('葬送のフリーレン ー 冒険の終わり')).toEqual({
      showName: '葬送のフリーレン',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('呪術廻戦 - 04 - 呪胎戴天')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: 4,
    });
    expect(parseMediaTitle('呪術廻戦 — 呪胎戴天 (第4話)')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: 4,
    });
  });

  it('handles Japanese Prime Video page titles and fullwidth episode numbers', () => {
    expect(parseMediaTitle('Amazon.co.jp: 葬送のフリーレンを観る | Prime Video')).toEqual({
      showName: '葬送のフリーレン',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('Prime Video: 呪術廻戦')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('呪術廻戦 ― シーズン１ エピソード４ 呪胎戴天')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: 4,
    });
    expect(parseMediaTitle('呪術廻戦 ― ４．呪胎戴天')).toEqual({
      showName: '呪術廻戦',
      episodeNumber: 4,
    });
    expect(parseMediaTitle('進撃の巨人 ― ＃０４ 解散式の夜')).toEqual({
      showName: '進撃の巨人',
      episodeNumber: 4,
    });
  });

  it('preserves hyphens, katakana prolonged sound marks, and paired dashes inside series names', () => {
    expect(parseMediaTitle('One-Punch Man — The Strongest Man')).toEqual({
      showName: 'One-Punch Man',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('K-ON!')).toEqual({
      showName: 'K-ON!',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('PSYCHO-PASS サイコパス — 第1話 犯罪係数')).toEqual({
      showName: 'PSYCHO-PASS サイコパス',
      episodeNumber: 1,
    });
    expect(parseMediaTitle('葬送のフリーレン')).toEqual({
      showName: '葬送のフリーレン',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('オーバーロード')).toEqual({
      showName: 'オーバーロード',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('Godzilla -1.0')).toEqual({
      showName: 'Godzilla -1.0',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('86―エイティシックス―')).toEqual({
      showName: '86―エイティシックス―',
      episodeNumber: undefined,
    });
    expect(parseMediaTitle('86―エイティシックス― — アンダーテイカー')).toEqual({
      showName: '86―エイティシックス―',
      episodeNumber: undefined,
    });
  });

  it('matches episode numbers in Jimaku subtitle filenames', () => {
    expect(matchesEpisodeFilename('Jujutsu Kaisen S01E04.ass', 4)).toBe(true);
    expect(matchesEpisodeFilename('[SubsPlease] Show - 04.srt', 4)).toBe(true);
    expect(matchesEpisodeFilename('呪術廻戦 第4話.srt', 4)).toBe(true);
    expect(matchesEpisodeFilename('Jujutsu Kaisen S01E14.ass', 4)).toBe(false);
  });
});
