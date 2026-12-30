import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type MinedCard,
  type SavedSubtitleTrack,
  type VocabEntry,
} from '../types';
import {
  getMinedCards,
  getSettings,
  getSubtitleLibrary,
  getVocabMap,
  syncCloudAnkiSettings,
} from '../core/storage';
import { SubtitlesTab } from './components/SubtitlesTab';
import { VocabTab } from './components/VocabTab';
import { SettingsTab } from './components/SettingsTab';
import { PlaygroundTab } from './components/PlaygroundTab';
import { BookIcon, BrandMark, CloseIcon, SlidersIcon, SparklesIcon, SubtitlesIcon } from '../components/Icons';

type DashboardTab = 'subtitles' | 'vocab' | 'settings' | 'playground';
const TAB_ORDER: DashboardTab[] = ['subtitles', 'vocab', 'settings', 'playground'];
const TAB_LABELS: Record<DashboardTab, string> = {
  subtitles: 'Subtitles',
  vocab: 'Vocab & Cards',
  settings: 'Settings & Anki',
  playground: 'Playground',
};

function parseTabFromHash(): DashboardTab {
  const hash = window.location.hash.replace('#', '');
  if (hash === 'vocab' || hash === 'subtitles' || hash === 'settings' || hash === 'playground') {
    return hash;
  }
  return 'subtitles';
}

