import type { AnkiSettings, FuriganaFormat, MinedCard } from '../types';
import { alignFuriganaSegments } from './furigana';
import { escapeHtml } from './html';

export interface AnkiInvokeResponse<T = unknown> {
  result: T;
  error: string | null;
}

export interface AnkiFieldPreviewItem {
  fieldName: string;
  html: string;
  hasImage?: boolean;
  hasAudio?: boolean;
}

/**
 * Low-level AnkiConnect HTTP RPC call.
 * Automatically proxies through the background service worker when invoked from
 * an HTTPS content script (like Amazon Prime Video) to avoid Mixed Content / PNA blocks.
 */
export async function invokeAnkiConnect<T = unknown>(
  action: string,
  params: Record<string, unknown> = {},
  url = 'http://127.0.0.1:8765'
): Promise<T> {
  const isWebContentScript =
    typeof window !== 'undefined' &&
    (window.location?.protocol === 'https:' || window.location?.protocol === 'http:') &&
    typeof chrome !== 'undefined' &&
    Boolean(chrome.runtime?.sendMessage);

  if (isWebContentScript) {
    const res = (await chrome.runtime.sendMessage({
      type: 'ANKI_REQUEST',
      action,
      params,
      url,
    })) as { result?: T; error?: string } | undefined;
    if (!res) {
      throw new Error('Background service worker did not respond');
    }
    if (res.error) {
      throw new Error(res.error);
    }
    return res.result as T;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, version: 6, params }),
  });

  if (!response.ok) {
    throw new Error(`AnkiConnect HTTP ${response.status}: ${response.statusText}`);
  }

  const data = (await response.json()) as AnkiInvokeResponse<T>;
  if (data.error) {
    throw new Error(`AnkiConnect error: ${data.error}`);
  }
  return data.result;
}

export async function testAnkiConnection(url: string): Promise<number> {
  return invokeAnkiConnect<number>('version', {}, url);
}

export async function getAnkiDecks(url: string): Promise<string[]> {
  return invokeAnkiConnect<string[]>('deckNames', {}, url);
}

export async function getAnkiModels(url: string): Promise<string[]> {
  return invokeAnkiConnect<string[]>('modelNames', {}, url);
}

export async function getAnkiModelFields(modelName: string, url: string): Promise<string[]> {
  return invokeAnkiConnect<string[]>('modelFieldNames', { modelName }, url);
}

/**
 * Formats a Japanese word with furigana according to Migaku-style settings.
 * Furigana is aligned per kanji run so it never covers the word's kana parts
 * (e.g. 食[た]べる, 引[ひ]き落[お]とす) — exactly like Migaku's bracket format.
 */
export function formatWordWithFurigana(word: string, reading: string, format: FuriganaFormat): string {
  const safeWord = escapeHtml(word);

  if (!reading || reading === word || format === 'none') {
    return safeWord;
  }

  const segments = alignFuriganaSegments(word, reading);
  if (format === 'migaku_brackets') {
    return segments
      .map((s) => (s.isKanji ? `${escapeHtml(s.surface)}[${escapeHtml(s.reading)}]` : escapeHtml(s.surface)))
      .join('');
  }
  return segments
    .map((s) =>
      s.isKanji ? `<ruby>${escapeHtml(s.surface)}<rt>${escapeHtml(s.reading)}</rt></ruby>` : escapeHtml(s.surface)
    )
    .join('');
}

/**
 * Highlights the target word (or its conjugated surface form) inside the sentence.
 */
export function formatSentenceHtml(
  sentence: string,
  targetWord: string,
  surfaceWord: string | undefined,
  highlight: boolean
): string {
  const safeSentence = escapeHtml(sentence);
  if (!highlight) return safeSentence;

  const needle = surfaceWord && sentence.includes(surfaceWord)
    ? surfaceWord
    : targetWord && sentence.includes(targetWord)
      ? targetWord
      : '';

  if (!needle) return safeSentence;

  const safeNeedle = escapeHtml(needle);
  const idx = safeSentence.indexOf(safeNeedle);
  if (idx === -1) return safeSentence;

  return (
    safeSentence.slice(0, idx) +
    `<b class="ks-target-word">${safeNeedle}</b>` +
    safeSentence.slice(idx + safeNeedle.length)
  );
}

/**
 * Builds the AnkiConnect `addNote` payload from a MinedCard and Migaku-style AnkiSettings.
 */
