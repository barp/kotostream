import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addAnkiNoteTags,
  buildAnkiFieldPreview,
  buildAnkiNotePayload,
  escapeAnkiQueryValue,
  exportCardsToTsv,
  exportCardToAnki,
  findAnkiCards,
  findAnkiNotes,
  formatSentenceHtml,
  formatWordWithFurigana,
  getAnkiCardsInfo,
  getAnkiNotesInfo,
  sendCardToAnki,
  updateAnkiNoteFields,
} from '../src/core/anki';
import { DEFAULT_SETTINGS, type MinedCard } from '../src/types';

const sampleCard: MinedCard = {
  id: 'card_123',
  word: '約束',
  surfaceWord: '約束',
  reading: 'やくそく',
  meaning: 'promise; agreement',
  sentence: '絶対にあの約束を守る。',
  translation: 'I will definitely keep that promise.',
  notes: 'Common anime phrase',
  cardType: 'sentence',
  sourceTitle: 'Prime Video Anime',
  sourceUrl: 'https://www.primevideo.com/detail/xyz',
  createdAt: 1000,
};

describe('Migaku-style anki helpers', () => {
  it('formats furigana in HTML ruby, Migaku brackets, and plain modes', () => {
    expect(formatWordWithFurigana('約束', 'やくそく', 'ruby_html')).toBe('<ruby>約束<rt>やくそく</rt></ruby>');
    expect(formatWordWithFurigana('約束', 'やくそく', 'migaku_brackets')).toBe('約束[やくそく]');
    expect(formatWordWithFurigana('約束', 'やくそく', 'none')).toBe('約束');
  });

  it('aligns furigana to only the kanji runs in mixed words (Migaku-style)', () => {
    // The reading covers 食 only — the okurigana べた stays plain, like Migaku's 食[た]べた
    expect(formatWordWithFurigana('食べた', 'たべた', 'ruby_html')).toBe('<ruby>食<rt>た</rt></ruby>べた');
    expect(formatWordWithFurigana('食べた', 'たべた', 'migaku_brackets')).toBe('食[た]べた');
    expect(formatWordWithFurigana('引き落とす', 'ひきおとす', 'migaku_brackets')).toBe('引[ひ]き落[お]とす');
  });

  it('highlights target word (or conjugated surface form) in sentence', () => {
    expect(formatSentenceHtml('昨日映画を見ていた。', '見る', '見ていた', true)).toBe(
      '昨日映画を<b class="ks-target-word">見ていた</b>。'
    );
    expect(formatSentenceHtml('昨日映画を見ていた。', '見る', '見ていた', false)).toBe('昨日映画を見ていた。');
  });

  it('builds a complete Migaku-style AnkiConnect note payload with translation, notes, and media', () => {
    const payload = buildAnkiNotePayload(
      sampleCard,
      {
        ...DEFAULT_SETTINGS.anki,
        deckName: 'Japanese::Prime',
        modelName: 'Migaku Japanese',
        furiganaFormat: 'migaku_brackets',
        highlightTargetInSentence: true,
      },
      { image: 'kotostream_card_123.webp', audio: 'kotostream_card_123.webm' }
    );

    expect(payload.deckName).toBe('Japanese::Prime');
    expect(payload.fields['Target Word']).toBe('約束[やくそく]');
    expect(payload.fields.Reading).toBe('やくそく');
    expect(payload.fields.Sentence).toBe('絶対にあの<b class="ks-target-word">約束</b>を守る。');
    expect(payload.fields.Translation).toBe('I will definitely keep that promise.');
    expect(payload.fields.Definitions).toBe('promise; agreement');
    expect(payload.fields.Notes).toBe('Common anime phrase');
    expect(payload.fields.Image).toBe('<img src="kotostream_card_123.webp">');
    expect(payload.fields['Sentence Audio']).toBe('[sound:kotostream_card_123.webm]');
    expect(payload.tags).toContain('kotostream::sentence');
  });

  it('builds live field previews including inline screenshot and audio badge', () => {
    const preview = buildAnkiFieldPreview(
      {
        ...sampleCard,
        screenshotDataUrl: 'data:image/webp;base64,AAAA',
        audioBase64: 'BBBB',
      },
      DEFAULT_SETTINGS.anki
    );

    const imageField = preview.find((f) => f.fieldName === 'Image');
    const audioField = preview.find((f) => f.fieldName === 'Sentence Audio');
    const transField = preview.find((f) => f.fieldName === 'Translation');

    expect(imageField?.hasImage).toBe(true);
    expect(imageField?.html).toContain('data:image/webp;base64,AAAA');
    expect(audioField?.hasAudio).toBe(true);
    expect(transField?.html).toBe('I will definitely keep that promise.');
  });

  it('exports cards to TSV including translation', () => {
    const tsv = exportCardsToTsv([sampleCard]);
    expect(tsv).toBe(
      '約束\tやくそく\tpromise; agreement\t絶対にあの約束を守る。\tI will definitely keep that promise.\tPrime Video Anime'
    );
  });
});

