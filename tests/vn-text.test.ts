import { describe, expect, it } from 'vitest';
import {
  computeReadingSpeed,
  containsJapanese,
  countJapaneseChars,
  extractMiningSentenceContext,
  extractSpeakerAndBody,
  normalizeVnText,
  parseTexthookerMessage,
  processVnIncomingText,
  splitIntoVnSentences,
} from '../src/core/vn-text';

describe('VN text ingestion & 魔法使いの夜 NVL handling', () => {
  it('cleans engine ruby/control tags including Mahoyo <r...> furigana tags cleanly', () => {
    expect(normalizeVnText('「待って[r]よ」\r\n<ruby>魔術<rt>まじゅつ</rt></ruby>師')).toBe(
      '「待ってよ」\n魔術師'
    );
    expect(normalizeVnText('もう少し<rしんぼう>辛抱</r>しなさい。')).toBe(
      'もう少し辛抱しなさい。'
    );
    expect(normalizeVnText('｜蒼崎青子《あおざきあおこ》は笑った。', true)).toBe(
      '蒼崎青子は笑った。'
    );
  });

  it('performs NVL prefix diffing when the game re-emits the accumulated page buffer', () => {
    const page1 = '坂道を登りきった先にある古びた洋館は静まり返っていた。';
    const first = processVnIncomingText(page1, null, {
      nvlPrefixDiff: true,
      dedupeConsecutive: true,
    });
    expect(first.text).toBe(page1);

    // Duplicate re-emission should be dropped
    const dup = processVnIncomingText(page1, first.normalizedRaw, {
      nvlPrefixDiff: true,
      dedupeConsecutive: true,
    });
    expect(dup.text).toBeNull();

    // NVL appends second sentence onto the same page
    const page2 = `${page1}\n古い時計の針だけが正確に時を刻んでいる。`;
    const second = processVnIncomingText(page2, first.normalizedRaw, {
      nvlPrefixDiff: true,
      dedupeConsecutive: true,
    });
    expect(second.text).toBe('古い時計の針だけが正確に時を刻んでいる。');
    expect(second.normalizedRaw).toBe(page2);
  });

  it('extracts speaker names from bracketed and quoted dialogue lines', () => {
    expect(extractSpeakerAndBody('【有珠】「余計な詮索は控えなさい。」')).toEqual({
      speaker: '有珠',
      body: '「余計な詮索は控えなさい。」',
    });
    expect(extractSpeakerAndBody('青子「ちょっと待ってよ。」')).toEqual({
      speaker: '青子',
      body: '「ちょっと待ってよ。」',
    });
    expect(extractSpeakerAndBody('夜の闇に溶け込むように静まり返っていた。')).toEqual({
      body: '夜の闇に溶け込むように静まり返っていた。',
    });
  });

  it('splits multi-sentence NVL paragraphs while preserving quoted speech and extracts mining context', () => {
    const paragraph =
      '坂道を登りきった先にある洋館は静かだった。古い時計の針だけが時を刻んでいる。「本当に行くの？今夜だよ。」';
    const sentences = splitIntoVnSentences(paragraph);
    expect(sentences).toEqual([
      '坂道を登りきった先にある洋館は静かだった。',
      '古い時計の針だけが時を刻んでいる。',
      '「本当に行くの？今夜だよ。」',
    ]);

    const ctx = extractMiningSentenceContext(
      paragraph,
      '時計',
      ['前の行。'],
      ['次の行。']
    );
    expect(ctx.sentence).toBe('古い時計の針だけが時を刻んでいる。');
    expect(ctx.contextBefore).toEqual([
      '前の行。',
      '坂道を登りきった先にある洋館は静かだった。',
    ]);
    expect(ctx.contextAfter).toEqual([
      '「本当に行くの？今夜だよ。」',
      '次の行。',
    ]);
  });

  it('parses Agent / Textractor JSON payloads and plain text', () => {
    expect(parseTexthookerMessage('{"sentence":"魔法使いの夜"}')).toBe('魔法使いの夜');
    expect(parseTexthookerMessage('{"text":"青子「待って」"}')).toBe('青子「待って」');
    expect(parseTexthookerMessage('そのままの文章')).toBe('そのままの文章');
  });

  it('counts Japanese characters and computes active reading speed ignoring AFK gaps', () => {
    expect(containsJapanese('Hello World')).toBe(false);
    expect(containsJapanese('魔法使いの夜')).toBe(true);
    expect(countJapaneseChars('「魔法使いの夜」、面白い！')).toBe(9);

    const t0 = 1_700_000_000_000;
    const stats = computeReadingSpeed([
      { text: 'あいうえおかきくけこ', receivedAtMs: t0 }, // 10 chars
      { text: 'さしすせそたちつてと', receivedAtMs: t0 + 10_000 }, // +10s active, 10 chars
      { text: 'なにぬねのはひふへほ', receivedAtMs: t0 + 300_000 }, // 290s AFK gap ignored, 10 chars
      { text: 'まみむめもやゆよらり', receivedAtMs: t0 + 310_000 }, // +10s active, 10 chars
    ]);
    expect(stats.totalChars).toBe(40);
    // 40 chars over 20s active = 7200 chars/hr
    expect(stats.charsPerHour).toBe(7200);
  });
});
