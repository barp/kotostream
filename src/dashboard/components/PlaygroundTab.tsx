import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppSettings,
  DictionaryEntry,
  ExtensionMessage,
  FuriganaMode,
  Token,
  VocabEntry,
  WordStatus,
} from '../../types';
import { addMinedCard, markCardSentToAnki, setWordStatus } from '../../core/storage';
import { buildAnkiFieldPreview, exportCardToAnki } from '../../core/anki';
import { tokenizeJapanese } from '../../core/tokenizer';
import { buildTokensFromMorphemes, type KuromojiMorpheme } from '../../core/mecab-tokenizer';
import { lookupLocalMatches } from '../../core/dictionary';
import {
  buildLookupContextFromTokens,
  formatEntryPosLabel,
  rankDictionaryMatches,
} from '../../core/match-ranker';
import { alignFuriganaSegments } from '../../core/furigana';

const SAMPLE_SENTENCES = [
  '昨日の夜、友達と一緒に面白い映画を見ていたんだ。',
  '絶対にあの約束を守ってみせるから、信じてほしい。',
  '今日は雨が降っているけど、明日はいい天気になりそうだね。',
  '日本語の字幕がなくても、このツールがあれば勉強できるよ。',
];

const ALL_STATUSES: WordStatus[] = ['unknown', 'learning', 'known', 'ignored'];

interface PlaygroundTabProps {
  settings: AppSettings;
  vocabMap: Record<string, VocabEntry>;
  onReload: () => Promise<void>;
  onNotice: (type: 'success' | 'error', text: string) => void;
}

