import React, { useEffect, useMemo, useState } from 'react';
import type {
  AppSettings,
  ExtensionMessage,
  JimakuEntry,
  JimakuFile,
  SavedSubtitleTrack,
} from '../../types';
import {
  deleteSubtitleTrack,
  getSettings,
  saveSettings,
  saveSubtitleTrack,
} from '../../core/storage';
import { formatSubtitlesToSrt, parseSubtitleFile } from '../../core/subtitle-parser';
import { preTranscribeMediaFile } from '../../core/batch-transcribe';
import { getStoredConvexAuth } from '../../core/convex-auth';
import { CheckIcon, DownloadIcon, EyeIcon, EyeOffIcon, SearchIcon, SparklesIcon, UploadIcon } from '../../components/Icons';

interface SubtitlesTabProps {
  settings: AppSettings;
  subtitleLibrary: SavedSubtitleTrack[];
  onReload: () => Promise<void>;
  onNotice: (type: 'success' | 'error', text: string) => void;
  onJimakuKeySaved: (apiKey: string) => void;
}

function formatBoundUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === '/' ? '' : u.pathname;
    const compact = `${u.hostname.replace(/^www\./, '')}${path}`;
    return compact.length > 52 ? `${compact.slice(0, 51)}…` : compact;
  } catch {
    return raw.length > 52 ? `${raw.slice(0, 51)}…` : raw;
  }
}

function formatSyncOffset(sec: number): string {
  const sign = sec > 0 ? '+' : '';
  return `${sign}${sec.toFixed(1)}s`;
}

