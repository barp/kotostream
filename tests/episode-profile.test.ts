import { describe, expect, it } from 'vitest';
import type { EpisodeProfile, Token, VocabEntry } from '../src/types';
import {
  buildEpisodeProfile,
  extractMediaKeyFromUrl,
  normalizeProfileTitle,
  scoreProfileAgainstVocab,
} from '../src/core/episode-profile';

function makeVocab(
  word: string,
  status: VocabEntry['status'],
  reading = ''
): VocabEntry {
  return {
    word,
    reading,
    meaning: '',
    status,
    encounters: 1,
    firstSeenAt: 1000,
    updatedAt: 1000,
  };
}

describe('normalizeProfileTitle', () => {
  it('strips anime season/episode markers, tags, and platform suffixes', () => {
    expect(normalizeProfileTitle('Frieren S01E02 [1080p] (Sub)')).toBe('frieren');
    expect(normalizeProfileTitle('Demon Slayer Season 2 Ep. 4 - Netflix')).toBe('demon slayer');
    expect(normalizeProfileTitle('Jujutsu Kaisen #05 (Dub) - YouTube')).toBe('jujutsu kaisen');
    expect(normalizeProfileTitle('Watch Attack on Titan — Episode 12 | Prime Video')).toBe(
      'attack on titan'
    );
  });

  it('handles Japanese episode markers, fullwidth NFKC forms, and katakana long vowels', () => {
    expect(normalizeProfileTitle('葬送のフリーレン 第3話')).toBe('葬送のフリーレン');
    expect(normalizeProfileTitle('呪術廻戦　第１２話　［１０８０ｐ］')).toBe('呪術廻戦');
    expect(normalizeProfileTitle('【公式】葬送のフリーレン 第12話 (日本語字幕) - YouTube')).toBe(
      '葬送のフリーレン'
    );
    expect(normalizeProfileTitle('Ｆｒｉｅｒｅｎ：Ｂｅｙｏｎｄ　Ｓ０１Ｅ０５')).toBe(
      'frieren beyond'
    );
    expect(normalizeProfileTitle('【推しの子】 第1話 [1080p] (Sub)')).toBe('推しの子');
  });

  it('normalizes Netflix browse titles and watch titles to identical keys', () => {
    const browseTitle = normalizeProfileTitle("Frieren: Beyond Journey's End");
    const watchTitle = normalizeProfileTitle(
      "Frieren: Beyond Journey's End S01E04 [1080p] (Sub) - Netflix"
    );
    expect(browseTitle).toBe('frieren beyond journeys end');
    expect(watchTitle).toBe(browseTitle);
  });
});

describe('extractMediaKeyFromUrl', () => {
  it('extracts Netflix watch and title IDs', () => {
    expect(
      extractMediaKeyFromUrl('https://www.netflix.com/watch/81726714?trackId=255824129')
    ).toEqual({
      mediaKey: 'netflix:81726714',
      platform: 'netflix',
    });
    expect(extractMediaKeyFromUrl('https://www.netflix.com/title/80100172')).toEqual({
      mediaKey: 'netflix:80100172',
      platform: 'netflix',
    });
  });

  it('extracts YouTube watch, shorts, and youtu.be IDs', () => {
    expect(
      extractMediaKeyFromUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s')
    ).toEqual({
      mediaKey: 'youtube:dQw4w9WgXcQ',
      platform: 'youtube',
    });
    expect(
      extractMediaKeyFromUrl('https://www.youtube.com/shorts/abcDEF_12-3?feature=share')
    ).toEqual({
      mediaKey: 'youtube:abcDEF_12-3',
      platform: 'youtube',
    });
    expect(extractMediaKeyFromUrl('https://youtu.be/XyZ987_-abC?si=test')).toEqual({
      mediaKey: 'youtube:XyZ987_-abC',
      platform: 'youtube',
    });
  });

  it('extracts Prime Video detail and gti IDs', () => {
    expect(
      extractMediaKeyFromUrl('https://www.primevideo.com/detail/0Q8K5ABCDEF123/ref=atv_dp')
    ).toEqual({
      mediaKey: 'prime:0Q8K5ABCDEF123',
      platform: 'prime',
    });
    expect(
      extractMediaKeyFromUrl('https://www.amazon.co.jp/gp/video/detail/B0C9XYZ123/ref=sr')
    ).toEqual({
      mediaKey: 'prime:B0C9XYZ123',
      platform: 'prime',
    });
    expect(
      extractMediaKeyFromUrl(
        'https://www.primevideo.com/watch?gti=amzn1.dv.gti.abc-123_xyz&ref=sr'
      )
    ).toEqual({
      mediaKey: 'prime:amzn1.dv.gti.abc-123_xyz',
      platform: 'prime',
    });
  });

  it('falls back to other:<origin+pathname> for unknown domains', () => {
    expect(
      extractMediaKeyFromUrl('https://example.com/anime/episode/1?foo=bar#top')
    ).toEqual({
      mediaKey: 'other:https://example.com/anime/episode/1',
      platform: 'other',
    });
  });
});