export const PlaygroundTab: React.FC<PlaygroundTabProps> = ({
  settings,
  vocabMap,
  onReload,
  onNotice,
}) => {
  const [pgText, setPgText] = useState(SAMPLE_SENTENCES[0]);
  const [pgMorphemes, setPgMorphemes] = useState<{ text: string; morphemes: KuromojiMorpheme[] } | null>(null);
  const [pgSelectedIndex, setPgSelectedIndex] = useState<number | null>(null);
  const [pgMatches, setPgMatches] = useState<DictionaryEntry[]>([]);
  const [pgSelectedMatchIndex, setPgSelectedMatchIndex] = useState(0);
  const [pgTranslation, setPgTranslation] = useState('');
  const [pgTranslating, setPgTranslating] = useState(false);
  const [pgTransStatus, setPgTransStatus] = useState('');
  const [pgMining, setPgMining] = useState(false);
  const [pgNotes, setPgNotes] = useState('');
  const [pgLoading, setPgLoading] = useState(false);
  const [pgFuriganaOverride, setPgFuriganaOverride] = useState<FuriganaMode | null>(null);
  const lookupSeqRef = useRef(0);
  const translateSeqRef = useRef(0);

  const activeFuriganaMode: FuriganaMode = pgFuriganaOverride ?? settings.overlay.furiganaMode;

  useEffect(() => {
    const trimmed = pgText.trim();
    if (!trimmed) {
      setPgMorphemes(null);
      return;
    }
    let cancelled = false;
    void chrome.runtime
      ?.sendMessage({
        type: 'TOKENIZE_TEXT',
        text: pgText,
      } satisfies ExtensionMessage)
      .then((res: unknown) => {
        if (cancelled) return;
        const typed = res as { morphemes?: KuromojiMorpheme[] } | undefined;
        if (typed?.morphemes && typed.morphemes.length > 0) {
          setPgMorphemes({ text: pgText, morphemes: typed.morphemes });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pgText]);

  const pgTokens = useMemo(() => {
    if (pgMorphemes && pgMorphemes.text === pgText) {
      return buildTokensFromMorphemes(pgMorphemes.morphemes, vocabMap);
    }
    return tokenizeJapanese(pgText, vocabMap);
  }, [pgText, pgMorphemes, vocabMap]);
  const pgSelectedToken = pgSelectedIndex !== null ? pgTokens[pgSelectedIndex] ?? null : null;
  const pgEntry: DictionaryEntry | null = pgMatches[pgSelectedMatchIndex] ?? pgMatches[0] ?? null;

  const selectedWordKey = pgEntry?.word || pgSelectedToken?.baseForm || '';
  const selectedStatus: WordStatus =
    (selectedWordKey && vocabMap[selectedWordKey]?.status) || pgSelectedToken?.status || 'unknown';

  const translatePlaygroundSentence = async (
    sentence: string,
    targetWord?: string,
    seqOverride?: number,
    isManual = false
  ) => {
    if (!sentence.trim()) {
      if (isManual) setPgTransStatus('Enter a sentence first.');
      return;
    }
    if (isManual && settings.anki.translationProvider === 'off') {
      setPgTransStatus('Translation is set to Off in Settings.');
      return;
    }
    const seq = seqOverride ?? ++translateSeqRef.current;
    setPgTranslating(true);
    setPgTransStatus('');
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'TRANSLATE_SENTENCE',
        sentence,
        targetWord,
      } satisfies ExtensionMessage)) as { translation?: string };
      if (seq !== translateSeqRef.current) return;
      const text = res?.translation?.trim() ?? '';
      setPgTranslation(text);
      if (isManual && !text) {
        setPgTransStatus('No translation returned — check provider or API key in Settings.');
      }
    } catch {
      if (seq !== translateSeqRef.current) return;
      if (isManual) {
        setPgTransStatus('Translation request failed.');
      } else {
        setPgTranslation('');
      }
    } finally {
      if (seq === translateSeqRef.current) {
        setPgTranslating(false);
      }
    }
  };

  const handlePgTokenClick = async (token: Token, idx: number) => {
    if (!token.isWord) return;
    const seq = ++lookupSeqRef.current;
    const transSeq = ++translateSeqRef.current;
    const lookupContext = buildLookupContextFromTokens(pgTokens, idx, pgText);
    setPgSelectedIndex(idx);
    setPgSelectedMatchIndex(0);
    setPgTransStatus('');

    const localRaw = lookupLocalMatches(token.baseForm);
    if (token.surface !== token.baseForm) {
      localRaw.push(...lookupLocalMatches(token.surface));
    }
    const localRanked = rankDictionaryMatches(localRaw, {
      word: token.baseForm,
      surface: token.surface,
      context: lookupContext,
    });
    setPgMatches(localRanked);
    setPgLoading(true);

    const wordPromise = chrome.runtime
      .sendMessage({
        type: 'LOOKUP_WORD',
        word: token.baseForm,
        surface: token.surface,
        context: lookupContext,
      } satisfies ExtensionMessage)
      .catch(() => ({}));

    if (settings.anki.autoTranslate && settings.anki.translationProvider !== 'off') {
      void translatePlaygroundSentence(pgText, token.baseForm, transSeq);
    } else {
      setPgTranslating(false);
    }

    try {
      const res = await wordPromise;
      if (seq !== lookupSeqRef.current) return;
      const typed = res as { entry?: DictionaryEntry | null; matches?: DictionaryEntry[] };
      const fetchedMatches =
        typed?.matches && typed.matches.length > 0
          ? typed.matches
          : typed?.entry
            ? [typed.entry]
            : [];
      if (fetchedMatches.length > 0) {
        const ranked = rankDictionaryMatches(fetchedMatches, {
          word: token.baseForm,
          surface: token.surface,
          context: lookupContext,
        });
        setPgMatches(ranked);
        setPgSelectedMatchIndex(0);
      }
    } finally {
      if (seq === lookupSeqRef.current) {
        setPgLoading(false);
      }
    }
  };

  const handlePgMine = async () => {
    if (!pgSelectedToken || pgMining) return;
    setPgMining(true);
    try {
      const word = pgEntry?.word || pgSelectedToken.baseForm;
      const reading = pgEntry?.reading || pgSelectedToken.reading || '';
      const meaning =
        pgEntry?.senses
          .slice(0, 3)
          .map((s) => s.definitions.slice(0, 3).join('; '))
          .join('\n') || '(No definition)';

      const card = await addMinedCard({
        word,
        surfaceWord: pgSelectedToken.surface,
        reading,
        meaning,
        sentence: pgText,
        translation: pgTranslation.trim() || undefined,
        notes: pgNotes.trim() || undefined,
        cardType: settings.anki.cardType,
        sourceTitle: 'KotoStream Playground',
        sourceUrl: 'kotostream://playground',
      });

      if (settings.anki.enabled) {
        try {
          const noteId = await exportCardToAnki(card, settings.anki);
          await markCardSentToAnki(card.id, noteId);
          onNotice('success', `Mined “${word}” → Exported to Anki!`);
        } catch (err) {
          onNotice(
            'error',
            `Saved to history (Anki export failed: ${err instanceof Error ? err.message : 'unavailable'})`
          );
        }
      } else {
        onNotice('success', `Saved “${word}” to Mined Cards!`);
      }
      await onReload();
    } catch (err) {
      onNotice('error', err instanceof Error ? err.message : 'Failed to save mined card.');
    } finally {
      setPgMining(false);
    }
  };

  const pgPreviewFields = useMemo(() => {
    if (!pgSelectedToken) return [];
    return buildAnkiFieldPreview(
      {
        word: pgEntry?.word || pgSelectedToken.baseForm,
        surfaceWord: pgSelectedToken.surface,
        reading: pgEntry?.reading || pgSelectedToken.reading || '',
        meaning:
          pgEntry?.senses
            .slice(0, 3)
            .map((s) => s.definitions.slice(0, 3).join('; '))
            .join('\n') || '(No definition)',
        sentence: pgText,
        translation: pgTranslation,
        notes: pgNotes,
        sourceTitle: 'KotoStream Playground',
      },
      settings.anki
    );
  }, [pgSelectedToken, pgEntry, pgText, pgTranslation, pgNotes, settings.anki]);

  const cyclePgFurigana = () => {
    const order: FuriganaMode[] = ['unknown_and_learning', 'all', 'off'];
    const next = order[(order.indexOf(activeFuriganaMode) + 1) % order.length];
    setPgFuriganaOverride(next);
  };

  const furiganaLabel =
    activeFuriganaMode === 'all' ? 'All' : activeFuriganaMode === 'off' ? 'Off' : 'Smart';

  return (
    <div className="panel">
      <h2>Interactive Japanese Immersion Playground</h2>
      <p className="panel-desc">
        Click any word to test deconjugation, JMdict dictionary lookup, automatic sentence translation, and live Migaku-style Anki field previews.
      </p>

      <div className="row tight mb-md">
        {SAMPLE_SENTENCES.map((s, i) => (
          <button
            key={i}
            type="button"
            aria-pressed={pgText === s}
            className={`btn btn-sm ${pgText === s ? 'btn-primary' : ''}`}
            onClick={() => {
              lookupSeqRef.current++;
              translateSeqRef.current++;
              setPgText(s);
              setPgSelectedIndex(null);
              setPgMatches([]);
              setPgSelectedMatchIndex(0);
              setPgTranslation('');
              setPgTransStatus('');
              setPgNotes('');
              setPgLoading(false);
              setPgTranslating(false);
            }}
          >
            Sample {i + 1}
          </button>
        ))}
      </div>

      <div className="field">
        <input
          type="text"
          className="jp-input"
          aria-label="Japanese sentence to analyze"
          value={pgText}
          onChange={(e) => {
            lookupSeqRef.current++;
            translateSeqRef.current++;
            setPgText(e.target.value);
            setPgSelectedIndex(null);
            setPgMatches([]);
            setPgSelectedMatchIndex(0);
            setPgTranslation('');
            setPgTransStatus('');
            setPgNotes('');
            setPgLoading(false);
            setPgTranslating(false);
          }}
          placeholder="Type or paste any Japanese sentence…"
        />
      </div>

      <div className="playground-stage">
        <div className="playground-stage-bar">
          <button
            type="button"
            className="btn btn-sm"
            onClick={cyclePgFurigana}
            title="Cycle Furigana display mode in Playground"
          >
            Furigana: {furiganaLabel}
          </button>
          <div className="playground-legend">
            <span className="legend-item"><span className="legend-line unknown" aria-hidden="true" /> Unknown</span>
            <span className="legend-item"><span className="legend-line learning" aria-hidden="true" /> Learning</span>
            <span className="legend-item"><span className="legend-dot known" aria-hidden="true" /> Known (no underline)</span>
          </div>
        </div>
        <div className="playground-sentence">
          {pgTokens.length === 0 ? (
            <span className="muted-note">Type or paste any Japanese sentence above to tokenize…</span>
          ) : (
            pgTokens.map((t, idx) => {
              const showFuri =
                t.hasKanji &&
                Boolean(t.reading) &&
                (activeFuriganaMode === 'all' ||
                  (activeFuriganaMode === 'unknown_and_learning' &&
                    (t.status === 'unknown' || t.status === 'learning')));
              const hideUnderline =
                (t.status === 'unknown' && !settings.overlay.highlightUnknown) ||
                (t.status === 'learning' && !settings.overlay.highlightLearning);
              const isSelected = pgSelectedIndex === idx;
              return (
                <span
                  key={idx}
                  className={`pg-token status-${t.status} ${hideUnderline ? 'no-highlight' : ''} ${t.isWord ? 'pg-word' : ''} ${isSelected ? 'selected' : ''}`}
                  role={t.isWord ? 'button' : undefined}
                  tabIndex={t.isWord ? 0 : undefined}
                  aria-pressed={t.isWord ? isSelected : undefined}
                  onClick={() => void handlePgTokenClick(t, idx)}
                  onKeyDown={(e) => {
                    if (!t.isWord) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      void handlePgTokenClick(t, idx);
                    }
                  }}
                >
                  {showFuri && t.reading
                    ? alignFuriganaSegments(t.surface, t.reading).map((seg, i) =>
                        seg.isKanji ? (
                          <ruby key={i}>
                            {seg.surface}
                            <rt>{seg.reading}</rt>
                          </ruby>
                        ) : (
                          seg.surface
                        )
                      )
                    : t.surface}
                </span>
              );
            })
          )}
        </div>
      </div>

      {!pgSelectedToken ? (
        <div className="empty-state mt-md">
          <div className="empty-state-title">Select a word above to inspect &amp; mine</div>
          <p className="panel-desc no-margin">
            Click or press Enter on any word in the sentence to view its JMdict entry, toggle Known/Learning status, and preview live Anki fields.
          </p>
        </div>
      ) : (
        <div className="grid-2 align-start mt-md">
          <div className="panel nested">
            <div className="row between mb-md">
              <div className="pg-word-header">
                <div>
                  <strong className="pg-word-title">{selectedWordKey}</strong>
                  {(pgEntry?.reading || pgSelectedToken.reading) &&
                    (pgEntry?.reading || pgSelectedToken.reading) !== selectedWordKey && (
                      <>
                        {' '}
                        <span className="pg-word-reading">
                          {pgEntry?.reading || pgSelectedToken.reading}
                        </span>
                      </>
                    )}
                </div>
                {pgEntry && (pgEntry.jlpt?.length || pgEntry.isCommon) && (
                  <div className="pg-badges">
                    {(pgEntry.jlpt ?? []).map((j) => (
                      <span key={j} className="pg-badge">{j}</span>
                    ))}
                    {pgEntry.isCommon && <span className="pg-badge common">Common</span>}
                  </div>
                )}
              </div>
              <div className="status-btn-group" role="group" aria-label={`Status for ${selectedWordKey}`}>
                {ALL_STATUSES.map((st) => (
                  <button
                    key={st}
                    type="button"
                    aria-pressed={selectedStatus === st}
                    className={`status-choice ${selectedStatus === st ? `active-${st}` : ''}`}
                    onClick={async () => {
                      if (selectedStatus === st) return;
                      try {
                        const meta = {
                          reading: pgEntry?.reading || pgSelectedToken.reading,
                          meaning: pgEntry?.senses[0]?.definitions.join('; '),
                        };
                        await setWordStatus(selectedWordKey, st, meta);
                        if (pgSelectedToken.baseForm && pgSelectedToken.baseForm !== selectedWordKey) {
                          await setWordStatus(pgSelectedToken.baseForm, st, meta);
                        }
                        await onReload();
                      } catch {
                        onNotice('error', `Failed to update status for “${selectedWordKey}”.`);
                      }
                    }}
                  >
                    {st.charAt(0).toUpperCase() + st.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            <div aria-live="polite">
              {pgLoading && <p className="muted-note mb-md">Looking up in JMdict…</p>}
              {!pgLoading && pgEntry && (
                <div className="pg-senses mb-md">
                  {pgEntry.senses.map((s, idx) => (
                    <div key={idx} className="pg-sense-item">
                      {s.partsOfSpeech.length > 0 && (
                        <span className="pg-sense-pos">{s.partsOfSpeech.join(', ')}</span>
                      )}
                      <div className="pg-sense-def">
                        {idx + 1}. {s.definitions.join('; ')}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {!pgLoading && !pgEntry && (
                <p className="muted-note mb-md">No JMdict entry found for “{pgSelectedToken.surface}”.</p>
              )}
              {!pgLoading && pgMatches.length > 1 && (
                <div className="pg-matches mb-md" role="region" aria-label="Possible word matches ordered by context">
                  <div className="pg-matches-head">
                    <span>Possible matches ({Math.min(pgMatches.length, 6)})</span>
                    <span className="pg-matches-hint">Ordered by context</span>
                  </div>
                  <div className="pg-matches-list" role="listbox" aria-label="Select dictionary match">
                    {pgMatches.slice(0, 6).map((m, idx) => {
                      const isSelected = idx === pgSelectedMatchIndex;
                      const posLabel = formatEntryPosLabel(m);
                      const firstDef = m.senses[0]?.definitions.slice(0, 3).join('; ') ?? '';
                      return (
                        <button
                          key={`${m.word}-${m.reading}-${idx}`}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={`pg-match-item ${isSelected ? 'active' : ''}`}
                          onClick={() => setPgSelectedMatchIndex(idx)}
                        >
                          <span className="pg-match-top">
                            <span className="pg-match-word">{m.word}</span>
                            {m.reading && m.reading !== m.word && (
                              <span className="pg-match-reading">{m.reading}</span>
                            )}
                            {posLabel && <span className="pg-match-pos">{posLabel}</span>}
                            {idx === 0 && <span className="pg-match-best">Likely</span>}
                          </span>
                          {firstDef && <span className="pg-match-def">{firstDef}</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="field mb-md">
              <label htmlFor="ks-pg-translation">
                <span>Sentence Translation {pgTranslating ? '(Translating…)' : ''}</span>
                {pgTransStatus && (
                  <span className="field-hint" role="status" aria-live="polite">
                    {pgTransStatus}
                  </span>
                )}
              </label>
              <textarea
                id="ks-pg-translation"
                rows={2}
                value={pgTranslation}
                onChange={(e) => {
                  setPgTranslation(e.target.value);
                  if (pgTransStatus) setPgTransStatus('');
                }}
                placeholder="Auto-translated sentence appears here…"
              />
            </div>

            <div className="field mb-md">
              <label htmlFor="ks-pg-notes">Notes (optional)</label>
              <input
                id="ks-pg-notes"
                type="text"
                value={pgNotes}
                onChange={(e) => setPgNotes(e.target.value)}
                placeholder="Add grammar note…"
              />
            </div>

            <div className="row tight">
              <button
                type="button"
                className="btn"
                disabled={pgTranslating}
                onClick={() =>
                  void translatePlaygroundSentence(pgText, pgSelectedToken.baseForm, ++translateSeqRef.current, true)
                }
              >
                {pgTranslating ? 'Translating…' : 'Re-translate'}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={pgMining}
                onClick={() => void handlePgMine()}
              >
                {pgMining
                  ? 'Saving…'
                  : settings.anki.enabled
                    ? 'Create Card & Send to Anki'
                    : 'Create Card'}
              </button>
            </div>
          </div>

          <div className="panel nested">
            <div className="preview-heading">
              Live Anki Field Preview ({settings.anki.modelName})
            </div>
            {pgPreviewFields.length === 0 ? (
              <p className="muted-note">No Anki fields mapped yet. Configure Field Mapping in Settings &amp; Anki.</p>
            ) : (
              <div className="preview-stack">
                {pgPreviewFields.map((f) => (
                  <div key={f.fieldName} className="preview-card on-dark">
                    <div className="preview-field-label">{f.fieldName}</div>
                    <div className="preview-field-val" dangerouslySetInnerHTML={{ __html: f.html }} />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
