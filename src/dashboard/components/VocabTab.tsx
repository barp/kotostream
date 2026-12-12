import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AppSettings, MinedCard, VocabEntry, WordStatus } from '../../types';
import {
  bulkImportVocabEntries,
  deleteMinedCard,
  getVocabMap,
  markAllCardsSentToAnki,
  markCardSentToAnki,
  setWordStatus,
} from '../../core/storage';
import { exportCardsToTsv, exportCardToAnki, testAnkiConnection } from '../../core/anki';
import {
  type ImportableStatus,
  type MigakuImportEntry,
  mergeMigakuEntries,
  parseMigakuExport,
  parseMigakuFile,
} from '../../core/migaku-import';
import { CheckIcon, CopyIcon, DownloadIcon, PlayIcon, StopIcon, UploadIcon } from '../../components/Icons';

const CARDS_PER_PAGE = 25;
const VOCAB_PER_PAGE = 50;
const ALL_STATUSES: WordStatus[] = ['unknown', 'learning', 'known', 'ignored'];

function formatShortDate(ts: number): string {
  try {
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

interface VocabTabProps {
  settings: AppSettings;
  cards: MinedCard[];
  vocabMap: Record<string, VocabEntry>;
  onReload: () => Promise<void>;
  onNotice: (type: 'success' | 'error', text: string) => void;
}

export const VocabTab: React.FC<VocabTabProps> = ({
  settings,
  cards,
  vocabMap,
  onReload,
  onNotice,
}) => {
  // Mined cards filter & pagination
  const [cardSearch, setCardSearch] = useState('');
  const [showUnsentOnly, setShowUnsentOnly] = useState(false);
  const [cardPage, setCardPage] = useState(1);
  const [syncingCardId, setSyncingCardId] = useState<string | null>(null);
  const [batchSendingAnki, setBatchSendingAnki] = useState<{ done: number; total: number } | null>(null);
  const [playingCardId, setPlayingCardId] = useState<string | null>(null);
  const [copiedCardId, setCopiedCardId] = useState<string | null>(null);
  const [confirmDeleteCardId, setConfirmDeleteCardId] = useState<string | null>(null);
  const [confirmMarkAllSent, setConfirmMarkAllSent] = useState(false);
  const [markingAllSent, setMarkingAllSent] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  // Tracked vocab filter & pagination
  const [vocabSearch, setVocabSearch] = useState('');
  const [vocabFilter, setVocabFilter] = useState<'all' | WordStatus>('all');
  const [vocabPage, setVocabPage] = useState(1);

  // Migaku import state
  const [migakuPaste, setMigakuPaste] = useState('');
  const [migakuFallback, setMigakuFallback] = useState<ImportableStatus>('known');
  const [migakuDragOver, setMigakuDragOver] = useState(false);
  const [importingMigaku, setImportingMigaku] = useState(false);
  const [migakuPending, setMigakuPending] = useState<{
    entries: MigakuImportEntry[];
    skipped: number;
    sourceLabel: string;
  } | null>(null);
  const [migakuNotice, setMigakuNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const migakuNoticeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const setMigakuFeedback = (type: 'success' | 'error', text: string) => {
    setMigakuNotice({ type, text });
    window.setTimeout(() => {
      const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'auto'
        : 'smooth';
      migakuNoticeRef.current?.scrollIntoView({ block: 'nearest', behavior });
    }, 60);
  };

  const filteredCards = useMemo(() => {
    const q = cardSearch.trim().toLowerCase();
    return cards.filter((c) => {
      if (showUnsentOnly && (c.ankiNoteId || c.ankiSentAt)) return false;
      if (!q) return true;
      return (
        c.word.toLowerCase().includes(q) ||
        c.reading.toLowerCase().includes(q) ||
        c.sentence.toLowerCase().includes(q) ||
        c.meaning.toLowerCase().includes(q) ||
        (c.translation ?? '').toLowerCase().includes(q)
      );
    });
  }, [cards, cardSearch, showUnsentOnly]);

  const totalCardPages = Math.max(1, Math.ceil(filteredCards.length / CARDS_PER_PAGE));
  const safeCardPage = Math.min(cardPage, totalCardPages);
  const pagedCards = useMemo(
    () =>
      filteredCards.slice(
        (safeCardPage - 1) * CARDS_PER_PAGE,
        safeCardPage * CARDS_PER_PAGE
      ),
    [filteredCards, safeCardPage]
  );

  const vocabEntries = useMemo(() => Object.values(vocabMap), [vocabMap]);

  const statusCounts = useMemo(() => {
    const counts = { all: vocabEntries.length, known: 0, learning: 0, ignored: 0, unknown: 0 };
    for (const v of vocabEntries) {
      counts[v.status]++;
    }
    return counts;
  }, [vocabEntries]);

  const filteredVocab = useMemo(() => {
    const q = vocabSearch.trim().toLowerCase();
    return vocabEntries
      .filter((v) => (vocabFilter === 'all' ? true : v.status === vocabFilter))
      .filter((v) => {
        if (!q) return true;
        return (
          v.word.toLowerCase().includes(q) ||
          v.reading.toLowerCase().includes(q) ||
          v.meaning.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [vocabEntries, vocabFilter, vocabSearch]);

  const totalVocabPages = Math.max(1, Math.ceil(filteredVocab.length / VOCAB_PER_PAGE));
  const safeVocabPage = Math.min(vocabPage, totalVocabPages);
  const pagedVocab = filteredVocab.slice(
    (safeVocabPage - 1) * VOCAB_PER_PAGE,
    safeVocabPage * VOCAB_PER_PAGE
  );

  const unsentCards = useMemo(
    () => cards.filter((c) => !c.ankiNoteId && !c.ankiSentAt),
    [cards]
  );
  const unsentCardsCount = unsentCards.length;

  const handleSendAllUnsentToAnki = async () => {
    if (unsentCards.length === 0 || batchSendingAnki || syncingCardId || markingAllSent) return;
    const toSend = [...unsentCards];
    setBatchSendingAnki({ done: 0, total: toSend.length });
    let sent = 0;
    let failed = 0;
    let lastError = '';
    try {
      try {
        await testAnkiConnection(settings.anki.url);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'AnkiConnect unavailable';
        onNotice('error', `Cannot connect to Anki (${msg}). Open Anki Desktop with AnkiConnect and try again.`);
        return;
      }

      for (let i = 0; i < toSend.length; i++) {
        const card = toSend[i];
        try {
          const noteId = await exportCardToAnki(card, settings.anki);
          await markCardSentToAnki(card.id, noteId);
          sent++;
        } catch (err) {
          failed++;
          lastError = err instanceof Error ? err.message : 'AnkiConnect error';
          if (/failed to fetch|networkerror|econnrefused/i.test(lastError)) {
            onNotice(
              'error',
              `Lost connection to Anki after exporting ${sent}/${toSend.length} cards (${lastError}).`
            );
            await onReload();
            return;
          }
        }
        setBatchSendingAnki({ done: i + 1, total: toSend.length });
      }
      await onReload();
      if (failed === 0) {
        onNotice('success', `Exported all ${sent} unsent card${sent === 1 ? '' : 's'} to Anki!`);
      } else {
        onNotice(
          'error',
          `Exported ${sent}/${toSend.length} cards (${failed} failed: ${lastError})`
        );
      }
    } finally {
      setBatchSendingAnki(null);
    }
  };

  const handleMarkAllSentToAnki = async () => {
    if (unsentCards.length === 0 || markingAllSent) return;
    setConfirmMarkAllSent(false);
    setMarkingAllSent(true);
    try {
      const updatedCount = await markAllCardsSentToAnki(unsentCards.map((c) => c.id));
      await onReload();
      onNotice(
        'success',
        `Marked ${updatedCount} card${updatedCount === 1 ? '' : 's'} as Sent to Anki.`
      );
    } catch {
      onNotice('error', 'Failed to mark cards as sent.');
    } finally {
      setMarkingAllSent(false);
    }
  };

  const handleSyncCardToAnki = async (card: MinedCard) => {
    if (card.ankiNoteId || card.ankiSentAt || syncingCardId || batchSendingAnki || markingAllSent) return;
    setSyncingCardId(card.id);
    try {
      const noteId = await exportCardToAnki(card, settings.anki);
      await markCardSentToAnki(card.id, noteId);
      await onReload();
      onNotice('success', `Exported “${card.word}” to Anki (Note #${noteId})`);
    } catch (err) {
      onNotice('error', err instanceof Error ? err.message : 'Anki export failed');
    } finally {
      setSyncingCardId(null);
    }
  };

  const handleDownloadTsv = () => {
    const target = filteredCards.length !== cards.length ? filteredCards : cards;
    const tsv = exportCardsToTsv(target);
    const blob = new Blob([tsv], { type: 'text/tab-separated-values;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kotostream-cards-${new Date().toISOString().slice(0, 10)}.tsv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handlePlayCardAudio = async (card: MinedCard) => {
    const wasPlayingThis = playingCardId === card.id;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (wasPlayingThis) {
      setPlayingCardId(null);
      return;
    }
    const src =
      card.audioUrl ||
      (card.audioBase64 ? `data:${card.audioMimeType || 'audio/wav'};base64,${card.audioBase64}` : '');
    if (!src) {
      onNotice('error', 'No audio clip saved for this card.');
      return;
    }
    const audio = new Audio(src);
    audioRef.current = audio;
    setPlayingCardId(card.id);
    audio.onended = () => {
      if (audioRef.current === audio) audioRef.current = null;
      setPlayingCardId((id) => (id === card.id ? null : id));
    };
    audio.onerror = () => {
      if (audioRef.current === audio) audioRef.current = null;
      setPlayingCardId((id) => (id === card.id ? null : id));
      onNotice('error', 'Could not play sentence audio for this card.');
    };
    try {
      await audio.play();
    } catch {
      if (audioRef.current === audio) audioRef.current = null;
      setPlayingCardId(null);
      onNotice('error', 'Could not play sentence audio for this card.');
    }
  };

  const handleDeleteCard = async (card: MinedCard) => {
    setConfirmDeleteCardId(null);
    if (playingCardId === card.id && audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
      setPlayingCardId(null);
    }
    try {
      await deleteMinedCard(card.id);
      await onReload();
      onNotice('success', `Deleted mined card “${card.word}”.`);
    } catch {
      onNotice('error', `Failed to delete card “${card.word}”.`);
    }
  };

  const handleCopySentence = async (card: MinedCard) => {
    try {
      await navigator.clipboard.writeText(card.sentence || card.word);
      setCopiedCardId(card.id);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedCardId((id) => (id === card.id ? null : id));
      }, 1500);
    } catch {
      onNotice('error', 'Could not copy sentence to clipboard.');
    }
  };

  const handleVocabStatusChange = async (word: string, status: WordStatus) => {
    if (vocabMap[word]?.status === status) return;
    try {
      await setWordStatus(word, status);
      await onReload();
    } catch {
      onNotice('error', `Failed to update status for “${word}”.`);
    }
  };

  const handleMigakuFileList = async (files: File[]) => {
    if (files.length === 0) return;
    const entryLists: MigakuImportEntry[][] = [];
    let skipped = 0;
    const labels: string[] = [];
    const errors: string[] = [];
    for (const file of files) {
      try {
        const data = new Uint8Array(await file.arrayBuffer());
        const parsed = await parseMigakuFile({ name: file.name, data }, migakuFallback);
        for (const { name, result } of parsed) {
          if (result.entries.length === 0) {
            errors.push(`“${name}”: ${result.error ?? 'No importable Japanese words found.'}`);
            continue;
          }
          entryLists.push(result.entries);
          skipped += result.skipped;
          labels.push(name);
        }
      } catch {
        errors.push(`Could not read “${file.name}”.`);
      }
    }
    if (entryLists.length === 0) {
      setMigakuFeedback('error', errors.join('\n') || 'No importable Japanese words found.');
      return;
    }
    if (errors.length > 0) {
      setMigakuFeedback('error', `Some files could not be read:\n${errors.join('\n')}`);
    } else {
      setMigakuNotice(null);
    }
    setMigakuPending({
      entries: mergeMigakuEntries(entryLists),
      skipped,
      sourceLabel: labels.join(', '),
    });
  };

  const handleMigakuFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    await handleMigakuFileList(Array.from(e.target.files ?? []));
    e.target.value = '';
  };

  const handleMigakuDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setMigakuDragOver(false);
    await handleMigakuFileList(Array.from(e.dataTransfer.files ?? []));
  };

  const handleMigakuImport = async () => {
    if (importingMigaku) return;
    let pending = migakuPending;
    if (!pending && migakuPaste.trim()) {
      const res = parseMigakuExport(migakuPaste, { fallbackStatus: migakuFallback });
      if (res.entries.length === 0) {
        setMigakuFeedback('error', res.error ?? 'No importable Japanese words found in the pasted text.');
        return;
      }
      pending = { entries: res.entries, skipped: res.skipped, sourceLabel: 'pasted text' };
    }
    if (!pending || pending.entries.length === 0) {
      setMigakuFeedback('error', 'Pick a Migaku export file (or paste one) first.');
      return;
    }
    setImportingMigaku(true);
    try {
      const res = await bulkImportVocabEntries(pending.entries);
      if (!res.persisted) {
        setMigakuFeedback('error', `Could not save the import: ${res.error ?? 'cloud sync failed.'}`);
        return;
      }
      const { added, updated } = res;
      setMigakuPending(null);
      setMigakuPaste('');
      await onReload();
      const b = { known: 0, learning: 0, ignored: 0 };
      for (const entry of pending.entries) b[entry.status]++;
      const parts = [
        b.known ? `${b.known} known` : '',
        b.learning ? `${b.learning} learning` : '',
        b.ignored ? `${b.ignored} ignored` : '',
      ].filter(Boolean);
      const finalMap = await getVocabMap();
      const total = Object.keys(finalMap).length;
      setMigakuFeedback(
        'success',
        `Imported ${added + updated} words (${added} new, ${updated} updated): ${parts.join(
          ' · '
        )}. Vocabulary now tracks ${total} words in total — subtitles update live.`
      );
    } finally {
      setImportingMigaku(false);
    }
  };

  const cardStart = filteredCards.length === 0 ? 0 : (safeCardPage - 1) * CARDS_PER_PAGE + 1;
  const cardEnd = Math.min(filteredCards.length, safeCardPage * CARDS_PER_PAGE);
  const vocabStart = filteredVocab.length === 0 ? 0 : (safeVocabPage - 1) * VOCAB_PER_PAGE + 1;
  const vocabEnd = Math.min(filteredVocab.length, safeVocabPage * VOCAB_PER_PAGE);

  const masteryTotal = statusCounts.known + statusCounts.learning + statusCounts.ignored;

  return (
    <div>
      {/* Immersion Progress Summary Strip */}
      <div className="panel summary-strip">
        <div className="kpi-grid">
          <div className="kpi-item">
            <span className="kpi-label">Known Words</span>
            <span className="kpi-val known">{statusCounts.known.toLocaleString()}</span>
          </div>
          <div className="kpi-item">
            <span className="kpi-label">Learning</span>
            <span className="kpi-val learning">{statusCounts.learning.toLocaleString()}</span>
          </div>
          <div className="kpi-item">
            <span className="kpi-label">Ignored</span>
            <span className="kpi-val muted">{statusCounts.ignored.toLocaleString()}</span>
          </div>
          <div className="kpi-item">
            <span className="kpi-label">Mined Cards</span>
            <span className="kpi-val accent">{cards.length.toLocaleString()}</span>
          </div>
        </div>
        {masteryTotal > 0 && (
          <div className="mastery-track" aria-hidden="true">
            <div
              className="mastery-seg known"
              style={{ width: `${(statusCounts.known / masteryTotal) * 100}%` }}
            />
            <div
              className="mastery-seg learning"
              style={{ width: `${(statusCounts.learning / masteryTotal) * 100}%` }}
            />
            <div
              className="mastery-seg ignored"
              style={{ width: `${(statusCounts.ignored / masteryTotal) * 100}%` }}
            />
          </div>
        )}
      </div>

      {/* Mined Cards Gallery Panel */}
      <div className="panel">
        <div className="row between mb-md">
          <div>
            <h2>
              Mined Cards ({cardSearch.trim() || showUnsentOnly ? `${filteredCards.length} / ${cards.length}` : cards.length})
            </h2>
            <p className="panel-desc no-margin">
              Review your mined moments, replay sentence audio, sync to AnkiConnect, or export as TSV.
            </p>
          </div>
          <div className="row tight">
            {unsentCardsCount > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={Boolean(batchSendingAnki) || Boolean(syncingCardId) || confirmMarkAllSent || markingAllSent}
                onClick={() => void handleSendAllUnsentToAnki()}
                title="Export all unsent mined cards to Anki via AnkiConnect"
              >
                {batchSendingAnki
                  ? `Sending ${batchSendingAnki.done}/${batchSendingAnki.total}…`
                  : `Send All to Anki (${unsentCardsCount})`}
              </button>
            )}
            {unsentCardsCount > 0 &&
              (confirmMarkAllSent ? (
                <>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={markingAllSent}
                    onClick={() => void handleMarkAllSentToAnki()}
                  >
                    <CheckIcon size={12} /> Confirm ({unsentCardsCount})
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={markingAllSent}
                    onClick={() => setConfirmMarkAllSent(false)}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={Boolean(batchSendingAnki) || Boolean(syncingCardId) || markingAllSent}
                  onClick={() => setConfirmMarkAllSent(true)}
                  title="Mark all currently unsent cards as already exported to Anki"
                >
                  <CheckIcon size={12} /> {markingAllSent ? 'Marking…' : `Mark All Sent (${unsentCardsCount})`}
                </button>
              ))}
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleDownloadTsv}
              disabled={filteredCards.length === 0}
              title={
                filteredCards.length !== cards.length
                  ? `Export ${filteredCards.length} filtered cards as TSV`
                  : 'Export all mined cards as TSV'
              }
            >
              <DownloadIcon size={13} />{' '}
              {filteredCards.length !== cards.length
                ? `Export Filtered TSV (${filteredCards.length})`
                : 'Export TSV'}
            </button>
          </div>
        </div>

        {cards.length > 0 && (
          <div className="row mb-md">
            <input
              type="text"
              aria-label="Search mined cards"
              className="input-base input-grow"
              placeholder="Search mined cards by word, sentence, or translation…"
              value={cardSearch}
              onChange={(e) => {
                setCardSearch(e.target.value);
                setCardPage(1);
              }}
            />
            {cardSearch && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setCardSearch('');
                  setCardPage(1);
                }}
              >
                Clear
              </button>
            )}
            {(unsentCardsCount > 0 || showUnsentOnly) && (
              <button
                type="button"
                aria-pressed={showUnsentOnly}
                className={`btn btn-sm ${showUnsentOnly ? 'btn-primary' : ''}`}
                onClick={() => {
                  setShowUnsentOnly((v) => !v);
                  setCardPage(1);
                }}
              >
                Unsent only ({unsentCardsCount})
              </button>
            )}
          </div>
        )}

        {cards.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-title">No mined cards yet</div>
            <p className="panel-desc no-margin">
              Hover over any Japanese word while watching a video and click <strong>Mine Card</strong> to capture the frame, audio, and sentence.
            </p>
          </div>
        ) : filteredCards.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-title">No mined cards match your filter</div>
            <p className="panel-desc no-margin">
              {cardSearch.trim() ? `No mined cards matched “${cardSearch}”.` : 'All mined cards have already been sent to Anki.'}
            </p>
            <div className="mt-md">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setCardSearch('');
                  setShowUnsentOnly(false);
                  setCardPage(1);
                }}
              >
                Clear filters
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="mined-grid">
              {pagedCards.map((c) => {
                const thumb = c.screenshotUrl || c.screenshotDataUrl || '';
                const hasAudio = Boolean(c.audioUrl || c.audioBase64);
                const isPlaying = playingCardId === c.id;
                const isSentToAnki = Boolean(c.ankiNoteId || c.ankiSentAt);
                return (
                  <article className="mined-card" key={c.id}>
                    {thumb && (
                      <div className="mined-card-media">
                        <img src={thumb} alt={`Video frame for ${c.word}`} loading="lazy" />
                        <div className="mined-card-media-scrim" />
                        {c.sourceTitle && (
                          <span className="mined-source-chip" title={c.sourceTitle}>
                            {c.sourceTitle}
                          </span>
                        )}
                        {hasAudio && (
                          <button
                            type="button"
                            aria-pressed={isPlaying}
                            aria-label={isPlaying ? `Stop sentence audio for ${c.word}` : `Play sentence audio for ${c.word}`}
                            className={`media-audio-pill ${isPlaying ? 'playing' : ''}`}
                            onClick={() => void handlePlayCardAudio(c)}
                            title={isPlaying ? 'Stop sentence audio' : 'Play sentence audio'}
                          >
                            {isPlaying ? <StopIcon size={11} /> : <PlayIcon size={11} />}
                            <span>{isPlaying ? 'Stop' : 'Audio'}</span>
                          </button>
                        )}
                      </div>
                    )}

                    <div className="mined-card-body">
                      <div className="mined-card-head">
                        <div className="mined-word-wrap">
                          <span className="mined-word">{c.word}</span>
                          {c.reading && c.reading !== c.word && (
                            <span className="mined-reading">{c.reading}</span>
                          )}
                        </div>
                        {isSentToAnki && (
                          <span
                            className="anki-synced-badge"
                            title={c.ankiNoteId ? `Sent to Anki (Note #${c.ankiNoteId})` : 'Sent to Anki'}
                          >
                            <CheckIcon size={11} /> Anki
                          </span>
                        )}
                      </div>

                      <div className="mined-sentence">{c.sentence}</div>
                      {c.translation && <div className="mined-translation">{c.translation}</div>}
                      {c.meaning && (
                        <div className="mined-meaning" title={c.meaning}>
                          {c.meaning}
                        </div>
                      )}
                      {c.notes && (
                        <div className="mined-notes" title={c.notes}>
                          Note: {c.notes}
                        </div>
                      )}

                      {!thumb && c.sourceTitle && (
                        <div className="sub-meta mt-sm">{c.sourceTitle}</div>
                      )}
                    </div>

                    <div className="mined-card-footer">
                      <div className="row tight">
                        {!thumb && hasAudio && (
                          <button
                            type="button"
                            aria-pressed={isPlaying}
                            aria-label={isPlaying ? `Stop sentence audio for ${c.word}` : `Play sentence audio for ${c.word}`}
                            className="btn btn-sm"
                            onClick={() => void handlePlayCardAudio(c)}
                            title={isPlaying ? 'Stop sentence audio' : 'Play sentence audio'}
                          >
                            {isPlaying ? <StopIcon size={12} /> : <PlayIcon size={12} />}
                            {isPlaying ? 'Stop' : 'Audio'}
                          </button>
                        )}
                        {!isSentToAnki && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            aria-label={syncingCardId === c.id ? `Sending ${c.word} to Anki` : `Send ${c.word} to Anki`}
                            disabled={Boolean(syncingCardId) || Boolean(batchSendingAnki) || markingAllSent}
                            onClick={() => void handleSyncCardToAnki(c)}
                            title="Export this card to Anki via AnkiConnect"
                          >
                            {syncingCardId === c.id ? 'Sending…' : 'Send to Anki'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          aria-label={copiedCardId === c.id ? `Copied sentence for ${c.word}` : `Copy sentence for ${c.word}`}
                          onClick={() => void handleCopySentence(c)}
                          title="Copy Japanese sentence"
                        >
                          {copiedCardId === c.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                          {copiedCardId === c.id ? 'Copied' : 'Copy'}
                        </button>
                        {c.createdAt > 0 && (
                          <span className="mined-card-date" title={new Date(c.createdAt).toLocaleString()}>
                            {formatShortDate(c.createdAt)}
                          </span>
                        )}
                      </div>

                      <div className="row tight">
                        {confirmDeleteCardId === c.id ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              aria-label={`Confirm delete mined card ${c.word}`}
                              disabled={Boolean(batchSendingAnki) || syncingCardId === c.id || markingAllSent}
                              onClick={() => void handleDeleteCard(c)}
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              aria-label={`Cancel deleting mined card ${c.word}`}
                              onClick={() => setConfirmDeleteCardId(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost-danger"
                            aria-label={`Delete mined card ${c.word}`}
                            disabled={Boolean(batchSendingAnki) || syncingCardId === c.id || markingAllSent}
                            onClick={() => setConfirmDeleteCardId(c.id)}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            <div className="pagination-bar">
              <span className="pagination-info">
                Showing {cardStart}–{cardEnd} of {filteredCards.length} card{filteredCards.length === 1 ? '' : 's'}
              </span>
              {totalCardPages > 1 && (
                <div className="row tight">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={safeCardPage <= 1}
                    onClick={() => setCardPage((p) => Math.max(1, p - 1))}
                  >
                    Prev
                  </button>
                  <span className="pagination-info">
                    Page {safeCardPage} / {totalCardPages}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={safeCardPage >= totalCardPages}
                    onClick={() => setCardPage((p) => Math.min(totalCardPages, p + 1))}
                  >
                    Next
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Tracked Vocabulary Panel */}
      <div className="panel">
        <h2>
          Tracked Vocabulary ({vocabSearch.trim() || vocabFilter !== 'all' ? `${filteredVocab.length} / ${vocabEntries.length}` : vocabEntries.length})
        </h2>
        <p className="panel-desc">Words marked as Known or Ignored won&apos;t be underlined in subtitles.</p>

        <div className="row mb-md">
          <input
            type="text"
            aria-label="Search tracked vocabulary"
            className="input-base input-grow"
            placeholder="Search Japanese word, reading, or English…"
            value={vocabSearch}
            onChange={(e) => {
              setVocabSearch(e.target.value);
              setVocabPage(1);
            }}
          />
          {vocabSearch && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setVocabSearch('');
                setVocabPage(1);
              }}
            >
              Clear
            </button>
          )}
          {(['all', ...ALL_STATUSES] as const).map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={vocabFilter === f}
              className={`btn btn-sm ${vocabFilter === f ? 'btn-primary' : ''}`}
              onClick={() => {
                setVocabFilter(f);
                setVocabPage(1);
              }}
            >
              {f.charAt(0).toUpperCase() + f.slice(1)} ({statusCounts[f]})
            </button>
          ))}
        </div>

        {filteredVocab.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-title">
              {vocabEntries.length === 0 ? 'No tracked vocabulary yet' : 'No tracked vocabulary entries match this filter'}
            </div>
            <p className="panel-desc no-margin">
              {vocabEntries.length === 0
                ? 'Hover words in subtitles or import a Migaku wordlist below to start tracking mastery.'
                : 'Try adjusting your search query or switching back to All words.'}
            </p>
            {(vocabSearch.trim() || vocabFilter !== 'all') && (
              <div className="mt-md">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setVocabSearch('');
                    setVocabFilter('all');
                    setVocabPage(1);
                  }}
                >
                  Clear filters
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Word</th>
                    <th>Reading</th>
                    <th>Meaning</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedVocab.map((v) => (
                    <tr key={v.word}>
                      <td className="jp-cell"><strong>{v.word}</strong></td>
                      <td className="jp-cell">{v.reading}</td>
                      <td><span className="vocab-meaning-cell" title={v.meaning}>{v.meaning}</span></td>
                      <td className="status-col">
                        <div className="status-btn-group" role="group" aria-label={`Status for ${v.word}`}>
                          {ALL_STATUSES.map((st) => (
                            <button
                              key={st}
                              type="button"
                              aria-pressed={v.status === st}
                              className={`status-choice ${v.status === st ? `active-${st}` : ''}`}
                              onClick={() => void handleVocabStatusChange(v.word, st)}
                            >
                              {st.charAt(0).toUpperCase() + st.slice(1)}
                            </button>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="pagination-bar">
              <span className="pagination-info">
                Showing {vocabStart}–{vocabEnd} of {filteredVocab.length} word{filteredVocab.length === 1 ? '' : 's'}
              </span>
              {totalVocabPages > 1 && (
                <div className="row tight">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={safeVocabPage <= 1}
                    onClick={() => setVocabPage((p) => Math.max(1, p - 1))}
                  >
                    Prev
                  </button>
                  <span className="pagination-info">
                    Page {safeVocabPage} / {totalVocabPages}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={safeVocabPage >= totalVocabPages}
                    onClick={() => setVocabPage((p) => Math.min(totalVocabPages, p + 1))}
                  >
                    Next
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Migaku Import Panel */}
      <div className="panel">
        <h2>Import from Migaku</h2>
        <p className="panel-desc">
          Drop or upload <strong>any</strong> Migaku word export — .json, .csv, .txt, .tsv, .gz, or the .zip from
          “Export wordlists”. The format and statuses (<strong>Known</strong> / <strong>Learning</strong> /{' '}
          <strong>Ignored</strong>) are detected automatically from the file contents, and imported words apply
          live to subtitle underlines and the browser panel.
        </p>
        <div
          className={`dropzone ${migakuDragOver ? 'drag-over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setMigakuDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setMigakuDragOver(false);
            }
          }}
          onDrop={(e) => void handleMigakuDrop(e)}
        >
          <div className="dropzone-title">
            {migakuDragOver
              ? 'Drop the files to load them…'
              : 'Drag & drop your Migaku export here — multiple files OK, .zip / .gz included'}
          </div>
          <label className={`btn btn-primary file-btn ${importingMigaku ? 'disabled' : ''}`}>
            <UploadIcon size={14} /> Choose Migaku Export File(s)
            <input
              type="file"
              multiple
              disabled={importingMigaku}
              onChange={(e) => void handleMigakuFiles(e)}
              className="sr-only"
            />
          </label>
          <div className="row center mt-md">
            <label htmlFor="ks-migaku-fallback" className="muted-note">
              Word lists with no statuses import as
            </label>
            <select
              id="ks-migaku-fallback"
              className="input-base"
              value={migakuFallback}
              onChange={(e) => setMigakuFallback(e.target.value as ImportableStatus)}
            >
              <option value="known">Known</option>
              <option value="learning">Learning</option>
              <option value="ignored">Ignored</option>
            </select>
          </div>
        </div>
        <div className="field mt-md">
          <label htmlFor="ks-migaku-paste">…or paste words / CSV / JSON directly</label>
          <textarea
            id="ks-migaku-paste"
            rows={5}
            placeholder={'食べる,たべる,ja,KNOWN\n今日,きょう,ja,IGNORED\n\n…or one word per line (they get the status chosen above)'}
            value={migakuPaste}
            onChange={(e) => {
              const next = e.target.value;
              setMigakuPaste(next);
              if (next.trim() && migakuPending) {
                setMigakuPending(null);
              }
            }}
          />
        </div>
        {migakuPending && (
          <div className="row between pending-import-bar">
            <span>
              Ready: <strong>{migakuPending.entries.length}</strong> words from {migakuPending.sourceLabel}
              {migakuPending.skipped > 0 ? ` · ${migakuPending.skipped} skipped` : ''}
            </span>
            <button type="button" className="btn btn-sm" onClick={() => setMigakuPending(null)}>
              Clear
            </button>
          </div>
        )}
        <div className="mt-md">
          <button
            type="button"
            className="btn btn-primary"
            disabled={importingMigaku || (!migakuPending && !migakuPaste.trim())}
            onClick={() => void handleMigakuImport()}
          >
            {importingMigaku
              ? 'Importing…'
              : migakuPending
                ? `Import ${migakuPending.entries.length} words`
                : 'Import to Vocab'}
          </button>
        </div>
        {migakuNotice && (
          <div
            ref={migakuNoticeRef}
            className={`inline-notice ${migakuNotice.type}`}
            role={migakuNotice.type === 'error' ? 'alert' : 'status'}
          >
            {migakuNotice.text}
          </div>
        )}
      </div>
    </div>
  );
};
