import type { AnkiSettings, CardType, ScreenshotFormat } from '../../types';
import { buildAnkiFieldPreview } from '../../core/anki';
import { escapeHtml, playBase64Audio, stopActiveBase64Audio } from './utils';
import { OVERLAY_ICONS } from './icons';

export interface CardDraft {
  word: string;
  surfaceWord: string;
  reading: string;
  meaning: string;
  sentence: string;
  translation: string;
  notes: string;
  cardType: CardType;
  sourceTitle: string;
  sourceUrl: string;
  screenshotDataUrl?: string;
  screenshotFormat?: ScreenshotFormat;
  screenshotMeta?: string;
  audioBase64?: string;
  audioMimeType?: string;
  audioDurationSec?: number;
  translating: boolean;
  capturingShot: boolean;
}

export interface CardCreatorCallbacks {
  getAnkiSettings: () => AnkiSettings;
  fetchTranslation: (
    sentence: string,
    targetWord?: string
  ) => Promise<{ translation: string; providerUsed: string }>;
  captureScreenshot: () => Promise<{
    dataUrl?: string;
    format?: ScreenshotFormat;
    meta?: string;
  }>;
  commitDraft: (draft: CardDraft) => Promise<void>;
  showToast: (msg: string) => void;
  onClose?: () => void;
}

/**
 * Migaku-style Card Creator Modal inside the overlay Shadow DOM.
 * - Isolates keyboard events so typing in inputs never triggers YouTube/Prime/Netflix hotkeys.
 * - Closes cleanly on Escape or clicking outside the modal dialog.
 * - Updates screenshots in place without losing input focus or scroll position.
 */
export class CardCreatorModal {
  private backdropEl: HTMLDivElement;
  private callbacks: CardCreatorCallbacks;
  private draft: CardDraft | null = null;
  private keyGuardActive = false;
  private saving = false;
  private playingAudio = false;
  private mousedownOnBackdrop = false;
  private translateSeq = 0;
  private previewDebounceTimer: number | null = null;
  private previouslyFocused: HTMLElement | null = null;

  constructor(backdropEl: HTMLDivElement, callbacks: CardCreatorCallbacks) {
    this.backdropEl = backdropEl;
    this.callbacks = callbacks;
  }

  public get isOpen(): boolean {
    return this.backdropEl.classList.contains('ks-open');
  }

  public get currentDraft(): CardDraft | null {
    return this.draft;
  }

  private getFocusableElements(): HTMLElement[] {
    const modal = this.backdropEl.querySelector<HTMLElement>('.ks-modal');
    if (!modal) return [];
    return Array.from(
      modal.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    ).filter((el) => el.offsetParent !== null);
  }

  private getActiveElement(): HTMLElement | null {
    const root = this.backdropEl.getRootNode();
    if (root instanceof ShadowRoot && root.activeElement instanceof HTMLElement) {
      return root.activeElement;
    }
    return document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }

  private handleModalKeyDown(e: KeyboardEvent) {
    // Never hijack Japanese IME conversion cancellation/confirmation
    if (e.isComposing || e.keyCode === 229) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      this.close();
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      void this.triggerSave();
      return;
    }