export const SubtitlesTab: React.FC<SubtitlesTabProps> = ({
  settings,
  subtitleLibrary,
  onReload,
  onNotice,
  onJimakuKeySaved,
}) => {
  const [isSignedInToConvex, setIsSignedInToConvex] = useState(false);

  useEffect(() => {
    void getStoredConvexAuth().then((auth) => setIsSignedInToConvex(Boolean(auth?.sessionToken)));
    if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;
    const listener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName !== 'local' || !changes.kotostream_convex_auth) return;
      const next = changes.kotostream_convex_auth.newValue as { sessionToken?: string } | undefined;
      setIsSignedInToConvex(Boolean(next?.sessionToken));
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }, []);

  const canPreTranscribe = isSignedInToConvex || Boolean(settings.stt.apiKey.trim());
  const [jimakuKeyDraft, setJimakuKeyDraft] = useState(settings.subtitles.jimakuApiKey);
  const [editingJimakuKey, setEditingJimakuKey] = useState(false);
  const [showJimakuKey, setShowJimakuKey] = useState(false);
  const [jimakuQuery, setJimakuQuery] = useState('');
  const [jimakuEpisode, setJimakuEpisode] = useState('');
  const [jimakuEntries, setJimakuEntries] = useState<JimakuEntry[]>([]);
  const [selectedJimakuEntry, setSelectedJimakuEntry] = useState<JimakuEntry | null>(null);
  const [jimakuFiles, setJimakuFiles] = useState<JimakuFile[]>([]);
  const [jimakuSearching, setJimakuSearching] = useState(false);
  const [jimakuLoadingFiles, setJimakuLoadingFiles] = useState(false);
  const [downloadingFileUrl, setDownloadingFileUrl] = useState<string | null>(null);
  const [librarySearch, setLibrarySearch] = useState('');
  const [batchProgress, setBatchProgress] = useState<string>('');
  const [batchProgressRatio, setBatchProgressRatio] = useState<number | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const jimakuReqSeqRef = React.useRef(0);

  const filteredLibrary = useMemo(() => {
    const q = librarySearch.trim().toLowerCase();
    if (!q) return subtitleLibrary;
    return subtitleLibrary.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.fileName.toLowerCase().includes(q) ||
        (t.urlKey ?? '').toLowerCase().includes(q)
    );
  }, [subtitleLibrary, librarySearch]);

  // Sync draft when settings finishes initial load
  React.useEffect(() => {
    setJimakuKeyDraft(settings.subtitles.jimakuApiKey);
  }, [settings.subtitles.jimakuApiKey]);

  const handleSaveJimakuKey = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = jimakuKeyDraft.trim();
    if (!trimmed) return;
    try {
      // Merge into persisted settings so we never accidentally save half-edited fields from the Settings tab
      const persisted = await getSettings();
      await saveSettings({
        ...persisted,
        subtitles: { ...persisted.subtitles, jimakuApiKey: trimmed },
      });
      onJimakuKeySaved(trimmed);
      setEditingJimakuKey(false);
      onNotice('success', 'Jimaku API key saved!');
    } catch {
      onNotice('error', 'Failed to save Jimaku API key.');
    }
  };

  const handleJimakuSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!jimakuQuery.trim() || !settings.subtitles.jimakuApiKey.trim()) return;
    const seq = ++jimakuReqSeqRef.current;
    setJimakuSearching(true);
    setSelectedJimakuEntry(null);
    setJimakuFiles([]);
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'JIMAKU_SEARCH',
        query: jimakuQuery.trim(),
      } satisfies ExtensionMessage)) as { entries?: JimakuEntry[]; error?: string };
      if (seq !== jimakuReqSeqRef.current) return;
      if (res?.error) {
        onNotice('error', res.error);
      } else {
        setJimakuEntries(res?.entries ?? []);
        if ((res?.entries ?? []).length === 0) {
          onNotice('error', `No shows found on Jimaku for “${jimakuQuery}”.`);
        }
      }
    } catch {
      if (seq === jimakuReqSeqRef.current) {
        onNotice('error', 'Failed to reach Jimaku search service.');
      }
    } finally {
      if (seq === jimakuReqSeqRef.current) {
        setJimakuSearching(false);
      }
    }
  };

  const handleSelectJimakuEntry = async (entry: JimakuEntry, epOverride?: string) => {
    const seq = ++jimakuReqSeqRef.current;
    setSelectedJimakuEntry(entry);
    setJimakuFiles([]);
    setJimakuLoadingFiles(true);
    try {
      const epStr = epOverride !== undefined ? epOverride : jimakuEpisode;
      const parsedEp = Number(epStr.trim());
      const epNum = epStr.trim() && Number.isFinite(parsedEp) && parsedEp > 0 ? parsedEp : undefined;
      const res = (await chrome.runtime.sendMessage({
        type: 'JIMAKU_LIST_FILES',
        entryId: entry.id,
        episode: epNum,
      } satisfies ExtensionMessage)) as { files?: JimakuFile[]; error?: string };
      if (seq !== jimakuReqSeqRef.current) return;
      if (res?.error) {
        setJimakuFiles([]);
        onNotice('error', res.error);
      } else {
        setJimakuFiles(res?.files ?? []);
      }
    } catch {
      if (seq === jimakuReqSeqRef.current) {
        setJimakuFiles([]);
        onNotice('error', 'Failed to fetch Jimaku subtitle files.');
      }
    } finally {
      if (seq === jimakuReqSeqRef.current) {
        setJimakuLoadingFiles(false);
      }
    }
  };

  const handleImportJimakuFile = async (file: JimakuFile) => {
    setDownloadingFileUrl(file.url);
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'JIMAKU_DOWNLOAD',
        url: file.url,
      } satisfies ExtensionMessage)) as { text?: string; error?: string };
      if (res?.error || !res?.text) {
        onNotice('error', res?.error || 'Could not download subtitle file');
        return;
      }
      const cues = parseSubtitleFile(res.text);
      if (cues.length === 0) {
        onNotice('error', 'No valid Japanese cues found in this file.');
        return;
      }
      await saveSubtitleTrack({
        title: selectedJimakuEntry?.name || file.name,
        fileName: file.name,
        offsetSec: 0,
        source: 'jimaku',
        cues,
      });
      await onReload();
      onNotice(
        'success',
        `Saved “${file.name}” (${cues.length} lines) to Library! Open your video and click Library on the toolbar to sync it.`
      );
    } catch (err) {
      onNotice('error', err instanceof Error ? err.message : 'Failed to save subtitle file.');
    } finally {
      setDownloadingFileUrl(null);
    }
  };

  const handleImportLocalSubtitleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    try {
      const text = await file.text();
      const cues = parseSubtitleFile(text);
      if (cues.length === 0) {
        onNotice('error', 'No valid cues found in subtitle file (.srt, .vtt, .ass).');
        return;
      }
      await saveSubtitleTrack({
        title: file.name.replace(/\.(srt|vtt|ass)$/i, ''),
        fileName: file.name,
        offsetSec: 0,
        source: 'file',
        cues,
      });
      await onReload();
      onNotice('success', `Imported “${file.name}” (${cues.length} lines) into your Subtitle Library.`);
    } catch (err) {
      onNotice('error', err instanceof Error ? err.message : 'Failed to import subtitle file.');
    }
  };

  const handlePreTranscribeFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    setBatchBusy(true);
    setBatchProgress(`Decoding ${file.name}…`);
    setBatchProgressRatio(0.05);
    try {
      const cues = await preTranscribeMediaFile(file, (done, total) => {
        setBatchProgress(`Transcribing at max quality via OpenRouter: chunk ${done} / ${total}…`);
        setBatchProgressRatio(total > 0 ? Math.min(1, done / total) : null);
      });
      if (cues.length === 0) {
        onNotice('error', 'No Japanese speech was detected in that file.');
        return;
      }
      const srtName = file.name.replace(/\.[^.]+$/, '') + '.srt';
      await saveSubtitleTrack({
        title: file.name.replace(/\.[^.]+$/, ''),
        fileName: srtName,
        offsetSec: 0,
        source: 'generated',
        cues,
      });
      await onReload();
      onNotice(
        'success',
        `Pre-generated ${cues.length} timestamped Japanese lines from “${file.name}” and saved to Library!`
      );
    } catch (err) {
      onNotice('error', err instanceof Error ? err.message : 'Batch transcription failed');
    } finally {
      setBatchBusy(false);
      setBatchProgress('');
      setBatchProgressRatio(null);
    }
  };

  const handleDownloadTrackSrt = (track: SavedSubtitleTrack) => {
    const srt = formatSubtitlesToSrt(track.cues);
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = track.fileName.endsWith('.srt') ? track.fileName : `${track.fileName}.srt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDeleteTrack = async (track: SavedSubtitleTrack) => {
    setConfirmDeleteId(null);
    try {
      await deleteSubtitleTrack(track.id);
      await onReload();
      onNotice('success', `Deleted “${track.fileName}”.`);
    } catch (err) {
      onNotice('error', err instanceof Error ? err.message : 'Failed to delete subtitle track.');
    }
  };

  const hasSavedJimakuKey = Boolean(settings.subtitles.jimakuApiKey.trim());

  return (
    <div>
      <div className="panel">
        <div className="row between mb-sm">
          <div>
            <h2>Search Human-Made Japanese Subtitles (Jimaku.cc)</h2>
            <p className="panel-desc no-margin">
              Fetch accurate Japanese .srt / .ass subtitles for anime &amp; J-dramas (zero latency, perfect kanji, 2-speaker overlap support).
              {!hasSavedJimakuKey && (
                <>
                  {' '}
                  Get a free API key at{' '}
                  <a
                    className="inline-link"
                    href="https://jimaku.cc/account"
                    target="_blank"
                    rel="noreferrer"
                  >
                    jimaku.cc/account
                  </a>
                  .
                </>
              )}
            </p>
          </div>
          {hasSavedJimakuKey && (
            <div className="row tight">
              <span className="key-configured-pill">
                <CheckIcon size={12} /> API Key Saved
              </span>
              <button
                type="button"
                className="btn btn-sm"
                aria-expanded={editingJimakuKey}
                onClick={() => {
                  setEditingJimakuKey((v) => {
                    if (v) setJimakuKeyDraft(settings.subtitles.jimakuApiKey);
                    return !v;
                  });
                }}
              >
                {editingJimakuKey ? 'Hide Key' : 'Edit Key'}
              </button>
            </div>
          )}
        </div>

        {(!hasSavedJimakuKey || editingJimakuKey) && (
          <form className="row mb-md mt-md" onSubmit={(e) => void handleSaveJimakuKey(e)}>
            <div className="input-with-toggle input-grow">
              <input
                type={showJimakuKey ? 'text' : 'password'}
                aria-label="Jimaku.cc API key"
                className="input-base"
                placeholder="Paste Jimaku.cc API key (from jimaku.cc/account)…"
                value={jimakuKeyDraft}
                onChange={(e) => setJimakuKeyDraft(e.target.value)}
              />
              <button
                type="button"
                className="input-toggle-btn"
                onClick={() => setShowJimakuKey((v) => !v)}
                aria-label={showJimakuKey ? 'Hide Jimaku API key' : 'Show Jimaku API key'}
                aria-pressed={showJimakuKey}
              >
                {showJimakuKey ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
              </button>
            </div>
            <button
              type="submit"
              className={`btn btn-sm ${!hasSavedJimakuKey ? 'btn-primary' : ''}`}
              disabled={!jimakuKeyDraft.trim()}
            >
              Save Jimaku Key
            </button>
          </form>
        )}

        <form className="row mb-md mt-md" onSubmit={handleJimakuSearch}>
          <input
            type="text"
            aria-label="Show title"
            className="input-base input-grow-2"
            disabled={!hasSavedJimakuKey}
            placeholder={
              hasSavedJimakuKey
                ? 'Show title (e.g. Jujutsu Kaisen or 呪術廻戦)…'
                : 'Save your free Jimaku.cc API key above to search…'
            }
            value={jimakuQuery}
            onChange={(e) => setJimakuQuery(e.target.value)}
          />
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            aria-label="Episode number"
            className="input-base input-ep"
            disabled={!hasSavedJimakuKey}
            placeholder="Episode # (optional)"
            value={jimakuEpisode}
            onChange={(e) => setJimakuEpisode(e.target.value.replace(/[^\d]/g, ''))}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!hasSavedJimakuKey || jimakuSearching || !jimakuQuery.trim()}
          >
            <SearchIcon size={14} />
            {jimakuSearching ? 'Searching…' : 'Search Jimaku'}
          </button>
        </form>

        {jimakuEntries.length > 0 && (
          <div className="mb-md">
            <div className="muted-note mb-sm">
              {jimakuEntries.length > 12
                ? `Showing top 12 of ${jimakuEntries.length} matching shows — click a show to list its subtitle files:`
                : `Matching Shows (${jimakuEntries.length}) — click a show to list its subtitle files:`}
            </div>
            <div className="row tight">
              {jimakuEntries.slice(0, 12).map((entry) => {
                const label = `${entry.name}${
                  entry.japanese_name && entry.japanese_name !== entry.name ? ` (${entry.japanese_name})` : ''
                }`;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    disabled={jimakuLoadingFiles}
                    aria-pressed={selectedJimakuEntry?.id === entry.id}
                    title={label}
                    className={`btn btn-sm jimaku-show-btn ${selectedJimakuEntry?.id === entry.id ? 'btn-primary' : ''}`}
                    onClick={() => void handleSelectJimakuEntry(entry)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {jimakuLoadingFiles && (
          <div className="status-note mb-md" role="status">
            Loading subtitle files for {selectedJimakuEntry?.name}…
          </div>
        )}

        {selectedJimakuEntry && !jimakuLoadingFiles && jimakuFiles.length === 0 && (
          <div className="empty-state">
            <div className="empty-state-title">
              No subtitle files found for “{selectedJimakuEntry.name}”
              {jimakuEpisode.trim() ? ` (Episode ${jimakuEpisode.trim()})` : ''}
            </div>
            <p className="panel-desc no-margin">
              {jimakuEpisode.trim()
                ? 'Try clearing the Episode # filter to browse all available files for this show.'
                : 'Try selecting another matching title above or importing a local .srt/.ass file below.'}
            </p>
            {jimakuEpisode.trim() && (
              <div className="mt-md">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setJimakuEpisode('');
                    void handleSelectJimakuEntry(selectedJimakuEntry, '');
                  }}
                >
                  Clear Episode # &amp; List All Files
                </button>
              </div>
            )}
          </div>
        )}

        {jimakuFiles.length > 0 && (
          <>
            {jimakuFiles.length > 40 && (
              <div className="muted-note mb-sm">
                Showing first 40 of {jimakuFiles.length} files — enter an Episode # above to narrow results.
              </div>
            )}
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Subtitle File</th>
                    <th>Size</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {jimakuFiles.slice(0, 40).map((f) => {
                    const isDirect = /\.(srt|ass|vtt)$/i.test(f.name);
                    const isSavingThis = downloadingFileUrl === f.url;
                    return (
                      <tr key={f.url}>
                        <td className="file-name-cell">{f.name}</td>
                        <td className="tabular-cell">{Math.max(1, Math.round(f.size / 1024))} KB</td>
                        <td>
                          {isDirect ? (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={downloadingFileUrl !== null || jimakuLoadingFiles}
                              aria-label={isSavingThis ? `Saving ${f.name}` : `Save ${f.name} to library`}
                              title="Download and save subtitle track to your library"
                              onClick={() => void handleImportJimakuFile(f)}
                            >
                              {isSavingThis ? 'Saving…' : 'Save to Library'}
                            </button>
                          ) : (
                            <a
                              href={f.url}
                              target="_blank"
                              rel="noreferrer"
                              className="btn btn-sm"
                              aria-label={`Download archive ${f.name}`}
                              title="Archives are not unpacked automatically — download from Jimaku.cc and import the .srt/.ass below"
                            >
                              {(() => {
                                const m = f.name.match(/\.(zip|7z|rar|tar\.gz)$/i);
                                return m ? `Download .${m[1].toLowerCase()}` : 'Download archive';
                              })()}
                            </a>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      <div className="grid-2 mb-lg">
        <div className="panel no-margin">
          <h2>Import Local Subtitle File</h2>
          <p className="panel-desc">
            Import any .srt, .vtt, or .ass Japanese subtitle file into your Library for auto-sync on Amazon Prime Video, YouTube, or Netflix.
          </p>
          <label className="btn btn-primary file-btn">
            <UploadIcon size={14} /> Choose .SRT / .VTT / .ASS File
            <input
              type="file"
              accept=".srt,.vtt,.ass"
              onChange={handleImportLocalSubtitleFile}
              className="sr-only"
            />
          </label>
        </div>

        <div className="panel no-margin">
          <h2>Pre-Generate from Audio / Video File</h2>
          <p className="panel-desc">
            If a show isn&apos;t on Jimaku, upload an episode audio/video file (.mp3, .wav, .m4a, .mp4, .webm) to pre-calculate high-quality timestamped Japanese subtitles via OpenRouter.
          </p>
          <label className={`btn file-btn ${batchBusy || !canPreTranscribe ? 'disabled' : ''}`}>
            <SparklesIcon size={14} /> {batchBusy ? 'Pre-Generating…' : 'Upload Audio/Video to Pre-Generate'}
            <input
              type="file"
              accept="audio/*,video/*"
              disabled={batchBusy || !canPreTranscribe}
              onChange={handlePreTranscribeFile}
              className="sr-only"
            />
          </label>
          {!canPreTranscribe && (
            <div className="muted-note mt-sm">
              Sign in to your KotoStream Account in{' '}
              <a className="inline-link" href="#settings">
                Settings &amp; Anki
              </a>{' '}
              to enable AI pre-generation.
            </div>
          )}
          {batchProgress && (
            <div className="mt-md" role="status" aria-live="polite">
              {batchProgressRatio !== null && (
                <div
                  className="batch-progress-track"
                  role="progressbar"
                  aria-label="Pre-generation progress"
                  aria-valuenow={Math.round(batchProgressRatio * 100)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="batch-progress-fill"
                    style={{ width: `${Math.max(4, Math.round(batchProgressRatio * 100))}%` }}
                  />
                </div>
              )}
              <div className="status-note mt-sm">{batchProgress}</div>
            </div>
          )}
        </div>
      </div>

      <div className="panel">
        <h2>
          Saved Subtitle Library ({librarySearch.trim() ? `${filteredLibrary.length} / ${subtitleLibrary.length}` : subtitleLibrary.length})
        </h2>
        <p className="panel-desc">
          Open any episode and click <strong>Library</strong> on the video toolbar to attach &amp; sync a track (your ±0.5s timing offset is saved automatically per episode).
        </p>

        {subtitleLibrary.length > 6 && (
          <div className="row mb-md">
            <input
              type="text"
              aria-label="Filter saved subtitle tracks"
              className="input-base input-grow"
              placeholder="Filter saved subtitles by show, filename, or URL…"
              value={librarySearch}
              onChange={(e) => setLibrarySearch(e.target.value)}
            />
            {librarySearch && (
              <button type="button" className="btn btn-sm" onClick={() => setLibrarySearch('')}>
                Clear
              </button>
            )}
          </div>
        )}

        {subtitleLibrary.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-title">No saved subtitle tracks yet</div>
            <p className="panel-desc no-margin">
              Search Jimaku.cc above, import a local .srt/.ass file, or run AI Pre-Scan on any video tab to build your library.
            </p>
          </div>
        ) : filteredLibrary.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-title">No saved tracks match “{librarySearch}”</div>
            <div className="mt-md">
              <button type="button" className="btn btn-sm" onClick={() => setLibrarySearch('')}>
                Clear filter
              </button>
            </div>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Title / File</th>
                  <th>Source</th>
                  <th>Lines</th>
                  <th>Sync Offset</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredLibrary.map((track) => (
                  <tr key={track.id}>
                    <td>
                      <strong>{track.title}</strong>
                      <div className="sub-meta">{track.fileName}</div>
                      {track.urlKey && (
                        <div className="sub-bound" title={track.urlKey}>
                          Bound to: {formatBoundUrl(track.urlKey)}
                        </div>
                      )}
                    </td>
                    <td>
                      <span className={`pill source-${track.source}`}>
                        {track.source === 'generated'
                          ? 'AI Pre-Scan'
                          : track.source === 'file'
                            ? 'Local File'
                            : track.source === 'netflix'
                              ? 'Netflix'
                              : 'Jimaku'}
                      </span>
                    </td>
                    <td className="tabular-cell">{track.cues.length}</td>
                    <td className="tabular-cell">{formatSyncOffset(track.offsetSec)}</td>
                    <td>
                      <div className="row tight">
                        <button
                          type="button"
                          className="btn btn-sm"
                          aria-label={`Download ${track.fileName} as SRT`}
                          onClick={() => handleDownloadTrackSrt(track)}
                        >
                          <DownloadIcon size={13} /> Download .SRT
                        </button>
                        {confirmDeleteId === track.id ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              aria-label={`Confirm delete ${track.fileName}`}
                              onClick={() => void handleDeleteTrack(track)}
                            >
                              Confirm Delete
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              aria-label={`Cancel deleting ${track.fileName}`}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost-danger"
                            aria-label={`Delete subtitle track ${track.fileName}`}
                            onClick={() => setConfirmDeleteId(track.id)}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
