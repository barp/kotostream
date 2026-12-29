import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  DictionaryEntry,
  FlashbackMemory,
  MonolingualGloss,
  Token,
  WordStatus,
} from '../../types';
import { formatEntryPosLabel } from '../../core/match-ranker';
import { playBase64Audio, stopActiveBase64Audio } from '../../content/overlay/utils';

const STATUS_OPTIONS: Array<{ value: WordStatus; label: string }> = [
  { value: 'unknown', label: 'Unknown' },
  { value: 'learning', label: 'Learning' },
  { value: 'known', label: 'Known' },
  { value: 'ignored', label: 'Ignored' },
];

interface DictionaryPopoverProps {
  anchorRect: DOMRect;
  anchorEl?: HTMLElement | null;
  preferBelow?: boolean;
  token: Token;
  matches: DictionaryEntry[];
  selectedMatchIndex: number;
  loading: boolean;
  status: WordStatus;
  flashback: FlashbackMemory | null;
  monolingualGloss: MonolingualGloss | null;
  monolingualLoading: boolean;
  glossMode: 'en' | 'jp';
  miningBusy: boolean;
  ghostMiningBusy: boolean;
  onSelectMatchIndex: (idx: number) => void;
  onToggleGlossMode: (mode: 'en' | 'jp') => void;
  onSetStatus: (status: WordStatus) => void;
  onOpenCardCreator: () => void;
  onGhostMine: () => void;
  onAnalyzeSubtext: () => void;
  onReplayAudio?: () => void;
  onClose: () => void;
  onMouseEnterPopover: () => void;
  onMouseLeavePopover: () => void;
}

