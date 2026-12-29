import React from 'react';
import type { FuriganaMode, OverlaySettings, Token } from '../../types';
import { alignFuriganaSegments } from '../../core/furigana';

interface TokenizedLineProps {
  tokens: Token[];
  furiganaMode: FuriganaMode;
  overlaySettings: OverlaySettings;
  selectedIndex: number | null;
  fontSizePx?: number;
  compact?: boolean;
  onSelectToken: (token: Token, index: number, el: HTMLElement, pinned: boolean) => void;
  onHoverToken?: (token: Token, index: number, el: HTMLElement) => void;
}

function shouldShowFurigana(token: Token, mode: FuriganaMode): boolean {
  if (!token.hasKanji || !token.reading || token.reading === token.surface) return false;
  if (mode === 'off') return false;
  if (mode === 'all') return true;
  return token.status === 'unknown' || token.status === 'learning';
}

function renderTokenRuby(token: Token, showFurigana: boolean): React.ReactNode {
  if (!showFurigana || !token.reading) {
    return token.surface;
  }
  const segments = alignFuriganaSegments(token.surface, token.reading);
  return segments.map((seg, i) =>
    seg.reading ? (
      <ruby key={i}>
        {seg.surface}
        <rt>{seg.reading}</rt>
      </ruby>
    ) : (
      <React.Fragment key={i}>{seg.surface}</React.Fragment>
    )
  );
}

export const TokenizedLine: React.FC<TokenizedLineProps> = ({
  tokens,
  furiganaMode,
  overlaySettings,
  selectedIndex,
  fontSizePx,
  compact = false,
  onSelectToken,
  onHoverToken,
}) => {
  return (
    <span
      className={`vn-token-line ${compact ? 'vn-token-line-compact' : ''}`}
      style={fontSizePx ? { fontSize: `${fontSizePx}px` } : undefined}
    >
      {tokens.map((token, idx) => {
        if (!token.isWord) {
          if (token.surface.includes('\n')) {
            const parts = token.surface.split('\n');
            return (
              <React.Fragment key={idx}>
                {parts.map((part, pIdx) => (
                  <React.Fragment key={pIdx}>
                    {pIdx > 0 && <br />}
                    {part && <span className="ks-punct">{part}</span>}
                  </React.Fragment>
                ))}
              </React.Fragment>
            );
          }
          return (
            <span key={idx} className="ks-punct">
              {token.surface}
            </span>
          );
        }

        const showFuri = shouldShowFurigana(token, furiganaMode);
        const statusClass =
          token.status === 'unknown' && !overlaySettings.highlightUnknown
            ? 'ks-status-known'
            : token.status === 'learning' && !overlaySettings.highlightLearning
              ? 'ks-status-known'
              : `ks-status-${token.status}`;
        const leechClass =
          token.isLeech && overlaySettings.highlightAnkiLeeches ? 'ks-leech' : '';
        const selectedClass = selectedIndex === idx ? 'ks-selected' : '';
        const mweClass = token.isMwe ? 'ks-mwe' : '';

        return (
          <span
            key={idx}
            role="button"
            tabIndex={0}
            className={`ks-token ${statusClass} ${leechClass} ${selectedClass} ${mweClass}`}
            onMouseEnter={(e) => {
              onHoverToken?.(token, idx, e.currentTarget);
            }}
            onClick={(e) => {
              e.stopPropagation();
              onSelectToken(token, idx, e.currentTarget, true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectToken(token, idx, e.currentTarget, true);
              }
            }}
          >
            {renderTokenRuby(token, showFuri)}
          </span>
        );
      })}
    </span>
  );
};