    if (e.key === 'Tab') {
      const focusables = this.getFocusableElements();
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = this.getActiveElement();

      if (e.shiftKey) {
        if (!active || active === first || !this.backdropEl.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else {
        if (!active || active === last || !this.backdropEl.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    }
  }

  private handleWindowKeyCapture = (e: KeyboardEvent) => {
    if (!this.isOpen) return;
    if (e.type === 'keydown') {
      if (e.key === 'Escape' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter') || e.key === 'Tab') {
        this.handleModalKeyDown(e);
      }
    }
    // Block streaming site global window shortcuts (Space, f, m, k, j, l, arrows) while editing a card
    e.stopPropagation();
  };

  private attachKeyGuard() {
    if (this.keyGuardActive) return;
    this.keyGuardActive = true;
    window.addEventListener('keydown', this.handleWindowKeyCapture, true);
    window.addEventListener('keyup', this.handleWindowKeyCapture, true);
    window.addEventListener('keypress', this.handleWindowKeyCapture, true);
  }

  private detachKeyGuard() {
    if (!this.keyGuardActive) return;
    this.keyGuardActive = false;
    window.removeEventListener('keydown', this.handleWindowKeyCapture, true);
    window.removeEventListener('keyup', this.handleWindowKeyCapture, true);
    window.removeEventListener('keypress', this.handleWindowKeyCapture, true);
  }

  public open(draft: CardDraft, returnFocusEl?: HTMLElement | null) {
    this.draft = draft;
    this.saving = false;
    this.translateSeq++;
    this.previouslyFocused = returnFocusEl ?? this.getActiveElement();
    const anki = this.callbacks.getAnkiSettings();
    const shortcutHint = navigator.platform?.toLowerCase().includes('mac') ? '⌘↵' : 'Ctrl+↵';
    const furiganaFormatLabel =
      anki.furiganaFormat === 'ruby_html'
        ? 'HTML Ruby'
        : anki.furiganaFormat === 'migaku_brackets'
          ? 'Migaku Brackets'
          : 'Plain Kanji';

    this.backdropEl.innerHTML = `
      <div class="ks-modal" role="dialog" aria-modal="true" aria-labelledby="ks-modal-title" tabindex="-1">
        <div class="ks-modal-header">
          <div class="ks-modal-title">
            <h2 id="ks-modal-title" class="ks-modal-heading">Card Creator</h2>
            ${anki.deckName.trim() ? `<span class="ks-badge ks-modal-badge" title="${escapeHtml(anki.deckName)}">${escapeHtml(anki.deckName)}</span>` : ''}
            ${anki.modelName.trim() ? `<span class="ks-badge common ks-modal-badge" title="${escapeHtml(anki.modelName)}">${escapeHtml(anki.modelName)}</span>` : ''}
          </div>
          <button type="button" class="ks-btn ks-btn-icon" data-modal-action="close" aria-label="Close">${OVERLAY_ICONS.close}</button>
        </div>

        <div class="ks-modal-body">
          <div class="ks-modal-editor">
            <div class="ks-field-row">
              <div class="ks-field">
                <label for="ks-draft-word">Target Word</label>
                <input id="ks-draft-word" class="ks-jp-input" type="text" data-draft-field="word" value="${escapeHtml(draft.word)}" />
              </div>
              <div class="ks-field">
                <label for="ks-draft-reading">Reading (Furigana)</label>
                <input id="ks-draft-reading" class="ks-jp-input" type="text" data-draft-field="reading" value="${escapeHtml(draft.reading)}" />
              </div>
            </div>

            <div class="ks-field-row">
              <div class="ks-field">
                <label for="ks-draft-card-type">Card Type</label>
                <select id="ks-draft-card-type" data-draft-field="cardType">
                  <option value="sentence" ${draft.cardType === 'sentence' ? 'selected' : ''}>Sentence Card</option>
                  <option value="word" ${draft.cardType === 'word' ? 'selected' : ''}>Word Card</option>
                  <option value="audio_sentence" ${draft.cardType === 'audio_sentence' ? 'selected' : ''}>Audio Sentence Card</option>
                </select>
              </div>
              <div class="ks-field">
                <label for="ks-draft-source">Source</label>
                <input id="ks-draft-source" type="text" data-draft-field="sourceTitle" value="${escapeHtml(draft.sourceTitle)}" />
              </div>
            </div>

            <div class="ks-field">
              <label for="ks-draft-sentence">Sentence</label>
              <textarea id="ks-draft-sentence" class="ks-jp-input" rows="2" data-draft-field="sentence">${escapeHtml(draft.sentence)}</textarea>
            </div>

            <div class="ks-field">
              <div class="ks-field-head">
                <div class="ks-field-label-group">
                  <label for="ks-draft-translation">Sentence Translation</label>
                  <span data-trans-status class="ks-modal-trans-status" aria-live="polite">${draft.translating ? 'Translating…' : ''}</span>
                </div>
                <button type="button" class="ks-btn ks-btn-xs" data-modal-action="retranslate"${draft.translating ? ' disabled' : ''}>${draft.translating ? 'Translating…' : 'Re-translate'}</button>
              </div>
              <textarea id="ks-draft-translation" rows="2" data-draft-field="translation" placeholder="English translation of the sentence…">${escapeHtml(draft.translation)}</textarea>
            </div>

            <div class="ks-field">
              <label for="ks-draft-meaning">Definitions</label>
              <textarea id="ks-draft-meaning" rows="2" data-draft-field="meaning">${escapeHtml(draft.meaning)}</textarea>
            </div>

            <div class="ks-field">
              <label for="ks-draft-notes">Notes (optional)</label>
              <input id="ks-draft-notes" type="text" data-draft-field="notes" value="${escapeHtml(draft.notes)}" placeholder="Grammar nuance, context, etc." />
            </div>
          </div>

          <div class="ks-modal-preview">
            <div class="ks-preview-heading">
              <span>Live Anki Field Preview</span>
              <span class="ks-preview-format">${escapeHtml(furiganaFormatLabel)}</span>
            </div>
            <div data-preview-fields class="ks-preview-list"></div>
          </div>
        </div>

        <div class="ks-modal-footer">
          <span class="ks-modal-footer-note">
            ${anki.enabled ? 'Will save to Mined Cards and export to AnkiConnect' : 'Will save to Mined Cards (enable AnkiConnect in Settings to auto-export)'}
          </span>
          <div class="ks-modal-footer-actions">
            <button type="button" class="ks-btn" data-modal-action="close">Cancel</button>
            <button type="button" class="ks-btn ks-btn-primary" data-modal-action="save" title="Save card (${shortcutHint})">
              <span>${anki.enabled ? 'Create Card & Send to Anki' : 'Create Card'}</span>
              <kbd class="ks-kbd">${shortcutHint}</kbd>
            </button>
          </div>
        </div>
      </div>
    `;

    this.backdropEl.classList.add('ks-open');
    this.attachKeyGuard();
    this.refreshPreview();
    this.bindEvents();

    window.requestAnimationFrame(() => {
      const firstInput = this.backdropEl.querySelector<HTMLElement>('#ks-draft-word');
      (firstInput ?? this.backdropEl.querySelector<HTMLElement>('.ks-modal'))?.focus();
    });
  }

  public applyAsyncTranslation(draft: CardDraft, translation: string, providerUsed: string) {
    if (this.draft !== draft || !this.isOpen) return;
    // If a manual Re-translate was triggered after opening, ignore the stale initial auto-translate
    if (draft.translating === false) return;
    draft.translating = false;
    const transInput = this.backdropEl.querySelector<HTMLTextAreaElement>('[data-draft-field="translation"]');
    const userHasEdited = Boolean(transInput && transInput.value.trim());
    const transStatus = this.backdropEl.querySelector<HTMLElement>('[data-trans-status]');

    if (!userHasEdited) {
      draft.translation = translation;
      if (transInput) {
        transInput.value = translation;
      }
      if (transStatus) {
        const label =
          providerUsed === 'convex' || providerUsed === 'kotostream_cloud'
            ? 'Auto-translated (KotoStream Cloud AI)'
            : providerUsed === 'openrouter'
              ? 'Auto-translated (OpenRouter AI)'
              : providerUsed === 'google_free'
                ? 'Auto-translated (Google Translate)'
                : 'Auto-translated';
        transStatus.textContent = translation ? label : providerUsed === 'off' ? '' : 'Unavailable';
      }
    } else if (transStatus) {
      transStatus.textContent = '';
    }

    const retranslateBtn = this.backdropEl.querySelector<HTMLButtonElement>('[data-modal-action="retranslate"]');
    if (retranslateBtn) {
      retranslateBtn.disabled = false;
      retranslateBtn.textContent = 'Re-translate';
    }
    this.refreshPreview();
  }

  public close(force = false) {
    if (this.saving && !force) return;
    if (this.previewDebounceTimer !== null) {
      clearTimeout(this.previewDebounceTimer);
      this.previewDebounceTimer = null;
    }
    const wasOpen = this.isOpen;
    stopActiveBase64Audio();
    this.playingAudio = false;
    this.detachKeyGuard();
    this.backdropEl.classList.remove('ks-open');
    this.backdropEl.innerHTML = '';
    this.draft = null;
    this.saving = false;
    if (wasOpen) {
      if (this.previouslyFocused?.isConnected) {
        this.previouslyFocused.focus();
      }
      this.previouslyFocused = null;
      this.callbacks.onClose?.();
    }
  }

  private async triggerSave() {
    const d = this.draft;
    if (!d || this.saving || !this.isOpen) return;
    this.saving = true;
    const anki = this.callbacks.getAnkiSettings();
    const shortcutHint = navigator.platform?.toLowerCase().includes('mac') ? '⌘↵' : 'Ctrl+↵';
    const saveBtn = this.backdropEl.querySelector<HTMLButtonElement>('[data-modal-action="save"]');
    const closeBtns = Array.from(
      this.backdropEl.querySelectorAll<HTMLButtonElement>('[data-modal-action="close"]')
    );
    closeBtns.forEach((b) => {
      b.disabled = true;
    });
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
    }
    try {
      await this.callbacks.commitDraft(d);
      this.close(true);
    } catch (err) {
      this.saving = false;
      closeBtns.forEach((b) => {
        if (b.isConnected) b.disabled = false;
      });
      if (saveBtn && saveBtn.isConnected) {
        saveBtn.disabled = false;
        saveBtn.innerHTML = `<span>${anki.enabled ? 'Create Card & Send to Anki' : 'Create Card'}</span><kbd class="ks-kbd">${shortcutHint}</kbd>`;
      }
      const msg = err instanceof Error ? err.message : 'Failed to save card.';
      this.callbacks.showToast(msg);
    }
  }

  private bindEvents() {
    const d = this.draft;
    if (!d) return;

    this.backdropEl
      .querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('[data-draft-field]')
      .forEach((el) => {
        el.addEventListener('input', () => {
          const field = el.dataset.draftField as keyof CardDraft;
          if (field === 'word') d.word = el.value;
          else if (field === 'reading') d.reading = el.value;
          else if (field === 'sentence') d.sentence = el.value;
          else if (field === 'translation') {
            d.translation = el.value;
            const statusEl = this.backdropEl.querySelector<HTMLElement>('[data-trans-status]');
            if (statusEl) statusEl.textContent = '';
          }
          else if (field === 'meaning') d.meaning = el.value;
          else if (field === 'notes') d.notes = el.value;
          else if (field === 'sourceTitle') d.sourceTitle = el.value;
          else if (field === 'cardType') {
            d.cardType = el.value as CardType;
            this.refreshPreview();
            return;
          }
          this.schedulePreviewRefresh();
        });
      });

    this.backdropEl.onmousedown = (e) => {
      this.mousedownOnBackdrop = e.target === this.backdropEl;
    };

    this.backdropEl.onclick = async (e) => {
      e.stopPropagation();

      // Only close when both mousedown and click originated on the dim backdrop (prevents closing after drag-selecting text)
      const clickedBackdrop = this.mousedownOnBackdrop && e.target === this.backdropEl;
      this.mousedownOnBackdrop = false;
      if (clickedBackdrop) {
        this.close();
        return;
      }

      const target = (e.target as HTMLElement).closest<HTMLElement>('[data-modal-action]');
      if (!target) return;

      const action = target.dataset.modalAction;
      if (action === 'close') {
        this.close();
      } else if (action === 'play-audio' && d.audioBase64) {
        const playBtn = target as HTMLButtonElement;
        const durationLabel = d.audioDurationSec ? ` (${d.audioDurationSec}s)` : '';
        if (this.playingAudio) {
          stopActiveBase64Audio();
          this.playingAudio = false;
          playBtn.innerHTML = `${OVERLAY_ICONS.play} Play${durationLabel}`;
          playBtn.setAttribute('aria-pressed', 'false');
          return;
        }
        this.playingAudio = true;
        playBtn.innerHTML = `${OVERLAY_ICONS.stop} Stop`;
        playBtn.setAttribute('aria-pressed', 'true');
        await playBase64Audio(d.audioBase64, d.audioMimeType, () => {
          this.playingAudio = false;
          const activeBtn = this.backdropEl.querySelector<HTMLButtonElement>('[data-modal-action="play-audio"]');
          if (activeBtn && activeBtn.isConnected) {
            activeBtn.innerHTML = `${OVERLAY_ICONS.play} Play${durationLabel}`;
            activeBtn.setAttribute('aria-pressed', 'false');
          }
        });
      } else if (action === 'retranslate') {
        const btn = target as HTMLButtonElement;
        if (btn.disabled) return;
        const statusEl = this.backdropEl.querySelector<HTMLElement>('[data-trans-status]');
        if (!d.sentence.trim()) {
          if (statusEl) statusEl.textContent = 'Enter a sentence first';
          return;
        }
        const seq = ++this.translateSeq;
        d.translating = false; // Supersede any initial auto-translate in flight
        btn.disabled = true;
        btn.textContent = 'Translating…';
        if (statusEl) statusEl.textContent = 'Translating…';
        try {
          const transRes = await this.callbacks.fetchTranslation(d.sentence, d.word);
          if (this.draft !== d || !this.isOpen || seq !== this.translateSeq) return;
          d.translation = transRes.translation;
          const transInput = this.backdropEl.querySelector<HTMLTextAreaElement>('[data-draft-field="translation"]');
          if (transInput) transInput.value = transRes.translation;
          if (statusEl) {
            const label =
              transRes.providerUsed === 'openrouter'
                ? 'Updated (OpenRouter AI)'
                : transRes.providerUsed === 'google_free'
                  ? 'Updated (Google Translate)'
                  : 'Updated';
            statusEl.textContent = transRes.translation ? label : 'Unavailable';
          }
          this.refreshPreview();
        } catch {
          if (seq === this.translateSeq && statusEl) statusEl.textContent = 'Translation failed';
        } finally {
          if (seq === this.translateSeq && btn.isConnected) {
            btn.disabled = false;
            btn.textContent = 'Re-translate';
          }
        }
      } else if (action === 'retake-shot') {
        if (d.capturingShot) return;
        d.capturingShot = true;
        this.refreshPreview();
        try {
          const shot = await this.callbacks.captureScreenshot();
          if (this.draft !== d || !this.isOpen) return;
          d.capturingShot = false;
          if (shot.dataUrl) {
            d.screenshotDataUrl = shot.dataUrl;
            d.screenshotFormat = shot.format;
            d.screenshotMeta = shot.meta;
          } else {
            this.callbacks.showToast('Could not capture video frame — keeping previous screenshot.');
          }
          this.refreshPreview();
        } catch {
          if (this.draft === d) {
            d.capturingShot = false;
            this.refreshPreview();
          }
          this.callbacks.showToast('Screenshot capture failed.');
        }
      } else if (action === 'remove-shot') {
        d.screenshotDataUrl = undefined;
        d.screenshotMeta = 'Screenshot removed';
        this.refreshPreview();
      } else if (action === 'save') {
        await this.triggerSave();
      }
    };
  }

  private schedulePreviewRefresh() {
    if (this.previewDebounceTimer !== null) {
      clearTimeout(this.previewDebounceTimer);
    }
    this.previewDebounceTimer = window.setTimeout(() => {
      this.previewDebounceTimer = null;
      this.refreshPreview();
    }, 80);
  }

  public refreshPreview() {
    if (this.previewDebounceTimer !== null) {
      clearTimeout(this.previewDebounceTimer);
      this.previewDebounceTimer = null;
    }
    const d = this.draft;
    if (!d) return;
    const container = this.backdropEl.querySelector<HTMLElement>('[data-preview-fields]');
    if (!container) return;

    const activeEl = this.getActiveElement();
    const activePreviewAction =
      activeEl && container.contains(activeEl) ? activeEl.dataset.modalAction ?? null : null;

    const anki = this.callbacks.getAnkiSettings();
    const previewFields = buildAnkiFieldPreview(
      {
        word: d.word,
        surfaceWord: d.surfaceWord,
        reading: d.reading,
        meaning: d.meaning,
        sentence: d.sentence,
        translation: d.translation,
        notes: d.notes,
        cardType: d.cardType,
        sourceTitle: d.sourceTitle,
        sourceUrl: d.sourceUrl,
        screenshotDataUrl: d.screenshotDataUrl,
        audioBase64: d.audioBase64,
      },
      anki
    );

    const durationLabel = d.audioDurationSec ? ` (${d.audioDurationSec}s)` : '';
    const shotControlsHtml = `
      <div class="ks-shot-bar ks-preview-media-bar">
        <span data-shot-meta>${escapeHtml(d.screenshotMeta || 'Clean video frame')}</span>
        <div class="ks-shot-actions">
          <button type="button" class="ks-btn ks-btn-xs" data-modal-action="retake-shot"${d.capturingShot ? ' disabled' : ''}>${d.capturingShot ? 'Capturing…' : d.screenshotDataUrl ? 'Retake' : 'Capture'}</button>
          ${d.screenshotDataUrl ? `<button type="button" class="ks-btn ks-btn-xs" data-modal-action="remove-shot"${d.capturingShot ? ' disabled' : ''}>Remove</button>` : ''}
        </div>
      </div>`;

    const audioControlsHtml = d.audioBase64
      ? `<div class="ks-preview-audio-row">
           <span class="ks-preview-audio-meta">${d.audioDurationSec ? `${d.audioDurationSec}s WAV · 48 kHz stereo` : 'WAV sentence clip'}</span>
           <button type="button" class="ks-btn ks-btn-xs ks-btn-subtle-accent" data-modal-action="play-audio" aria-pressed="${this.playingAudio ? 'true' : 'false'}">${this.playingAudio ? `${OVERLAY_ICONS.stop} Stop` : `${OVERLAY_ICONS.play} Play${durationLabel}`}</button>
         </div>`
      : '';

    const renderedAnyImage = previewFields.some((f) => f.hasImage);
    const renderedAnyAudio = previewFields.some((f) => f.hasAudio);

    const blocks: string[] = [];

    if (previewFields.length === 0) {
      blocks.push(`<div class="ks-audio-hint">No Anki fields mapped yet. Configure Field Mapping in Settings.</div>`);
    } else {
      for (const f of previewFields) {
        blocks.push(`
          <div class="ks-preview-field">
            <div class="ks-preview-label">${escapeHtml(f.fieldName)}</div>
            <div class="ks-preview-val">${f.html}</div>
            ${f.hasImage && anki.includeScreenshot ? shotControlsHtml : ''}
            ${f.hasAudio && anki.includeAudio ? audioControlsHtml : ''}
          </div>`);
      }
    }

    if (anki.includeScreenshot && !renderedAnyImage) {
      blocks.push(
        d.screenshotDataUrl
          ? `
        <div class="ks-preview-field">
          <div class="ks-preview-label">${escapeHtml(anki.fieldMapping.image || 'Screenshot')}</div>
          <img class="ks-preview-img" src="${escapeHtml(d.screenshotDataUrl)}" alt="Video screenshot" />
          <div class="ks-audio-hint">Map an Image field in Settings to export this screenshot.</div>
          ${shotControlsHtml}
        </div>`
          : `
        <div class="ks-preview-field">
          <div class="ks-preview-label">${escapeHtml(anki.fieldMapping.image || 'Screenshot')}</div>
          <div class="ks-shot-empty" data-shot-empty>No screenshot captured</div>
          ${shotControlsHtml}
        </div>`
      );
    }

    if (anki.includeAudio && !renderedAnyAudio) {
      blocks.push(
        d.audioBase64
          ? `<div class="ks-preview-field">
               <div class="ks-preview-label">${escapeHtml(anki.fieldMapping.sentenceAudio || 'Sentence Audio')}</div>
               ${audioControlsHtml}
             </div>`
          : `<div class="ks-preview-field">
               <div class="ks-preview-label">${escapeHtml(anki.fieldMapping.sentenceAudio || 'Sentence Audio')}</div>
               <div class="ks-audio-hint">Open the KotoStream popup and load subtitles (or click “Enable Sentence Audio”) to buffer tab audio for mining.</div>
             </div>`
      );
    }

    container.innerHTML = blocks.join('');

    if (activePreviewAction) {
      const targetBtn =
        container.querySelector<HTMLElement>(`[data-modal-action="${activePreviewAction}"]:not([disabled])`) ??
        container.querySelector<HTMLElement>('[data-modal-action="retake-shot"]:not([disabled])') ??
        this.backdropEl.querySelector<HTMLElement>('.ks-modal');
      targetBtn?.focus();
    }
  }
}