export function buildAnkiNotePayload(
  card: MinedCard,
  settings: AnkiSettings,
  mediaFilenames: { image?: string; audio?: string } = {}
): {
  deckName: string;
  modelName: string;
  fields: Record<string, string>;
  options: { allowDuplicate: boolean };
  tags: string[];
} {
  const fields: Record<string, string> = {};
  const map = settings.fieldMapping;

  const appendField = (fieldName: string | undefined, value: string) => {
    const trimmed = fieldName?.trim();
    if (!trimmed || !value) return;
    if (fields[trimmed]) {
      fields[trimmed] += `<br><br>${value}`;
    } else {
      fields[trimmed] = value;
    }
  };

  const wordHtml = formatWordWithFurigana(card.word, card.reading, settings.furiganaFormat);
  const sentenceHtml = formatSentenceHtml(
    card.sentence,
    card.word,
    card.surfaceWord,
    settings.highlightTargetInSentence
  );

  appendField(map.targetWord, wordHtml);
  appendField(map.reading, escapeHtml(card.reading));
  appendField(map.sentence, sentenceHtml);
  appendField(map.translation, card.translation ? escapeHtml(card.translation) : '');
  appendField(map.definitions, escapeHtml(card.meaning).replace(/\n/g, '<br>'));
  appendField(map.notes, card.notes ? escapeHtml(card.notes).replace(/\n/g, '<br>') : '');
  appendField(map.source, card.sourceTitle ? escapeHtml(card.sourceTitle) : '');

  if (mediaFilenames.image) {
    const imgTag = `<img src="${mediaFilenames.image}">`;
    if (map.image?.trim()) {
      appendField(map.image, imgTag);
    } else if (map.definitions?.trim()) {
      appendField(map.definitions, imgTag);
    }
  }

  if (mediaFilenames.audio) {
    const soundTag = `[sound:${mediaFilenames.audio}]`;
    if (map.sentenceAudio?.trim()) {
      appendField(map.sentenceAudio, soundTag);
    } else if (map.definitions?.trim()) {
      appendField(map.definitions, soundTag);
    }
  }

  const baseTags = settings.tags.length > 0 ? [...settings.tags] : ['kotostream'];
  const cardTypeTag = `kotostream::${card.cardType ?? settings.cardType}`;
  if (!baseTags.includes(cardTypeTag)) {
    baseTags.push(cardTypeTag);
  }

  return {
    deckName: settings.deckName,
    modelName: settings.modelName,
    fields,
    options: { allowDuplicate: settings.allowDuplicate },
    tags: baseTags,
  };
}

/**
 * Generates a live preview list of every mapped Anki field for the Card Creator modal.
 */
export function buildAnkiFieldPreview(
  card: Partial<MinedCard> & { word: string; reading: string; meaning: string; sentence: string },
  settings: AnkiSettings
): AnkiFieldPreviewItem[] {
  const hasImage = Boolean(settings.includeScreenshot && card.screenshotDataUrl);
  const hasAudio = Boolean(settings.includeAudio && card.audioBase64);

  const payload = buildAnkiNotePayload(
    {
      id: card.id ?? 'preview',
      word: card.word,
      surfaceWord: card.surfaceWord,
      reading: card.reading,
      meaning: card.meaning,
      sentence: card.sentence,
      translation: card.translation,
      notes: card.notes,
      cardType: card.cardType ?? settings.cardType,
      sourceTitle: card.sourceTitle ?? '',
      sourceUrl: card.sourceUrl ?? '',
      screenshotDataUrl: card.screenshotDataUrl,
      audioBase64: card.audioBase64,
      createdAt: Date.now(),
    },
    settings,
    {
      image: hasImage ? '__PREVIEW_IMAGE__' : undefined,
      audio: hasAudio ? '__PREVIEW_AUDIO__' : undefined,
    }
  );

  return Object.entries(payload.fields).map(([fieldName, rawHtml]) => {
    let html = rawHtml;
    const fieldHasImage = html.includes('__PREVIEW_IMAGE__');
    const fieldHasAudio = html.includes('__PREVIEW_AUDIO__');

    if (fieldHasImage && card.screenshotDataUrl) {
      html = html.replace(
        '<img src="__PREVIEW_IMAGE__">',
        `<img class="ks-preview-img" src="${escapeHtml(card.screenshotDataUrl)}" alt="Video screenshot">`
      );
    }
    if (fieldHasAudio) {
      html = html.replace(
        '[sound:__PREVIEW_AUDIO__]',
        `<span class="ks-preview-audio-badge"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg> Sentence Audio Clip</span>`
      );
    }

    return {
      fieldName,
      html,
      hasImage: fieldHasImage,
      hasAudio: fieldHasAudio,
    };
  });
}

/**
 * Uploads screenshot/audio media (if enabled) and adds a note to Anki via AnkiConnect.
 */
export async function exportCardToAnki(card: MinedCard, settings: AnkiSettings): Promise<number> {
  const mediaFilenames: { image?: string; audio?: string } = {};
  const safeId = card.id.replace(/[^a-zA-Z0-9_-]/g, '');

  if (settings.includeScreenshot && card.screenshotDataUrl) {
    const base64 = stripDataUrlPrefix(card.screenshotDataUrl);
    if (base64) {
      const ext = card.screenshotFormat ?? settings.screenshotFormat ?? 'webp';
      const filename = `kotostream_${safeId}.${ext}`;
      await invokeAnkiConnect('storeMediaFile', { filename, data: base64 }, settings.url);
      mediaFilenames.image = filename;
    }
  }

  if (settings.includeAudio && card.audioBase64) {
    const ext = card.audioMimeType?.includes('wav')
      ? 'wav'
      : card.audioMimeType?.includes('ogg')
        ? 'ogg'
        : 'webm';
    const filename = `kotostream_${safeId}.${ext}`;
    await invokeAnkiConnect('storeMediaFile', { filename, data: card.audioBase64 }, settings.url);
    mediaFilenames.audio = filename;
  }

  const note = buildAnkiNotePayload(card, settings, mediaFilenames);
  return invokeAnkiConnect<number>('addNote', { note }, settings.url);
}

/**
 * Exports mined cards as an Anki-importable TSV string (Tab-Separated Values).
 */
export function exportCardsToTsv(cards: MinedCard[]): string {
  const sanitize = (s: string) => s.replace(/\t/g, ' ').replace(/\r?\n/g, '<br>');
  const rows = cards.map((c) =>
    [c.word, c.reading, c.meaning, c.sentence, c.translation ?? '', c.sourceTitle].map(sanitize).join('\t')
  );
  return rows.join('\n');
}

function stripDataUrlPrefix(dataUrl: string): string {
  const idx = dataUrl.indexOf('base64,');
  return idx >= 0 ? dataUrl.slice(idx + 7) : dataUrl;
}