describe('exportCardToAnki cloud media support', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches cloud screenshotUrl and audioUrl and uploads them to AnkiConnect before adding the note', async () => {
    const ankiCalls: Array<{ action: string; params: Record<string, unknown> }> = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://convex.cloud/storage/img_1') {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/webp' },
        });
      }
      if (url === 'https://convex.cloud/storage/aud_1') {
        return new Response(new Uint8Array([4, 5, 6]), {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        });
      }
      if (url === DEFAULT_SETTINGS.anki.url) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          action: string;
          params: Record<string, unknown>;
        };
        ankiCalls.push({ action: body.action, params: body.params });
        if (body.action === 'storeMediaFile') {
          return new Response(JSON.stringify({ result: body.params.filename, error: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (body.action === 'addNote') {
          return new Response(JSON.stringify({ result: 987654321, error: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const noteId = await exportCardToAnki(
      {
        ...sampleCard,
        screenshotUrl: 'https://convex.cloud/storage/img_1',
        screenshotFormat: 'webp',
        audioUrl: 'https://convex.cloud/storage/aud_1',
        audioMimeType: 'audio/wav',
      },
      DEFAULT_SETTINGS.anki
    );

    expect(noteId).toBe(987654321);
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(ankiCalls[0]).toEqual({
      action: 'storeMediaFile',
      params: { filename: 'kotostream_card_123.webp', data: btoa('\x01\x02\x03') },
    });
    expect(ankiCalls[1]).toEqual({
      action: 'storeMediaFile',
      params: { filename: 'kotostream_card_123.wav', data: btoa('\x04\x05\x06') },
    });
    expect(ankiCalls[2].action).toBe('addNote');
    const note = ankiCalls[2].params.note as { fields: Record<string, string> };
    expect(note.fields.Image).toBe('<img src="kotostream_card_123.webp">');
    expect(note.fields['Sentence Audio']).toBe('[sound:kotostream_card_123.wav]');
  });

  it('exposes typed AnkiConnect RPC wrappers and backwards-compatible sendCardToAnki alias', async () => {
    expect(sendCardToAnki).toBe(exportCardToAnki);
    expect(escapeAnkiQueryValue('Deck "A"\\B')).toBe('Deck \\"A\\"\\\\B');

    const seen: Array<{ action: string; params: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        action: string;
        params: Record<string, unknown>;
      };
      seen.push({ action: body.action, params: body.params });
      if (body.action === 'findNotes') {
        return new Response(JSON.stringify({ result: [101], error: null }), { status: 200 });
      }
      if (body.action === 'notesInfo') {
        return new Response(
          JSON.stringify({ result: [{ noteId: 101, modelName: 'Basic', tags: [], fields: {} }], error: null }),
          { status: 200 }
        );
      }
      if (body.action === 'findCards') {
        return new Response(JSON.stringify({ result: [201], error: null }), { status: 200 });
      }
      if (body.action === 'cardsInfo') {
        return new Response(
          JSON.stringify({
            result: [{ cardId: 201, note: 101, deckName: 'Deck', modelName: 'Basic', type: 2, queue: 2, interval: 10, reps: 3, lapses: 0 }],
            error: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ result: null, error: null }), { status: 200 });
    });

    expect(await findAnkiNotes('deck:"Japanese"')).toEqual([101]);
    expect(await getAnkiNotesInfo([101])).toHaveLength(1);
    expect(await getAnkiNotesInfo([])).toEqual([]);
    expect(await findAnkiCards('deck:"Japanese"')).toEqual([201]);
    expect(await getAnkiCardsInfo([201])).toHaveLength(1);
    expect(await getAnkiCardsInfo([])).toEqual([]);
    await updateAnkiNoteFields(101, { Notes: 'updated' });
    await addAnkiNoteTags([101], 'kotostream');

    expect(seen.map((s) => s.action)).toEqual([
      'findNotes',
      'notesInfo',
      'findCards',
      'cardsInfo',
      'updateNoteFields',
      'addTags',
    ]);
  });
});