describe('buildEpisodeProfile', () => {
  it('builds accurate lemma histograms, preserves MWEs, and stores zero raw subtitle prose', () => {
    const rawCue1 = '今日、約束を守るわけにはいかない。';
    const rawCue2 = '明日も約束を守るかもしれない。';
    const rawCue3 = '♪';

    const profile = buildEpisodeProfile({
      mediaKey: 'netflix:81726714',
      title: '葬送のフリーレン 第3話 - Netflix',
      platform: 'netflix',
      cues: [{ text: rawCue1 }, { text: rawCue2 }, { text: rawCue3 }],
    });

    expect(profile.mediaKey).toBe('netflix:81726714');
    expect(profile.titleNorm).toBe('葬送のフリーレン');
    expect(profile.platform).toBe('netflix');
    expect(profile.cueCount).toBe(2); // music-note cue has no words

    // MWE tokens are preserved intact as single lemmas
    expect(profile.lemmas['わけにはいかない']).toBe(1);
    expect(profile.lemmas['かもしれない']).toBe(1);

    // Repeated words across cues are counted accurately
    expect(profile.lemmas['約束']).toBe(2);
    expect(profile.lemmas['守る']).toBe(2);
    expect(profile.lemmas['今日']).toBe(1);
    expect(profile.lemmas['明日']).toBe(1);

    // Zero raw subtitle prose stored anywhere in the serialized profile
    const serialized = JSON.stringify(profile);
    expect(serialized).not.toContain(rawCue1);
    expect(serialized).not.toContain(rawCue2);
    expect('cues' in profile).toBe(false);
    expect('text' in profile).toBe(false);
  });

  it('caps lemmas at top 2500 by frequency and cueLemmaLists at 1200 cues', () => {
    const cues: Array<{ text: string }> = [];
    for (let i = 0; i < 1300; i++) {
      cues.push({ text: `cue_${i}` });
    }

    let counter = 0;
    const profile = buildEpisodeProfile({
      mediaKey: 'youtube:abcDEF12345',
      title: 'Stress Test',
      platform: 'youtube',
      cues,
      tokenizeCue: () => {
        const idx = counter++;
        const tokens: Token[] = [
          {
            surface: '共通',
            baseForm: '共通',
            isWord: true,
            hasKanji: true,
            status: 'unknown',
          },
          {
            surface: `語A${idx}`,
            baseForm: `語A${idx}`,
            isWord: true,
            hasKanji: true,
            status: 'unknown',
          },
          {
            surface: `語B${idx}`,
            baseForm: `語B${idx}`,
            isWord: true,
            hasKanji: true,
            status: 'unknown',
          },
        ];
        return tokens;
      },
    });

    expect(Object.keys(profile.lemmas).length).toBe(2500);
    expect(profile.lemmas['共通']).toBe(1300);
    expect(profile.cueLemmaLists.length).toBe(1200);
    expect(profile.cueCount).toBe(1200);
  });
});

