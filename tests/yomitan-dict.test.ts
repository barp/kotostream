import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lookupWord } from '../src/core/dictionary';
import {
  idbGetFlashbacksByWord,
  idbListAllEpisodeProfiles,
  idbListRecentFlashbacks,
  idbQueryEpisodeProfiles,
  idbSaveFlashback,
  idbUpsertEpisodeProfile,
  resetMemoryIdbForTests,
} from '../src/core/idb-store';
import {
  deleteYomitanDict,
  extractYomitanGlossText,
  hasInstalledYomitanDicts,
  importYomitanZip,
  listYomitanDicts,
  lookupYomitan,
  parseYomitanZip,
  resetYomitanMemoryStoreForTests,
} from '../src/core/yomitan-dict';
import type { EpisodeProfile, FlashbackMemory } from '../src/types';

function buildYomitanZip(
  index: Record<string, unknown>,
  termBanks: Record<string, unknown[]>
): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    'index.json': strToU8(JSON.stringify(index)),
  };
  for (const [name, rows] of Object.entries(termBanks)) {
    entries[name] = strToU8(JSON.stringify(rows));
  }
  return zipSync(entries);
}

beforeEach(() => {
  resetYomitanMemoryStoreForTests();
  resetMemoryIdbForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetYomitanMemoryStoreForTests();
  resetMemoryIdbForTests();
});

describe('extractYomitanGlossText', () => {
  it('flattens plain strings and text nodes', () => {
    expect(extractYomitanGlossText('  to eat; to consume  ')).toBe('to eat; to consume');
    expect(extractYomitanGlossText({ type: 'text', text: 'to drink' })).toBe('to drink');
    expect(extractYomitanGlossText({ type: 'image', path: 'img.png' })).toBe('');
  });

  it('flattens nested structured-content div/ul/li/br and skips furigana rt noise', () => {
    const structured = {
      type: 'structured-content',
      content: {
        tag: 'div',
        content: [
          {
            tag: 'ul',
            content: [
              { tag: 'li', content: 'to eat' },
              { tag: 'li', content: 'to live on' },
            ],
          },
          {
            tag: 'div',
            content: [
              {
                tag: 'ruby',
                content: [
                  { tag: 'rb', content: '食事' },
                  { tag: 'rp', content: '(' },
                  { tag: 'rt', content: 'しょくじ' },
                  { tag: 'rp', content: ')' },
                ],
              },
              'をすること。',
              { tag: 'br' },
              '口に入れること。',
            ],
          },
        ],
      },
    };

    expect(extractYomitanGlossText(structured)).toBe(
      'to eat; to live on 食事をすること。 口に入れること。'
    );
  });

  it('flattens arrays of mixed strings and structured nodes', () => {
    const mixed = [
      'universe',
      { type: 'text', text: 'all creation' },
      {
        type: 'structured-content',
        content: {
          tag: 'ul',
          content: [
            { tag: 'li', content: 'everything in nature' },
            { tag: 'li', content: 'all things in the cosmos' },
          ],
        },
      },
    ];
    expect(extractYomitanGlossText(mixed)).toBe(
      'universe; all creation; everything in nature; all things in the cosmos'
    );
  });
});

