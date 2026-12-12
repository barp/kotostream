import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lookupLocal, lookupWord, parseJishoItem } from '../src/core/dictionary';
import { resetYomitanMemoryStoreForTests } from '../src/core/yomitan-dict';

describe('dictionary exact variant matching', () => {
  it('matches どっち directly in local dictionary', () => {
    const entry = lookupLocal('どっち');
    expect(entry?.word).toBe('どっち');
    expect(entry?.reading).toBe('どっち');
  });

  it('picks the matching variant (どっち) instead of the first form (何方 / どちら) from Jisho items', () => {
    const mockJishoItem = {
      slug: '何方',
      is_common: true,
      jlpt: ['jlpt-n5'],
      japanese: [
        { word: '何方', reading: 'どちら' },
        { reading: 'どっち' },
      ],
      senses: [
        {
          english_definitions: ['which way', 'which direction', 'which one'],
          parts_of_speech: ['Pronoun'],
        },
      ],
    };

    const parsed = parseJishoItem(mockJishoItem, 'どっち', ['どっち']);
    expect(parsed.word).toBe('どっち');
    expect(parsed.reading).toBe('どっち');
  });
});

describe('lookupWord fallback hierarchy', () => {
  beforeEach(() => {
    resetYomitanMemoryStoreForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetYomitanMemoryStoreForTests();
  });

  it('returns core dictionary hit without calling fetch when no Yomitan dict is installed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const entry = await lookupWord('約束');
    expect(entry?.source).toBe('local');
    expect(entry?.word).toBe('約束');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back to Jisho when neither Yomitan nor core dictionary matches', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            {
              slug: '森羅万象',
              is_common: false,
              japanese: [{ word: '森羅万象', reading: 'しんらばんしょう' }],
              senses: [
                {
                  english_definitions: ['all things in nature'],
                  parts_of_speech: ['Noun'],
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const entry = await lookupWord('森羅万象');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(entry?.source).toBe('jisho');
    expect(entry?.word).toBe('森羅万象');
    expect(entry?.reading).toBe('しんらばんしょう');
  });
});