export const DictionaryPopover: React.FC<DictionaryPopoverProps> = ({
  anchorRect,
  anchorEl,
  preferBelow = false,
  token,
  matches,
  selectedMatchIndex,
  loading,
  status,
  flashback,
  monolingualGloss,
  monolingualLoading,
  glossMode,
  miningBusy,
  ghostMiningBusy,
  onSelectMatchIndex,
  onToggleGlossMode,
  onSetStatus,
  onOpenCardCreator,
  onGhostMine,
  onAnalyzeSubtext,
  onReplayAudio,
  onClose,
  onMouseEnterPopover,
  onMouseLeavePopover,
}) => {
  const popRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: Math.max(12, anchorRect.left),
    top: Math.max(12, preferBelow ? anchorRect.bottom + 10 : anchorRect.top - 260),
  });
  const [resizeTick, setResizeTick] = useState(0);

  useEffect(() => {
    const onResize = () => setResizeTick((t) => t + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const liveAnchor =
      anchorEl && anchorEl.isConnected ? anchorEl.getBoundingClientRect() : anchorRect;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;

    let left = liveAnchor.left + liveAnchor.width / 2 - rect.width / 2;
    left = Math.max(margin, Math.min(left, vw - rect.width - margin));

    let top: number;
    if (preferBelow) {
      top = liveAnchor.bottom + 10;
      if (top + rect.height > vh - margin) {
        top = liveAnchor.top - rect.height - 10;
      }
    } else {
      top = liveAnchor.top - rect.height - 10;
      if (top < margin) {
        top = liveAnchor.bottom + 10;
      }
    }
    if (top + rect.height > vh - margin) {
      top = Math.max(margin, vh - rect.height - margin);
    }
    if (top < margin) {
      top = margin;
    }

    setCoords({ left, top });
  }, [anchorRect, anchorEl, preferBelow, resizeTick, matches.length, loading, glossMode, monolingualGloss, flashback]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if ((e.key === 'm' || e.key === 'M') && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        onOpenCardCreator();
      } else if ((e.key === 'g' || e.key === 'G') && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        onGhostMine();
      } else if ((e.key === 'x' || e.key === 'X') && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        onAnalyzeSubtext();
      } else if (e.key === '1') {
        onSetStatus('unknown');
      } else if (e.key === '2') {
        onSetStatus('learning');
      } else if (e.key === '3') {
        onSetStatus('known');
      } else if (e.key === '4') {
        onSetStatus('ignored');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, onOpenCardCreator, onGhostMine, onAnalyzeSubtext, onSetStatus]);

  const entry = matches[selectedMatchIndex] ?? matches[0] ?? null;
  const displayWord = entry?.word || token.baseForm || token.surface;
  const displayReading = entry?.reading || token.reading || '';
  const posLabel = entry ? formatEntryPosLabel(entry) : token.pos || '';

  return (
    <div
      ref={popRef}
      className="vn-popover"
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      onMouseEnter={onMouseEnterPopover}
      onMouseLeave={onMouseLeavePopover}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="vn-pop-head">
        <div className="vn-pop-title-group">
          <div className="vn-pop-word-row">
            <span className="vn-pop-word">{displayWord}</span>
            {displayReading && displayReading !== displayWord && (
              <span className="vn-pop-reading">{displayReading}</span>
            )}
          </div>
          <div className="vn-pop-badges">
            {token.surface !== displayWord && (
              <span className="vn-badge vn-badge-muted">surface: {token.surface}</span>
            )}
            {posLabel && <span className="vn-badge vn-badge-muted">{posLabel}</span>}
            {entry?.isCommon && <span className="vn-badge vn-badge-known">Common</span>}
            {entry?.jlpt?.slice(0, 1).map((lvl) => (
              <span key={lvl} className="vn-badge vn-badge-accent">
                {lvl}
              </span>
            ))}
            {entry?.dictionaryName && (
              <span className="vn-badge vn-badge-muted">{entry.dictionaryName}</span>
            )}
            {token.isLeech && <span className="vn-badge vn-badge-danger">Leech</span>}
          </div>
        </div>

        <div className="vn-pop-head-actions">
          {onReplayAudio && (
            <button
              type="button"
              className="vn-icon-btn"
              title="Replay voice line (Alt+R)"
              onClick={onReplayAudio}
            >
              🔊
            </button>
          )}
          <button
            type="button"
            className="vn-icon-btn"
            title="Close (Esc)"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
      </div>

      {/* Match switcher & EN/JP Gloss Mode */}
      <div className="vn-pop-subbar">
        <div className="vn-match-switcher">
          {matches.length > 1 ? (
            <>
              <button
                type="button"
                className="vn-mini-btn"
                disabled={selectedMatchIndex <= 0}
                onClick={() => onSelectMatchIndex(Math.max(0, selectedMatchIndex - 1))}
              >
                ‹
              </button>
              <span className="vn-match-count">
                {selectedMatchIndex + 1} / {matches.length}
              </span>
              <button
                type="button"
                className="vn-mini-btn"
                disabled={selectedMatchIndex >= matches.length - 1}
                onClick={() =>
                  onSelectMatchIndex(Math.min(matches.length - 1, selectedMatchIndex + 1))
                }
              >
                ›
              </button>
            </>
          ) : (
            <span className="vn-match-count">
              {loading ? 'Looking up…' : entry ? entry.source.toUpperCase() : 'No match'}
            </span>
          )}
        </div>

        <div className="vn-gloss-toggle">
          <button
            type="button"
            className={`vn-pill-toggle ${glossMode === 'en' ? 'active' : ''}`}
            onClick={() => onToggleGlossMode('en')}
          >
            EN
          </button>
          <button
            type="button"
            className={`vn-pill-toggle ${glossMode === 'jp' ? 'active' : ''}`}
            onClick={() => onToggleGlossMode('jp')}
          >
            日本語
          </button>
        </div>
      </div>

      {/* Definitions body */}
      <div className="vn-pop-body">
        {token.isMwe && token.mweMeaning && (
          <div className="vn-mwe-callout">
            <strong>Grammar / Expression{token.mweJlpt ? ` (${token.mweJlpt})` : ''}:</strong>{' '}
            {token.mweMeaning}
          </div>
        )}

        {glossMode === 'jp' ? (
          <div className="vn-mono-box">
            {monolingualLoading ? (
              <div className="vn-pop-empty">Generating i+0 Japanese definition…</div>
            ) : monolingualGloss?.glossJp ? (
              <>
                <div className="vn-mono-text">{monolingualGloss.glossJp}</div>
                {monolingualGloss.exampleJp && (
                  <div className="vn-mono-example">例: {monolingualGloss.exampleJp}</div>
                )}
              </>
            ) : (
              <div className="vn-pop-empty">
                Sign in to KotoStream Cloud or add an OpenRouter API key in Settings for Japanese
                monolingual glosses.
              </div>
            )}
          </div>
        ) : loading && matches.length === 0 ? (
          <div className="vn-pop-empty">Searching Yomitan &amp; JMdict…</div>
        ) : entry && entry.senses.length > 0 ? (
          <ol className="vn-senses-list">
            {entry.senses.slice(0, 4).map((sense, sIdx) => (
              <li key={sIdx} className="vn-sense-item">
                {sense.partsOfSpeech.length > 0 && (
                  <span className="vn-sense-pos">{sense.partsOfSpeech.slice(0, 2).join(', ')}</span>
                )}
                <span className="vn-sense-def">{sense.definitions.join('; ')}</span>
              </li>
            ))}
          </ol>
        ) : (
          <div className="vn-pop-empty">No dictionary definition found for「{displayWord}」.</div>
        )}

        {flashback && (
          <div className="vn-flashback-box">
            <div className="vn-flashback-head">
              <div className="vn-flashback-label">
                Previously mined in <strong>{flashback.sourceTitle}</strong>
              </div>
              {(flashback.audioUrl || flashback.audioBase64) && (
                <button
                  type="button"
                  className="vn-mini-btn"
                  title="Play previously mined audio clip"
                  onClick={() => {
                    if (flashback.audioUrl) {
                      const audio = new Audio(flashback.audioUrl);
                      void audio.play().catch(() => {});
                    } else if (flashback.audioBase64) {
                      stopActiveBase64Audio();
                      void playBase64Audio(
                        flashback.audioBase64,
                        flashback.audioMimeType || 'audio/wav'
                      );
                    }
                  }}
                >
                  🔊 Clip
                </button>
              )}
            </div>
            {(flashback.screenshotUrl || flashback.screenshotDataUrl) && (
              <img
                className="vn-flashback-img"
                src={flashback.screenshotUrl || flashback.screenshotDataUrl}
                alt={flashback.sourceTitle}
              />
            )}
            <div className="vn-flashback-sentence">{flashback.sentence}</div>
          </div>
        )}
      </div>

      {/* Status selector pills */}
      <div className="vn-status-bar">
        {STATUS_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={`vn-status-pill vn-status-pill-${opt.value} ${
              status === opt.value ? 'active' : ''
            }`}
            onClick={() => onSetStatus(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Action footer */}
      <div className="vn-pop-footer">
        <button
          type="button"
          className="vn-btn vn-btn-primary"
          disabled={miningBusy}
          onClick={onOpenCardCreator}
          title="Open Migaku Card Creator (M)"
        >
          {miningBusy ? 'Opening…' : 'Mine Card (M)'}
        </button>
        <button
          type="button"
          className="vn-btn vn-btn-secondary"
          disabled={ghostMiningBusy}
          onClick={onGhostMine}
          title="Instant background Anki export (G)"
        >
          {ghostMiningBusy ? 'Sending…' : 'Ghost (G)'}
        </button>
        <button
          type="button"
          className="vn-btn vn-btn-ghost"
          onClick={onAnalyzeSubtext}
          title="Analyze nuance & register (X)"
        >
          Subtext
        </button>
      </div>
    </div>
  );
};