describe('scoreProfileAgainstVocab', () => {
  it('computes exact knownPercent, 1T count (deduped repeated unknown), and excludes ignored lemmas', () => {
    const profile: EpisodeProfile = {
      mediaKey: 'netflix:12345',
      title: 'Test Episode',
      titleNorm: 'test episode',
      platform: 'netflix',
      totalWords: 12,
      cueCount: 5,
      lemmas: {
        今日: 3, // known (3)
        明日: 2, // known (2)
        約束: 1, // learning (1) -> counts in nonIgnored, NOT known, NOT unknown
        秘密: 2, // unknown (2)
        魔法: 1, // unknown (1)
        固有名詞: 3, // ignored (3) -> excluded from denominator and 1T
      },
      cueLemmaLists: [
        ['今日', '明日', '固有名詞'], // i+0 (0 unknown)
        ['今日', '秘密', '秘密', '固有名詞'], // 1T (repeated '秘密' still counts as 1T!)
        ['明日', '約束', '魔法'], // 1T ('約束' is learning, only '魔法' is unknown)
        ['秘密', '魔法'], // i+2 (2 unknown)
        ['今日', '約束'], // i+0 (0 unknown)
      ],
      updatedAt: 1000,
    };

    const vocabMap: Record<string, VocabEntry> = {
      今日: makeVocab('今日', 'known', 'きょう'),
      明日: makeVocab('明日', 'known', 'あした'),
      約束: makeVocab('約束', 'learning', 'やくそく'),
      固有名詞: makeVocab('固有名詞', 'ignored', 'こゆうめいし'),
    };

    const score = scoreProfileAgainstVocab(profile, vocabMap);

    // known = 3 + 2 = 5; nonIgnored = 3 + 2 + 1 + 2 + 1 = 9 -> Math.round(5/9 * 100) = 56
    expect(score.knownPercent).toBe(56);
    expect(score.oneTargetCount).toBe(2);
    expect(score.unknownUniqueCount).toBe(2); // 秘密, 魔法
    expect(score.totalWords).toBe(12);
    expect(score.cueCount).toBe(5);
    expect(score.mediaKey).toBe('netflix:12345');
  });

  it('supports safe kana/kanji matching while preventing kanji homophone collisions', () => {
    const profile: EpisodeProfile = {
      mediaKey: 'youtube:12345678901',
      title: 'Kana Homophone Test',
      titleNorm: 'kana homophone test',
      platform: 'youtube',
      totalWords: 3,
      cueCount: 2,
      lemmas: {
        できる: 1, // kana lemma should match kanji vocab 出来る (reading: できる)
        出来る: 1, // kanji lemma should match kana vocab できる if present
        橋: 1, // kanji 'bridge' (はし) MUST NOT match kanji 'chopsticks' 箸 (はし)
      },
      cueLemmaLists: [
        ['できる', '橋'], // only 橋 is unknown -> 1T
        ['出来る', '橋'], // only 橋 is unknown -> 1T
      ],
      updatedAt: 1000,
    };

    const vocabMap: Record<string, VocabEntry> = {
      出来る: makeVocab('出来る', 'known', 'できる'),
      箸: makeVocab('箸', 'known', 'はし'),
    };

    const score = scoreProfileAgainstVocab(profile, vocabMap);

    expect(score.knownPercent).toBe(67); // 2 of 3 known
    expect(score.unknownUniqueCount).toBe(1); // only 橋
    expect(score.oneTargetCount).toBe(2);

    // Reverse direction: kana-only vocab entry ('できる') matches kanji lemma ('出来る')
    // while kanji homophone ('箸') still never matches ('橋')
    const kanaVocab: Record<string, VocabEntry> = {
      できる: makeVocab('できる', 'known', 'できる'),
      箸: makeVocab('箸', 'known', 'はし'),
    };
    const reverseScore = scoreProfileAgainstVocab(profile, kanaVocab);
    expect(reverseScore.knownPercent).toBe(67);
    expect(reverseScore.unknownUniqueCount).toBe(1);
    expect(reverseScore.oneTargetCount).toBe(2);
  });

  it('scores a realistic 500-cue episode in under 5ms', () => {
    const vocabMap: Record<string, VocabEntry> = {};
    for (let i = 0; i < 1500; i++) {
      const word = `既知語${i}`;
      vocabMap[word] = makeVocab(word, i % 15 === 0 ? 'learning' : 'known', `きちご${i}`);
    }

    const lemmas: Record<string, number> = {};
    const cueLemmaLists: string[][] = [];
    let totalWords = 0;

    for (let c = 0; c < 500; c++) {
      const cueLemmas: string[] = [];
      for (let w = 0; w < 6; w++) {
        const lemma =
          w === 5 && c % 3 === 0 ? `未知語${c % 120}` : `既知語${(c * 7 + w * 13) % 1500}`;
        lemmas[lemma] = (lemmas[lemma] ?? 0) + 1;
        totalWords++;
        if (!cueLemmas.includes(lemma)) cueLemmas.push(lemma);
      }
      cueLemmaLists.push(cueLemmas);
    }

    const profile: EpisodeProfile = {
      mediaKey: 'netflix:99999999',
      title: '500 Cue Episode',
      titleNorm: '500 cue episode',
      platform: 'netflix',
      totalWords,
      cueCount: cueLemmaLists.length,
      lemmas,
      cueLemmaLists,
      updatedAt: Date.now(),
    };

    // Warm up JIT once, then measure
    scoreProfileAgainstVocab(profile, vocabMap);

    const start = performance.now();
    const score = scoreProfileAgainstVocab(profile, vocabMap);
    const elapsedMs = performance.now() - start;

    expect(score.cueCount).toBe(500);
    expect(score.oneTargetCount).toBe(167); // c = 0, 3, 6, ..., 498 -> 167 cues
    expect(score.knownPercent).toBeGreaterThan(80);
    expect(elapsedMs).toBeLessThan(5);
  });
});
