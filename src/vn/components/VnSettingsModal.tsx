import React, { useEffect, useState } from 'react';
import type { AppSettings, YomitanDictMeta } from '../../types';
import {
  getAnkiDecks,
  getAnkiModelFields,
  getAnkiModels,
  testAnkiConnection,
} from '../../core/anki';
import { syncFromAnki } from '../../core/anki-sync';
import type { StoredConvexAuth } from '../../core/convex-auth';
import { AccountSection } from '../../dashboard/components/AccountSection';
import { parseMigakuExport } from '../../core/migaku-import';
import {
  bulkImportVocabEntries,
  getVocabMap,
  mergeVocabAnkiMetadata,
  saveSettings,
} from '../../core/storage';
import { deleteYomitanDict, importYomitanZip, listYomitanDicts } from '../../core/yomitan-dict';
import {
  captureVnScreenshot,
  getAudioSources,
  getWindowCaptureStatus,
  isTauriRuntime,
  startWindowCapture,
  stopWindowCapture,
  type AudioCaptureStatus,
  type AudioSourceInfo,
  type WindowCaptureStatus,
} from '../tauri-bridge';
import { saveVnConfig, type VnClientConfig } from '../vn-services';

interface VnSettingsModalProps {
  open: boolean;
  settings: AppSettings;
  vnConfig: VnClientConfig;
  audioStatus: AudioCaptureStatus;
  onSettingsChanged: (next: AppSettings) => void;
  onVnConfigChanged: (next: VnClientConfig) => void;
  onReconnectWs: (url: string) => void;
  onToggleAudioCapture: (running: boolean, source: string) => void;
  onVocabReload: () => Promise<void>;
  onAuthChange: (auth: StoredConvexAuth | null) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}

type SettingsTab = 'vn' | 'anki' | 'cloud';

const GAME_PRESETS = ['魔法使いの夜', '月姫 -A piece of blue glass moon-', 'Fate/stay night', 'Steins;Gate'];

