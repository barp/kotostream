import React, { useCallback, useEffect, useState } from 'react';
import {
  getAgentStatus,
  installManagedAgent,
  isTauriRuntime,
  launchManagedAgent,
  listAgentScripts,
  listenTauriEvent,
  scanVnGames,
  stopManagedAgent,
  type AgentInstallStatus,
  type AgentProgressPayload,
  type AgentScriptInfo,
  type DetectedVnGame,
  type LaunchAgentResult,
} from '../tauri-bridge';

interface ManagedAgentPanelProps {
  compact?: boolean;
  onHookLaunched: (result: LaunchAgentResult) => void;
  onHookStopped?: () => void;
  onToast: (msg: string) => void;
}

export const ManagedAgentPanel: React.FC<ManagedAgentPanelProps> = ({
  compact = false,
  onHookLaunched,
  onHookStopped,
  onToast,
}) => {
  const tauri = isTauriRuntime();
  const [status, setStatus] = useState<AgentInstallStatus | null>(null);
  const [games, setGames] = useState<DetectedVnGame[]>([]);
  const [scripts, setScripts] = useState<AgentScriptInfo[]>([]);
  const [selectedScripts, setSelectedScripts] = useState<Record<string, string>>({});
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<AgentProgressPayload | null>(null);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  const refreshAll = useCallback(async () => {
    if (!tauri) return;
    setScanning(true);
    try {
      const [st, detected, scriptList] = await Promise.all([
        getAgentStatus(),
        scanVnGames(),
        listAgentScripts(),
      ]);
      setStatus(st);
      setGames(detected);
      setScripts(scriptList);
      setSelectedScripts((prev) => {
        const next = { ...prev };
        for (const g of detected) {
          if (!next[g.id] && g.suggestedScript) {
            next[g.id] = g.suggestedScript;
          }
        }
        return next;
      });
    } catch (err) {
      onToast(`Scan error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setScanning(false);
    }
  }, [tauri, onToast]);

  useEffect(() => {
    void refreshAll();
    if (!tauri) return;

    let unlisten: (() => void) | null = null;
    void listenTauriEvent<AgentProgressPayload>('vn:agent-progress', (ev) => {
      setProgress(ev);
    }).then((fn) => {
      unlisten = fn;
    });

    return () => {
      unlisten?.();
    };
  }, [refreshAll, tauri]);

  if (!tauri) {
    return (
      <div className="vn-agent-card">
        <div className="vn-agent-note">
          1-Click Managed Auto-Hook requires the Tauri desktop app (<code>npm run vn:tauri:dev</code>).
        </div>
      </div>
    );
  }

  const handleInstall = async () => {
    setInstalling(true);
    setProgress({ stage: 'fetching', message: 'Starting 1-click Agent install…', percent: 5 });
    try {
      const next = await installManagedAgent();
      setStatus(next);
      await refreshAll();
      onToast(
        `Hook Engine ready (Agent ${next.version ?? 'latest'} · ${next.scriptsCount} scripts)`
      );
    } catch (err) {
      onToast(`Install failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setInstalling(false);
    }
  };

  const handleLaunchGame = async (game: DetectedVnGame, launchSteamGame: boolean) => {
    const scriptPath =
      selectedScripts[game.id] || game.suggestedScript || scripts[0]?.path || '';
    if (!scriptPath) {
      onToast('No hook script available yet — click Install/Update Hook Engine first.');
      return;
    }

    setLaunchingId(game.id);
    try {
      const result = await launchManagedAgent({
        gameTitle: game.title,
        appId: game.appId,
        pname: game.pname,
        runtime: game.runtime,
        scriptPath,
        compatDataPath: game.compatDataPath,
        installDir: game.installDir,
        launchSteamGame,
      });
      await refreshAll();
      onHookLaunched(result);
    } catch (err) {
      onToast(`Auto-hook failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLaunchingId(null);
    }
  };

  const handleStop = async () => {
    try {
      const st = await stopManagedAgent();
      setStatus(st);
      onHookStopped?.();
      onToast('Managed Agent stopped');
    } catch (err) {
      onToast(`Stop error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className={`vn-agent-card ${compact ? 'vn-agent-compact' : ''}`}>
      <div className="vn-agent-header">
        <div>
          <div className="vn-agent-title">
            <span>1-Click Managed Auto-Hook</span>
            {status?.installed && (
              <span className="vn-badge vn-badge-known">
                Agent {status.version ?? 'Ready'} · {status.scriptsCount} scripts
              </span>
            )}
          </div>
          <p className="vn-agent-sub">
            Zero manual setup — auto-detects Steam/Proton VNs &amp; Switch emulators, hooks text
            directly, locks screenshots, and buffers 48 kHz voice audio.
          </p>
        </div>

        <div className="vn-agent-header-actions">
          <button
            type="button"
            className="vn-mini-btn"
            disabled={scanning}
            onClick={() => void refreshAll()}
          >
            {scanning ? 'Scanning…' : 'Rescan Games'}
          </button>
          {status?.installed && (
            <button
              type="button"
              className="vn-mini-btn"
              disabled={installing}
              onClick={() => void handleInstall()}
            >
              {installing ? 'Updating…' : 'Update Engine'}
            </button>
          )}
        </div>
      </div>

      {/* Live running hook banner */}
      {status?.running && (
        <div className="vn-agent-active-banner">
          <div className="vn-agent-active-info">
            <span className="vn-dot dot-ok" />
            <span>
              Auto-Hook active for <strong>{status.activeGame}</strong>{' '}
              <span className="vn-agent-script-tag">({status.activeScript})</span>
            </span>
          </div>
          <button type="button" className="vn-btn vn-btn-ghost" onClick={() => void handleStop()}>
            Stop Hook
          </button>
        </div>
      )}

      {/* Install CTA or progress bar */}
      {(!status?.installed || installing) && (
        <div className="vn-agent-install-box">
          {installing && progress ? (
            <div className="vn-agent-progress">
              <div className="vn-agent-progress-label">
                <span>{progress.message}</span>
                <span>{progress.percent}%</span>
              </div>
              <div className="vn-agent-progress-track">
                <div
                  className="vn-agent-progress-fill"
                  style={{ width: `${progress.percent}%` }}
                />
              </div>
            </div>
          ) : (
            <div className="vn-agent-install-row">
              <span>
                Install <strong>0xDC00/agent</strong> (Proton/Windows + Native Linux) &amp; VN hook
                scripts once—completely managed inside KotoStream VN.
              </span>
              <button
                type="button"
                className="vn-btn vn-btn-primary"
                onClick={() => void handleInstall()}
              >
                1-Click Install Hook Engine
              </button>
            </div>
          )}
        </div>
      )}

      {/* Auto-detected VN list */}
      {status?.installed && (
        <div className="vn-agent-game-list">
          {games.length === 0 ? (
            <div className="vn-pop-empty">
              No running or installed Steam VNs found yet. Launch your game and click Rescan.
            </div>
          ) : (
            games.map((game) => {
              const chosenScript =
                selectedScripts[game.id] || game.suggestedScript || scripts[0]?.path || '';
              const isBusy = launchingId === game.id;
              return (
                <div
                  key={game.id}
                  className={`vn-agent-game-row ${game.isRunning ? 'is-running' : ''}`}
                >
                  <div className="vn-agent-game-meta">
                    <div className="vn-agent-game-name">
                      <strong>{game.title}</strong>
                      {game.isRunning && <span className="vn-badge vn-badge-known">RUNNING</span>}
                      <span className="vn-badge vn-badge-muted">
                        {game.runtime === 'proton' ? 'Steam / Proton' : 'Native Linux'} ·{' '}
                        {game.pname}
                      </span>
                    </div>

                    <div className="vn-agent-script-select">
                      <select
                        value={chosenScript}
                        onChange={(e) =>
                          setSelectedScripts((prev) => ({
                            ...prev,
                            [game.id]: e.target.value,
                          }))
                        }
                      >
                        {scripts.map((s) => (
                          <option key={s.path} value={s.path}>
                            {s.builtin ? `★ ${s.name} (Built-in)` : s.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="vn-agent-game-actions">
                    {game.isRunning ? (
                      <button
                        type="button"
                        className="vn-btn vn-btn-primary"
                        disabled={isBusy}
                        onClick={() => void handleLaunchGame(game, false)}
                      >
                        {isBusy ? 'Attaching…' : 'Attach & Mine'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="vn-btn vn-btn-primary"
                        disabled={isBusy}
                        onClick={() => void handleLaunchGame(game, Boolean(game.appId))}
                      >
                        {isBusy ? 'Launching…' : 'Play & Auto-Hook'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
