import React, { useEffect, useImperativeHandle, useRef } from 'react';
import type { AnkiSettings, ScreenshotFormat } from '../../types';
import {
  CardCreatorModal,
  type CardCreatorCallbacks,
  type CardDraft,
} from '../../content/overlay/CardCreatorModal';

export interface VnCardCreatorHandle {
  open: (draft: CardDraft) => void;
  applyAsyncTranslation: (draft: CardDraft, translation: string, providerUsed: string) => void;
  close: () => void;
  isOpen: () => boolean;
}

interface VnCardCreatorHostProps {
  getAnkiSettings: () => AnkiSettings;
  fetchTranslation: CardCreatorCallbacks['fetchTranslation'];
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
 * Mounts KotoStream's exact Migaku-style `CardCreatorModal` inside the VN desktop client
 * so card creation, Anki field preview, audio replay, and screenshot recapture match 1:1.
 */
export const VnCardCreatorHost = React.forwardRef<VnCardCreatorHandle, VnCardCreatorHostProps>(
  (
    { getAnkiSettings, fetchTranslation, captureScreenshot, commitDraft, showToast, onClose },
    ref
  ) => {
    const backdropRef = useRef<HTMLDivElement>(null);
    const modalRef = useRef<CardCreatorModal | null>(null);
    const callbacksRef = useRef({
      getAnkiSettings,
      fetchTranslation,
      captureScreenshot,
      commitDraft,
      showToast,
      onClose,
    });

    callbacksRef.current = {
      getAnkiSettings,
      fetchTranslation,
      captureScreenshot,
      commitDraft,
      showToast,
      onClose,
    };

    useEffect(() => {
      if (!backdropRef.current) return;
      modalRef.current = new CardCreatorModal(backdropRef.current, {
        getAnkiSettings: () => callbacksRef.current.getAnkiSettings(),
        fetchTranslation: (sentence, targetWord) =>
          callbacksRef.current.fetchTranslation(sentence, targetWord),
        captureScreenshot: () => callbacksRef.current.captureScreenshot(),
        commitDraft: (draft) => callbacksRef.current.commitDraft(draft),
        showToast: (msg) => callbacksRef.current.showToast(msg),
        onClose: () => callbacksRef.current.onClose?.(),
      });
      return () => {
        modalRef.current?.close();
        modalRef.current = null;
      };
    }, []);

    useImperativeHandle(ref, () => ({
      open: (draft) => modalRef.current?.open(draft),
      applyAsyncTranslation: (draft, translation, providerUsed) =>
        modalRef.current?.applyAsyncTranslation(draft, translation, providerUsed),
      close: () => modalRef.current?.close(),
      isOpen: () => modalRef.current?.isOpen ?? false,
    }));

    return <div ref={backdropRef} className="ks-modal-backdrop vn-modal-backdrop-fix" />;
  }
);

VnCardCreatorHost.displayName = 'VnCardCreatorHost';
