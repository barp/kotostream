import { describe, expect, it } from 'vitest';
import {
  findActiveSubtitlesAtTime,
  findCueIndexNearTime,
  findSubtitleAtTime,
  formatSubtitlesToSrt,
  parseSubtitleFile,
  parseTtmlSubtitle,
} from '../src/core/subtitle-parser';
import { normalizeVideoUrlKey } from '../src/core/storage';

describe('subtitle-parser & library helpers', () => {
  it('parses SRT files and finds cues by timestamp with sync offset', () => {
    const srt = `1
00:00:01,500 --> 00:00:04,000
今日はいい天気ですね。

2
00:00:05,000 --> 00:00:08,200
<i>一緒に映画を見よう！</i>
`;
    const cues = parseSubtitleFile(srt);
    expect(cues).toHaveLength(2);
    expect(cues[0].text).toBe('今日はいい天気ですね。');
    expect(cues[1].text).toBe('一緒に映画を見よう！');

    expect(findSubtitleAtTime(cues, 2.5)?.text).toBe('今日はいい天気ですね。');
    expect(findSubtitleAtTime(cues, 4.5)).toBeNull();
    // With +2.0s offset (subtitles delayed by 2s), video time 4.5s matches 2.5s cue!
    expect(findSubtitleAtTime(cues, 4.5, 2.0)?.text).toBe('今日はいい天気ですね。');
  });

  it('finds the transcript index nearest the video playhead for the subtitle browser', () => {
    const srt = [
      '1',
      '00:00:01,000 --> 00:00:02,000',
      '一行目',
      '',
      '2',
      '00:00:05,000 --> 00:00:06,000',
      '二行目',
      '',
      '3',
      '00:00:10,000 --> 00:00:11,000',
      '三行目',
    ].join('\n');
    const cues = parseSubtitleFile(srt);

    expect(findCueIndexNearTime(cues, 0.5)).toBe(0); // before the first line starts
    expect(findCueIndexNearTime(cues, 1.2)).toBe(0); // inside line 1
    expect(findCueIndexNearTime(cues, 5.5)).toBe(1); // inside line 2
    expect(findCueIndexNearTime(cues, 10.9)).toBe(2); // inside line 3
    expect(findCueIndexNearTime(cues, 999)).toBe(2); // after the last line
    expect(findCueIndexNearTime([], 5)).toBe(0); // empty transcript is safe
  });

  it('parses WebVTT files and strips ruby rt/rp furigana tags', () => {
    const vtt = `WEBVTT

00:01.000 --> 00:03.500
<ruby>日本語<rp>(</rp><rt>にほんご</rt><rp>)</rp></ruby>の字幕テスト
`;
    const cues = parseSubtitleFile(vtt);
    expect(cues).toHaveLength(1);
    expect(cues[0].videoTimeSec).toBe(1);
    expect(cues[0].endTimeSec).toBe(3.5);
    expect(cues[0].text).toBe('日本語の字幕テスト');
  });

  it('parses Netflix TTML/DFXP XML subtitles with tick timestamps and strips TTML2 ruby text', () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<tt xmlns="http://www.w3.org/ns/ttml"
    xmlns:ttp="http://www.w3.org/ns/ttml#parameter"
    xmlns:tts="http://www.w3.org/ns/ttml#styling"
    ttp:tickRate="10000000"
    xml:lang="ja">
  <head>
    <styling>
      <style xml:id="style.default"/>
      <style xml:id="style.ruby" tts:ruby="container"/>
      <style xml:id="style.rubyBase" tts:ruby="base"/>
      <style xml:id="style.rubyText" tts:ruby="text"/>
      <style xml:id="style.rubyTextChild" style="style.rubyText"/>
    </styling>
  </head>
  <body>
    <div>
      <p begin="15000000t" end="42000000t" xml:id="subtitle0">
        <span style="style.ruby"><span style="style.rubyBase">漢字</span><span style="style.rubyText">かんじ</span></span>を読む<br/>次の<span style="style.rubyTextChild">よみ</span>行 &amp; テスト
      </p>
      <p begin="00:00:05.000" dur="2.5s" xml:id="subtitle1">
        <span tts:ruby="base">明日</span><span tts:ruby="text">あした</span>また会おう
      </p>
    </div>
  </body>
</tt>`;

    const cues = parseSubtitleFile(ttml);
    expect(cues).toHaveLength(2);
    expect(cues[0].videoTimeSec).toBeCloseTo(1.5, 3);
    expect(cues[0].endTimeSec).toBeCloseTo(4.2, 3);
    expect(cues[0].text).toBe('漢字を読む\n次の行 & テスト');
    expect(cues[0].source).toBe('file');

    expect(cues[1].videoTimeSec).toBeCloseTo(5.0, 3);
    expect(cues[1].endTimeSec).toBeCloseTo(7.5, 3);
    expect(cues[1].text).toBe('明日また会おう');

    // Direct parseTtmlSubtitle call produces identical results
    expect(parseTtmlSubtitle(ttml)).toHaveLength(2);
  });

  it('accumulates parent div begin offsets in multi-part TTML files', () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="ja">
  <body>
    <div>
      <p begin="00:00:10.000" end="00:00:12.000">前半のセリフ</p>
    </div>
    <div begin="00:12:00.000">
      <p begin="00:00:05.000" end="00:00:08.500">後半のセリフ</p>
    </div>
  </body>
</tt>`;
    const cues = parseTtmlSubtitle(ttml);
    expect(cues).toHaveLength(2);
    expect(cues[0].videoTimeSec).toBeCloseTo(10, 3);
    expect(cues[0].endTimeSec).toBeCloseTo(12, 3);
    expect(cues[1].videoTimeSec).toBeCloseTo(725, 3);
    expect(cues[1].endTimeSec).toBeCloseTo(728.5, 3);
    expect(cues[1].text).toBe('後半のセリフ');
  });

  it('parses ASS files and returns both overlapping speaker cues at the same timestamp', () => {
    const ass = `[Script Info]
Title: Test

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:02.00,0:00:05.00,Default,,0,0,0,,{\\i1}待ってよ！{\\i0}
Dialogue: 0,0:00:03.00,0:00:06.00,Default,,0,0,0,,もう時間がないんだ！
`;
    const cues = parseSubtitleFile(ass);
    expect(cues).toHaveLength(2);
    expect(cues[0].text).toBe('待ってよ！');
    expect(cues[1].text).toBe('もう時間がないんだ！');

    const overlapping = findActiveSubtitlesAtTime(cues, 3.5);
    expect(overlapping).toHaveLength(2);
    expect(overlapping[0].text).toBe('待ってよ！');
    expect(overlapping[1].text).toBe('もう時間がないんだ！');
  });

  it('formats cues back into valid SRT', () => {
    const cues = parseSubtitleFile(`1
00:00:01,500 --> 00:00:04,000
約束を守る。
`);
    const srt = formatSubtitlesToSrt(cues);
    expect(srt).toContain('00:00:01,500 --> 00:00:04,000');
    expect(srt).toContain('約束を守る。');
  });

  it('normalizes Prime Video and YouTube URLs cleanly', () => {
    expect(
      normalizeVideoUrlKey('https://www.primevideo.com/detail/0ABC123/ref=atv_dp_season?foo=bar')
    ).toBe('primevideo.com/detail/0ABC123');
    expect(normalizeVideoUrlKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s')).toBe(
      'youtube.com/watch?v=dQw4w9WgXcQ'
    );
  });
});