export const VnSettingsModal: React.FC<VnSettingsModalProps> = ({
  open,
  settings,
  vnConfig,
  audioStatus,
  onSettingsChanged,
  onVnConfigChanged,
  onReconnectWs,
  onToggleAudioCapture,
  onVocabReload,
  onAuthChange,
  onClose,
  onToast,
}) => {
  const [tab, setTab] = useState<SettingsTab>('vn');
  const [draftSettings, setDraftSettings] = useState<AppSettings>(settings);
  const [draftVn, setDraftVn] = useState<VnClientConfig>(vnConfig);

  const [audioSources, setAudioSources] = useState<AudioSourceInfo[]>([]);
  const [captureStatus, setCaptureStatus] = useState<WindowCaptureStatus>({
    active: false,
    nodeId: null,
    gameTitle: null,
    hasRestoreToken: false,
  });
  const [testShotUrl, setTestShotUrl] = useState<string>('');
  const [testShotMeta, setTestShotMeta] = useState<string>('');

  const [ankiStatus, setAnkiStatus] = useState<string>('');
  const [decks, setDecks] = useState<string[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [modelFields, setModelFields] = useState<string[]>([]);

  const [yomitanDicts, setYomitanDicts] = useState<YomitanDictMeta[]>([]);
  const [yomitanBusy, setYomitanBusy] = useState(false);

  const tauri = isTauriRuntime();

  useEffect(() => {
    if (!open) return;
    setDraftSettings(settings);
    setDraftVn(vnConfig);
    void listYomitanDicts().then(setYomitanDicts).catch(() => {});
    if (tauri) {
      void getAudioSources().then(setAudioSources).catch(() => {});
      void getWindowCaptureStatus(vnConfig.gameTitle).then(setCaptureStatus).catch(() => {});
    }
  }, [open, settings, vnConfig, tauri]);

  if (!open) return null;

  const handleSaveAll = async () => {
    await saveSettings(draftSettings);
    await saveVnConfig(draftVn);
    onSettingsChanged(draftSettings);
    onVnConfigChanged(draftVn);
    if (draftVn.wsUrl !== vnConfig.wsUrl) {
      onReconnectWs(draftVn.wsUrl);
    }
    onToast('Saved VN & KotoStream settings');
    onClose();
  };

  const handleTestAnki = async () => {
    setAnkiStatus('Connecting…');
    try {
      const ver = await testAnkiConnection(draftSettings.anki.url);
      const [deckList, modelList] = await Promise.all([
        getAnkiDecks(draftSettings.anki.url),
        getAnkiModels(draftSettings.anki.url),
      ]);
      setDecks(deckList);
      setModels(modelList);
      if (draftSettings.anki.modelName) {
        const fields = await getAnkiModelFields(
          draftSettings.anki.modelName,
          draftSettings.anki.url
        ).catch(() => []);
        setModelFields(fields);
      }
      setAnkiStatus(`Connected (AnkiConnect v${ver}) · ${deckList.length} decks`);
    } catch (err) {
      setAnkiStatus(`Connection failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSyncAnki = async () => {
    setAnkiStatus('Syncing maturity & leeches from Anki…');
    try {
      const currentMap = await getVocabMap();
      const { updates, summary } = await syncFromAnki(draftSettings.anki, currentMap);
      if (updates.length > 0) {
        await mergeVocabAnkiMetadata(updates);
      }
      await onVocabReload();
      setAnkiStatus(
        `Synced ${summary.cardsScanned} cards · +${summary.graduatedKnown} Known · ${summary.leechesDetected} Leeches`
      );
    } catch (err) {
      setAnkiStatus(`Sync failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePickCaptureWindow = async () => {
    try {
      const next = await startWindowCapture(draftVn.gameTitle, true);
      setCaptureStatus(next);
      onToast(`Connected PipeWire game window capture (Node #${next.nodeId})`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopCaptureWindow = async () => {
    await stopWindowCapture();
    setCaptureStatus(await getWindowCaptureStatus(draftVn.gameTitle));
    onToast('Stopped game window capture stream');
  };

  const handleTestScreenshot = async () => {
    try {
      const shot = await captureVnScreenshot(
        draftVn.gameTitle,
        draftSettings.anki.screenshotMaxHeight,
        draftSettings.anki.screenshotFormat
      );
      setCaptureStatus(await getWindowCaptureStatus(draftVn.gameTitle));
      setTestShotUrl(shot.dataUrl);
      setTestShotMeta(shot.meta);
    } catch (err) {
      onToast(`Screenshot failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleYomitanFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setYomitanBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const meta = await importYomitanZip(bytes);
      setYomitanDicts(await listYomitanDicts());
      onToast(`Imported Yomitan dict "${meta.title}" (${meta.entryCount.toLocaleString()} entries)`);
    } catch (err) {
      onToast(`Yomitan import failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setYomitanBusy(false);
      e.target.value = '';
    }
  };

  const handleMigakuImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseMigakuExport(text, { fileName: file.name });
      if (parsed.error) {
        onToast(parsed.error);
        return;
      }
      const res = await bulkImportVocabEntries(
        parsed.entries.map((item) => ({
          word: item.word,
          status: item.status,
          reading: item.reading,
        }))
      );
      await onVocabReload();
      onToast(`Imported ${res.added + res.updated} vocab words`);
    } catch (err) {
      onToast(`Vocab import failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  };

  return (
    <div className="vn-settings-backdrop" onClick={onClose}>
      <div className="vn-settings-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="vn-settings-header">
          <div>
            <h2>KotoStream VN Settings</h2>
            <p>Configure texthooker hooks, PipeWire voice buffer, screenshots, AnkiConnect &amp; Cloud sync.</p>
          </div>
          <button type="button" className="vn-icon-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="vn-settings-tabs">
          <button
            type="button"
            className={`vn-tab-btn ${tab === 'vn' ? 'active' : ''}`}
            onClick={() => setTab('vn')}
          >
            VN &amp; Capture
          </button>
          <button
            type="button"
            className={`vn-tab-btn ${tab === 'anki' ? 'active' : ''}`}
            onClick={() => setTab('anki')}
          >
            AnkiConnect
          </button>
          <button
            type="button"
            className={`vn-tab-btn ${tab === 'cloud' ? 'active' : ''}`}
            onClick={() => setTab('cloud')}
          >
            Translation, Dicts &amp; Cloud
          </button>
        </div>

        <div className="vn-settings-body">
          {tab === 'vn' && (
            <div className="vn-form-grid">
              <div className="vn-field">
                <label>Current Visual Novel Title (Anki Source)</label>
                <input
                  type="text"
                  value={draftVn.gameTitle}
                  onChange={(e) => setDraftVn({ ...draftVn, gameTitle: e.target.value })}
                />
                <div className="vn-chip-row">
                  {GAME_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className="vn-chip"
                      onClick={() => setDraftVn({ ...draftVn, gameTitle: preset })}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div className="vn-field">
                <label>Texthooker WebSocket URL (Agent / Textractor / LunaTranslator)</label>
                <div className="vn-row-inline">
                  <input
                    type="text"
                    value={draftVn.wsUrl}
                    onChange={(e) => setDraftVn({ ...draftVn, wsUrl: e.target.value })}
                    placeholder="ws://127.0.0.1:6677"
                  />
                  <button
                    type="button"
                    className="vn-btn vn-btn-secondary"
                    onClick={() => onReconnectWs(draftVn.wsUrl)}
                  >
                    Reconnect
                  </button>
                </div>
              </div>

              <div className="vn-checkbox-row">
                <label>
                  <input
                    type="checkbox"
                    checked={draftVn.nvlPrefixDiff}
                    onChange={(e) => setDraftVn({ ...draftVn, nvlPrefixDiff: e.target.checked })}
                  />
                  <span>NVL Prefix Diffing (recommended for 魔法使いの夜 full-screen pages)</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={draftVn.splitSentenceOnMine}
                    onChange={(e) =>
                      setDraftVn({ ...draftVn, splitSentenceOnMine: e.target.checked })
                    }
                  />
                  <span>Split multi-sentence NVL paragraphs to mine only the clicked sentence</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={draftVn.clipboardWatch}
                    onChange={(e) => setDraftVn({ ...draftVn, clipboardWatch: e.target.checked })}
                  />
                  <span>Monitor system clipboard for Japanese lines (Textractor / OCR fallback)</span>
                </label>
              </div>

              <hr className="vn-divider" />

              <div className="vn-field">
                <label>
                  Voice Audio Ring Buffer (48 kHz Stereo PipeWire) —{' '}
                  <strong>
                    {audioStatus.running
                      ? `Recording (${audioStatus.bufferedSecs.toFixed(1)}s buffered)`
                      : 'Stopped'}
                  </strong>
                </label>
                <div className="vn-row-inline">
                  <select
                    value={draftVn.audioSource}
                    onChange={(e) => setDraftVn({ ...draftVn, audioSource: e.target.value })}
                  >
                    {audioSources.length === 0 && (
                      <option value="auto">Default Desktop Audio (Auto Monitor)</option>
                    )}
                    {audioSources.map((src) => (
                      <option key={src.id} value={src.id}>
                        {src.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="vn-btn vn-btn-secondary"
                    disabled={!tauri}
                    onClick={() => onToggleAudioCapture(!audioStatus.running, draftVn.audioSource)}
                  >
                    {audioStatus.running ? 'Stop Buffer' : 'Start Buffer'}
                  </button>
                </div>
                {audioStatus.lastError && (
                  <div className="vn-error-note">{audioStatus.lastError}</div>
                )}
              </div>

              <div className="vn-field">
                <label>
                  Game Window Screenshot Capture (Generic Linux XDG Portal + PipeWire) —{' '}
                  <strong>
                    {captureStatus.active
                      ? `Connected (Node #${captureStatus.nodeId})`
                      : captureStatus.hasRestoreToken
                        ? 'Saved token ready (auto-connects)'
                        : 'Auto-connects on game launch or first mine'}
                  </strong>
                </label>
                <div className="vn-row-inline">
                  <button
                    type="button"
                    className="vn-btn vn-btn-secondary"
                    disabled={!tauri}
                    onClick={handlePickCaptureWindow}
                  >
                    {captureStatus.active ? 'Switch Game Window' : 'Select Game Window'}
                  </button>
                  <button
                    type="button"
                    className="vn-btn vn-btn-secondary"
                    disabled={!tauri}
                    onClick={handleTestScreenshot}
                  >
                    Test Shot
                  </button>
                  {captureStatus.active && (
                    <button
                      type="button"
                      className="vn-btn vn-btn-ghost"
                      onClick={handleStopCaptureWindow}
                    >
                      Disconnect
                    </button>
                  )}
                </div>
                <div className="vn-info-note">
                  Captures only the visual novel&apos;s own framebuffer directly via PipeWire—your
                  KotoStream overlay and mouse cursor never appear in screenshots.
                </div>
                {testShotUrl && (
                  <div className="vn-shot-preview">
                    <img src={testShotUrl} alt="Game screenshot preview" />
                    <span>{testShotMeta}</span>
                  </div>
                )}
              </div>

              <div className="vn-row-two">
                <div className="vn-field">
                  <label>Font Size ({draftVn.fontSizePx}px)</label>
                  <input
                    type="range"
                    min={18}
                    max={44}
                    value={draftVn.fontSizePx}
                    onChange={(e) => setDraftVn({ ...draftVn, fontSizePx: Number(e.target.value) })}
                  />
                </div>
                <div className="vn-field">
                  <label>Overlay Background Opacity ({Math.round(draftVn.overlayOpacity * 100)}%)</label>
                  <input
                    type="range"
                    min={0.35}
                    max={0.98}
                    step={0.02}
                    value={draftVn.overlayOpacity}
                    onChange={(e) =>
                      setDraftVn({ ...draftVn, overlayOpacity: Number(e.target.value) })
                    }
                  />
                </div>
              </div>
            </div>
          )}

          {tab === 'anki' && (
            <div className="vn-form-grid">
              <div className="vn-field">
                <label>AnkiConnect URL</label>
                <div className="vn-row-inline">
                  <input
                    type="text"
                    value={draftSettings.anki.url}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        anki: { ...draftSettings.anki, url: e.target.value },
                      })
                    }
                  />
                  <button type="button" className="vn-btn vn-btn-secondary" onClick={handleTestAnki}>
                    Test &amp; Load Decks
                  </button>
                  <button type="button" className="vn-btn vn-btn-ghost" onClick={handleSyncAnki}>
                    2-Way Sync
                  </button>
                </div>
                {ankiStatus && <div className="vn-info-note">{ankiStatus}</div>}
              </div>

              <div className="vn-checkbox-row">
                <label>
                  <input
                    type="checkbox"
                    checked={draftSettings.anki.enabled}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        anki: { ...draftSettings.anki, enabled: e.target.checked },
                      })
                    }
                  />
                  <span>Auto-send mined cards directly to AnkiConnect</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={draftSettings.anki.includeAudio}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        anki: { ...draftSettings.anki, includeAudio: e.target.checked },
                      })
                    }
                  />
                  <span>Attach auto-sliced voice audio clip from PipeWire ring buffer</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={draftSettings.anki.includeScreenshot}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        anki: { ...draftSettings.anki, includeScreenshot: e.target.checked },
                      })
                    }
                  />
                  <span>Attach game window screenshot</span>
                </label>
              </div>

              <div className="vn-row-two">
                <div className="vn-field">
                  <label>Deck Name</label>
                  {decks.length > 0 ? (
                    <select
                      value={draftSettings.anki.deckName}
                      onChange={(e) =>
                        setDraftSettings({
                          ...draftSettings,
                          anki: { ...draftSettings.anki, deckName: e.target.value },
                        })
                      }
                    >
                      {decks.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={draftSettings.anki.deckName}
                      onChange={(e) =>
                        setDraftSettings({
                          ...draftSettings,
                          anki: { ...draftSettings.anki, deckName: e.target.value },
                        })
                      }
                    />
                  )}
                </div>

                <div className="vn-field">
                  <label>Note Type (Model)</label>
                  {models.length > 0 ? (
                    <select
                      value={draftSettings.anki.modelName}
                      onChange={async (e) => {
                        const modelName = e.target.value;
                        setDraftSettings({
                          ...draftSettings,
                          anki: { ...draftSettings.anki, modelName },
                        });
                        const fields = await getAnkiModelFields(
                          modelName,
                          draftSettings.anki.url
                        ).catch(() => []);
                        setModelFields(fields);
                      }}
                    >
                      {models.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={draftSettings.anki.modelName}
                      onChange={(e) =>
                        setDraftSettings({
                          ...draftSettings,
                          anki: { ...draftSettings.anki, modelName: e.target.value },
                        })
                      }
                    />
                  )}
                </div>
              </div>

              <div className="vn-field">
                <label>Field Mapping {modelFields.length > 0 && `(Available: ${modelFields.join(', ')})`}</label>
                <div className="vn-mapping-grid">
                  {(
                    [
                      ['targetWord', 'Target Word'],
                      ['reading', 'Reading'],
                      ['sentence', 'Sentence'],
                      ['translation', 'Translation'],
                      ['definitions', 'Definitions'],
                      ['image', 'Image'],
                      ['sentenceAudio', 'Sentence Audio'],
                      ['notes', 'Notes'],
                      ['source', 'Source'],
                    ] as const
                  ).map(([key, label]) => (
                    <div key={key} className="vn-mapping-row">
                      <span>{label}</span>
                      <input
                        type="text"
                        value={draftSettings.anki.fieldMapping[key]}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            anki: {
                              ...draftSettings.anki,
                              fieldMapping: {
                                ...draftSettings.anki.fieldMapping,
                                [key]: e.target.value,
                              },
                            },
                          })
                        }
                        placeholder="(skip)"
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {tab === 'cloud' && (
            <div className="vn-form-grid">
              <div className="vn-field">
                <label>OpenRouter API Key (BYOK AI Translation, Subtext &amp; Monolingual Gloss)</label>
                <input
                  type="password"
                  value={draftSettings.stt.apiKey}
                  onChange={(e) =>
                    setDraftSettings({
                      ...draftSettings,
                      stt: { ...draftSettings.stt, apiKey: e.target.value },
                    })
                  }
                  placeholder="sk-or-v1-..."
                />
              </div>

              <div className="vn-row-two">
                <div className="vn-field">
                  <label>Translation Provider</label>
                  <select
                    value={draftSettings.anki.translationProvider}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        anki: {
                          ...draftSettings.anki,
                          translationProvider: e.target
                            .value as AppSettings['anki']['translationProvider'],
                        },
                      })
                    }
                  >
                    <option value="openrouter">OpenRouter / KotoStream Cloud AI</option>
                    <option value="google_free">Free Google Translate</option>
                    <option value="off">Off</option>
                  </select>
                </div>
                <div className="vn-field">
                  <label>Translation Model</label>
                  <input
                    type="text"
                    value={draftSettings.anki.translationModel}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        anki: { ...draftSettings.anki, translationModel: e.target.value },
                      })
                    }
                  />
                </div>
              </div>

              <hr className="vn-divider" />

              <div className="vn-field vn-account-host">
                <label>KotoStream Cloud Account (Shared Convex BE with Chrome Extension)</label>
                <AccountSection
                  onNotice={(_type, text) => onToast(text)}
                  onAuthChange={(nextAuth) => {
                    onAuthChange(nextAuth);
                    if (nextAuth) {
                      void onVocabReload();
                    }
                  }}
                />
              </div>

              <hr className="vn-divider" />

              <div className="vn-row-two">
                <div className="vn-field">
                  <label>Yomitan Dictionaries (.zip)</label>
                  <input
                    type="file"
                    accept=".zip"
                    disabled={yomitanBusy}
                    onChange={handleYomitanFile}
                  />
                  {yomitanDicts.length > 0 && (
                    <div className="vn-dict-list">
                      {yomitanDicts.map((d) => (
                        <div key={d.id} className="vn-dict-item">
                          <span>
                            {d.title} ({d.entryCount.toLocaleString()})
                          </span>
                          <button
                            type="button"
                            className="vn-mini-btn"
                            onClick={async () => {
                              await deleteYomitanDict(d.id);
                              setYomitanDicts(await listYomitanDicts());
                            }}
                          >
                            Remove
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="vn-field">
                  <label>Import Known Vocab (Migaku / CSV / TSV / JSON)</label>
                  <input
                    type="file"
                    accept=".json,.csv,.tsv,.txt,.gz,.zip"
                    onChange={handleMigakuImport}
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="vn-settings-footer">
          <button type="button" className="vn-btn vn-btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="vn-btn vn-btn-primary" onClick={handleSaveAll}>
            Save Settings
          </button>
        </div>
      </div>
    </div>
  );
};