describe('Yomitan .zip local dictionary engine', () => {
  const sampleZip = buildYomitanZip(
    {
      title: 'JMdict (English)',
      revision: '2026.01.01',
      format: 3,
      sequenced: true,
    },
    {
      'term_bank_1.json': [
        [
          '森羅万象',
          'しんらばんしょう',
          'n',
          '',
          100,
          [
            {
              type: 'structured-content',
              content: {
                tag: 'ul',
                content: [
                  { tag: 'li', content: 'all things in nature' },
                  { tag: 'li', content: 'the whole creation' },
                ],
              },
            },
          ],
          1001,
          'P',
        ],
        [
          '森羅万象',
          'しんらばんしょう',
          'n',
          '',
          20,
          ['all things in nature; the whole creation', 'every phenomenon in the universe'],
          1002,
          '',
        ],
        [
          '見定める',
          'みさだめる',
          'v1 vt',
          'v1',
          90,
          [{ type: 'text', text: 'to ascertain; to make sure of; to size up' }],
          1003,
          'ichi1',
        ],
        [
          '約束',
          'やくそく',
          'n vs',
          '',
          150,
          ['promise; agreement; pact; appointment (JMdict local)'],
          1004,
          'P',
        ],
      ],
    }
  );

  it('parses, imports, lists, looks up by kanji & kana reading, and deletes cleanly', async () => {
    const parsed = parseYomitanZip(sampleZip);
    expect(parsed.meta.title).toBe('JMdict (English)');
    expect(parsed.meta.revision).toBe('2026.01.01');
    expect(parsed.meta.entryCount).toBe(4);
    expect(parsed.terms).toHaveLength(4);

    expect(await hasInstalledYomitanDicts()).toBe(false);

    const progressMarks: number[] = [];
    const meta = await importYomitanZip(sampleZip, (pct) => progressMarks.push(pct));
    expect(meta.title).toBe('JMdict (English)');
    expect(meta.entryCount).toBe(4);
    expect(progressMarks[progressMarks.length - 1]).toBe(100);

    expect(await hasInstalledYomitanDicts()).toBe(true);
    const dicts = await listYomitanDicts();
    expect(dicts).toHaveLength(1);
    expect(dicts[0].id).toBe(meta.id);

    // Exact kanji match, score-sorted and gloss-deduplicated
    const kanjiHit = await lookupYomitan('森羅万象');
    expect(kanjiHit).not.toBeNull();
    expect(kanjiHit?.word).toBe('森羅万象');
    expect(kanjiHit?.reading).toBe('しんらばんしょう');
    expect(kanjiHit?.source).toBe('yomitan');
    expect(kanjiHit?.dictionaryName).toBe('JMdict (English)');
    expect(kanjiHit?.isCommon).toBe(true);
    expect(kanjiHit?.senses).toHaveLength(2);
    expect(kanjiHit?.senses[0].definitions).toEqual(['all things in nature; the whole creation']);
    // Duplicate gloss from lower-score row is deduplicated, leaving only the new gloss
    expect(kanjiHit?.senses[1].definitions).toEqual(['every phenomenon in the universe']);

    // Kana-only reading lookup
    const kanaHit = await lookupYomitan('しんらばんしょう');
    expect(kanaHit?.word).toBe('森羅万象');
    expect(kanaHit?.reading).toBe('しんらばんしょう');
    expect(kanaHit?.source).toBe('yomitan');

    // Deletion cleans up dictionary metadata and terms
    await deleteYomitanDict(meta.id);
    expect(await hasInstalledYomitanDicts()).toBe(false);
    expect(await listYomitanDicts()).toEqual([]);
    expect(await lookupYomitan('森羅万象')).toBeNull();
    expect(await lookupYomitan('しんらばんしょう')).toBeNull();
  });

  it('wires lookupWord to prefer local Yomitan over Jisho and core dict without calling fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await importYomitanZip(sampleZip);

    // Rare word not in CORE_DICTIONARY -> resolved 0ms offline from Yomitan, zero fetch calls
    const rareHit = await lookupWord('森羅万象');
    expect(rareHit?.source).toBe('yomitan');
    expect(rareHit?.dictionaryName).toBe('JMdict (English)');
    expect(rareHit?.word).toBe('森羅万象');

    // Conjugated verb -> deconjugated to 見定める and resolved from Yomitan, zero fetch calls
    const conjugatedHit = await lookupWord('見定めた');
    expect(conjugatedHit?.source).toBe('yomitan');
    expect(conjugatedHit?.word).toBe('見定める');
    expect(conjugatedHit?.reading).toBe('みさだめる');

    // Word present in both CORE_DICTIONARY and Yomitan -> prefers installed Yomitan
    const coreOverlapHit = await lookupWord('約束');
    expect(coreOverlapHit?.source).toBe('yomitan');
    expect(coreOverlapHit?.senses[0].definitions[0]).toContain('JMdict local');

    // Word only in CORE_DICTIONARY -> falls back to local core dictionary, still zero fetch calls
    const localOnlyHit = await lookupWord('食べる');
    expect(localOnlyHit?.source).toBe('local');
    expect(localOnlyHit?.word).toBe('食べる');

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('IDB v2 stores: FlashbackMemory & EpisodeProfile', () => {
  const makeFlashback = (overrides: Partial<FlashbackMemory>): FlashbackMemory => ({
    id: 'fb_1',
    word: '約束',
    reading: 'やくそく',
    sentence: '絶対にあの約束を守る。',
    translation: 'I will definitely keep that promise.',
    sourceTitle: 'Episode 1',
    sourceUrl: 'https://www.netflix.com/watch/101',
    createdAt: 1000,
    ...overrides,
  });

  it('saves and retrieves flashbacks newest-first while excluding current sourceUrl', async () => {
    await idbSaveFlashback(
      makeFlashback({
        id: 'fb_old',
        sourceUrl: 'https://www.netflix.com/watch/101',
        createdAt: 1000,
      })
    );
    await idbSaveFlashback(
      makeFlashback({
        id: 'fb_current',
        sourceUrl: 'https://www.netflix.com/watch/202',
        createdAt: 3000,
      })
    );
    await idbSaveFlashback(
      makeFlashback({
        id: 'fb_mid',
        sourceUrl: 'https://www.netflix.com/watch/150',
        createdAt: 2000,
      })
    );
    await idbSaveFlashback(
      makeFlashback({
        id: 'fb_other_word',
        word: '秘密',
        reading: 'ひみつ',
        sourceUrl: 'https://www.netflix.com/watch/303',
        createdAt: 4000,
      })
    );

    const results = await idbGetFlashbacksByWord(
      '約束',
      'https://www.netflix.com/watch/202',
      10
    );
    expect(results.map((r) => r.id)).toEqual(['fb_mid', 'fb_old']);

    const limited = await idbGetFlashbacksByWord('約束', undefined, 2);
    expect(limited.map((r) => r.id)).toEqual(['fb_current', 'fb_mid']);

    const recent = await idbListRecentFlashbacks(2000, 10);
    expect(recent.map((r) => r.id)).toEqual(['fb_other_word', 'fb_current', 'fb_mid']);
  });

  it('upserts and queries episode profiles by mediaKey and titleNorm', async () => {
    const ep1: EpisodeProfile = {
      mediaKey: 'netflix:8001',
      title: '進撃の巨人 S1E1',
      titleNorm: '進撃の巨人',
      platform: 'netflix',
      totalWords: 1200,
      cueCount: 310,
      lemmas: { 約束: 4, 世界: 9 },
      cueLemmaLists: [['約束', '守る'], ['世界']],
      updatedAt: 1000,
    };
    const ep2: EpisodeProfile = {
      mediaKey: 'youtube:abc123',
      title: '日本語ポッドキャスト #12',
      titleNorm: '日本語ポッドキャスト',
      platform: 'youtube',
      totalWords: 800,
      cueCount: 200,
      lemmas: { 今日: 5 },
      cueLemmaLists: [['今日']],
      updatedAt: 2000,
    };

    await idbUpsertEpisodeProfile(ep1);
    await idbUpsertEpisodeProfile(ep2);

    const byKey = await idbQueryEpisodeProfiles(['netflix:8001']);
    expect(byKey).toHaveLength(1);
    expect(byKey[0].mediaKey).toBe('netflix:8001');

    const byNorm = await idbQueryEpisodeProfiles(undefined, ['日本語ポッドキャスト']);
    expect(byNorm).toHaveLength(1);
    expect(byNorm[0].mediaKey).toBe('youtube:abc123');

    // Combined query deduplicates and sorts by updatedAt descending
    const combined = await idbQueryEpisodeProfiles(['netflix:8001'], ['進撃の巨人', '日本語ポッドキャスト']);
    expect(combined.map((p) => p.mediaKey)).toEqual(['youtube:abc123', 'netflix:8001']);

    // Upsert updates existing mediaKey in place
    await idbUpsertEpisodeProfile({ ...ep1, totalWords: 1250, updatedAt: 5000 });
    const all = await idbListAllEpisodeProfiles();
    expect(all.map((p) => p.mediaKey)).toEqual(['netflix:8001', 'youtube:abc123']);
    expect(all[0].totalWords).toBe(1250);
  });
});