export const Dashboard: React.FC = () => {
  const [tab, setTabState] = useState<DashboardTab>(parseTabFromHash);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [subtitlesLoaded, setSubtitlesLoaded] = useState(false);
  const [vocabLoaded, setVocabLoaded] = useState(false);
  const [cardsLoaded, setCardsLoaded] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [pendingTab, setPendingTab] = useState<DashboardTab | null>(null);
  const [vocabMap, setVocabMap] = useState<Record<string, VocabEntry>>({});
  const [cards, setCards] = useState<MinedCard[]>([]);
  const [subtitleLibrary, setSubtitleLibrary] = useState<SavedSubtitleTrack[]>([]);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Partial<Record<DashboardTab, HTMLButtonElement | null>>>({});
  const unsavedStayBtnRef = useRef<HTMLButtonElement | null>(null);

  const commitTabChange = useCallback((next: DashboardTab) => {
    setPendingTab(null);
    setSettingsDirty(false);
    setTabState(next);
    if (window.location.hash !== `#${next}`) {
      window.location.hash = next;
    }
  }, []);

  const selectTab = useCallback(
    (next: DashboardTab) => {
      if (next === tab) return;
      if (tab === 'settings' && settingsDirty) {
        setPendingTab(next);
        return;
      }
      commitTabChange(next);
    },
    [tab, settingsDirty, commitTabChange]
  );

  const handleTabKeyDown = (e: React.KeyboardEvent, current: DashboardTab) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const idx = TAB_ORDER.indexOf(current);
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? TAB_ORDER.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + TAB_ORDER.length) % TAB_ORDER.length;
    const nextTab = TAB_ORDER[nextIdx];
    const blockedByDirty = tab === 'settings' && settingsDirty && nextTab !== 'settings';
    selectTab(nextTab);
    if (!blockedByDirty) {
      tabRefs.current[nextTab]?.focus();
    }
  };

  useEffect(() => {
    const onHashChange = () => {
      setPendingTab(null);
      setSettingsDirty(false);
      setTabState(parseTabFromHash());
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    if (!settingsDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [settingsDirty]);

  useEffect(() => {
    if (pendingTab) {
      unsavedStayBtnRef.current?.focus();
    }
  }, [pendingTab]);

  const dismissNotice = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setBanner(null);
  }, []);

  const showNotice = useCallback((type: 'success' | 'error', text: string) => {
    setBanner({ type, text });
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(
      () => {
        setBanner(null);
        noticeTimerRef.current = null;
      },
      type === 'error' ? 9000 : 4500
    );
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const loadSettings = useCallback(async () => {
    const s = await getSettings();
    setSettings(s);
    setSettingsLoaded(true);
    // Pull cloud-synced Anki settings if present (keeps Chrome extension & VN client in sync)
    const synced = await syncCloudAnkiSettings();
    if (synced) {
      setSettings(synced);
    }
  }, []);

  const loadSubtitles = useCallback(async () => {
    const lib = await getSubtitleLibrary();
    setSubtitleLibrary(lib);
    setSubtitlesLoaded(true);
  }, []);

  const loadVocab = useCallback(async () => {
    const v = await getVocabMap();
    setVocabMap(v);
    setVocabLoaded(true);
  }, []);

  const loadCards = useCallback(async () => {
    const c = await getMinedCards();
    setCards(c);
    setCardsLoaded(true);
  }, []);

  const reloadAll = useCallback(async () => {
    await Promise.all([
      loadSettings(),
      loadSubtitles(),
      loadVocab(),
      loadCards(),
    ]);
  }, [loadSettings, loadSubtitles, loadVocab, loadCards]);

  useEffect(() => {
    void reloadAll();
  }, [reloadAll]);

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName !== 'local') return;
      if (changes.kotostream_settings) {
        void loadSettings();
      }
      if (changes.kotostream_subtitle_library) {
        void loadSubtitles();
      }
      if (changes.kotostream_convex_auth) {
        const prevToken = (changes.kotostream_convex_auth.oldValue as { sessionToken?: string } | undefined)
          ?.sessionToken;
        const nextToken = (changes.kotostream_convex_auth.newValue as { sessionToken?: string } | undefined)
          ?.sessionToken;
        if (prevToken !== nextToken) {
          void loadVocab();
          void loadCards();
        }
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, [loadSettings, loadSubtitles, loadVocab, loadCards]);

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return;
    const onMessage = (message: { type?: string }) => {
      if (message?.type === 'VOCAB_UPDATED') {
        void loadVocab();
      } else if (message?.type === 'CARDS_UPDATED') {
        void loadCards();
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => chrome.runtime.onMessage.removeListener(onMessage);
  }, [loadVocab, loadCards]);

  const activeTabReady =
    tab === 'settings'
      ? settingsLoaded
      : tab === 'subtitles'
        ? settingsLoaded && subtitlesLoaded
        : tab === 'playground'
          ? settingsLoaded && vocabLoaded
          : settingsLoaded && vocabLoaded && cardsLoaded;

  return (
    <div className="layout">
      <header className="topbar">
        <div className="brand">
          <div className="logo"><BrandMark size={24} /></div>
          <div>
            <h1>KotoStream</h1>
            <p>Japanese Immersion · AI Subtitles &amp; Anki Mining for Prime Video, YouTube &amp; Netflix</p>
          </div>
        </div>

        <nav className="tabs" role="tablist" aria-label="Dashboard sections">
          <button
            ref={(el) => { tabRefs.current.subtitles = el; }}
            id="ks-tab-subtitles"
            type="button"
            role="tab"
            tabIndex={tab === 'subtitles' ? 0 : -1}
            aria-selected={tab === 'subtitles'}
            aria-controls="ks-panel-subtitles"
            className={`tab-btn ${tab === 'subtitles' ? 'active' : ''}`}
            onClick={() => selectTab('subtitles')}
            onKeyDown={(e) => handleTabKeyDown(e, 'subtitles')}
          >
            <SubtitlesIcon size={14} />
            <span>Subtitles</span>
            {subtitlesLoaded && (
              <span
                className="tab-count"
                title={`${subtitleLibrary.length} saved subtitle track${subtitleLibrary.length === 1 ? '' : 's'}`}
              >
                <span aria-hidden="true">{subtitleLibrary.length}</span>
                <span className="sr-only">
                  {' '}({subtitleLibrary.length} saved subtitle track{subtitleLibrary.length === 1 ? '' : 's'})
                </span>
              </span>
            )}
          </button>
          <button
            ref={(el) => { tabRefs.current.vocab = el; }}
            id="ks-tab-vocab"
            type="button"
            role="tab"
            tabIndex={tab === 'vocab' ? 0 : -1}
            aria-selected={tab === 'vocab'}
            aria-controls="ks-panel-vocab"
            className={`tab-btn ${tab === 'vocab' ? 'active' : ''}`}
            onClick={() => selectTab('vocab')}
            onKeyDown={(e) => handleTabKeyDown(e, 'vocab')}
          >
            <BookIcon size={14} />
            <span>Vocab &amp; Cards</span>
            {cardsLoaded && vocabLoaded && (
              <span
                className="tab-count"
                title={`${cards.length} mined card${cards.length === 1 ? '' : 's'} · ${Object.keys(vocabMap).length.toLocaleString()} tracked words`}
              >
                <span aria-hidden="true">{cards.length}</span>
                <span className="sr-only">
                  {' '}({cards.length} mined card{cards.length === 1 ? '' : 's'})
                </span>
              </span>
            )}
          </button>
          <button
            ref={(el) => { tabRefs.current.settings = el; }}
            id="ks-tab-settings"
            type="button"
            role="tab"
            tabIndex={tab === 'settings' ? 0 : -1}
            aria-selected={tab === 'settings'}
            aria-controls="ks-panel-settings"
            className={`tab-btn ${tab === 'settings' ? 'active' : ''}`}
            onClick={() => selectTab('settings')}
            onKeyDown={(e) => handleTabKeyDown(e, 'settings')}
          >
            <SlidersIcon size={14} />
            <span>Settings &amp; Anki</span>
            {settingsDirty && <span className="tab-dirty-dot" title="Unsaved changes" aria-label="Unsaved changes" />}
          </button>
          <button
            ref={(el) => { tabRefs.current.playground = el; }}
            id="ks-tab-playground"
            type="button"
            role="tab"
            tabIndex={tab === 'playground' ? 0 : -1}
            aria-selected={tab === 'playground'}
            aria-controls="ks-panel-playground"
            className={`tab-btn ${tab === 'playground' ? 'active' : ''}`}
            onClick={() => selectTab('playground')}
            onKeyDown={(e) => handleTabKeyDown(e, 'playground')}
          >
            <SparklesIcon size={14} />
            <span>Playground</span>
          </button>
        </nav>
      </header>

      {pendingTab && (
        <div className="unsaved-guard-bar" role="alert">
          <span>
            You have unsaved Settings changes. Discard them and switch to <strong>{TAB_LABELS[pendingTab]}</strong>?
          </span>
          <div className="row tight">
            <button
              ref={unsavedStayBtnRef}
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setPendingTab(null);
                tabRefs.current.settings?.focus();
              }}
            >
              Stay on Settings
            </button>
            <button type="button" className="btn btn-sm btn-danger" onClick={() => commitTabChange(pendingTab)}>
              Discard &amp; Switch
            </button>
          </div>
        </div>
      )}

      <main>
        <div id={`ks-panel-${tab}`} role="tabpanel" aria-labelledby={`ks-tab-${tab}`}>
        {!activeTabReady ? (
          <div className="dashboard-skeleton" aria-busy="true" aria-label="Loading dashboard">
            <div className="dash-skel-panel short" />
            <div className="dash-skel-panel" />
          </div>
        ) : (
          <>
            {tab === 'subtitles' && (
              <SubtitlesTab
                settings={settings}
                subtitleLibrary={subtitleLibrary}
                onReload={reloadAll}
                onNotice={showNotice}
                onJimakuKeySaved={(apiKey) =>
                  setSettings((s) => ({ ...s, subtitles: { ...s.subtitles, jimakuApiKey: apiKey } }))
                }
              />
            )}

            {tab === 'vocab' && (
              <VocabTab
                settings={settings}
                cards={cards}
                vocabMap={vocabMap}
                onReload={reloadAll}
                onNotice={showNotice}
              />
            )}

            {tab === 'settings' && (
              <SettingsTab
                savedSettings={settings}
                onSettingsSaved={(next) => {
                  setSettings(next);
                  setPendingTab(null);
                }}
                onDirtyChange={(dirty) => {
                  setSettingsDirty(dirty);
                  if (!dirty) setPendingTab(null);
                }}
                onNotice={showNotice}
              />
            )}

            {tab === 'playground' && (
              <PlaygroundTab
                settings={settings}
                vocabMap={vocabMap}
                onReload={reloadAll}
                onNotice={showNotice}
              />
            )}
          </>
        )}
        </div>
      </main>

      {banner && (
        <div
          className={`toast-banner ${banner.type}`}
          role={banner.type === 'error' ? 'alert' : 'status'}
          aria-live={banner.type === 'error' ? 'assertive' : 'polite'}
        >
          <span className="toast-banner-text">{banner.text}</span>
          <button
            type="button"
            className="toast-close-btn"
            onClick={dismissNotice}
            aria-label="Dismiss notification"
          >
            <CloseIcon size={13} />
          </button>
        </div>
      )}
    </div>
  );
};
