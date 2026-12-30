/**
 * Typed bridge to the Tauri v2 Rust backend (`window.__TAURI__`), with clean
 * browser fallbacks so the VN frontend can also be developed and previewed in a
 * normal browser via `npm run vn:dev`.
 */

export interface VnLineEventPayload {
  rawText: string;
  source: 'websocket' | 'clipboard';
  receivedAtMs: number;
}

export interface TexthookerStatusPayload {
  state: 'disconnected' | 'connecting' | 'connected' | 'error';
  url: string;
  message?: string | null;
}

export interface AudioSourceInfo {
  id: string;
  label: string;
  kind: string;
}

export interface AudioCaptureStatus {
  running: boolean;
  source: string | null;
  bufferedSecs: number;
  sampleRate: number;
  channels: number;
  lastError: string | null;
}

export interface ExtractedAudioClip {
  audioBase64: string;
  mimeType: string;
  durationSec: number;
  trimmed: boolean;
}

export interface WindowInfo {
  id: string;
  title: string;
  className: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotResult {
  dataUrl: string;
  format: string;
  meta: string;
}

export interface WindowCaptureStatus {
  active: boolean;
  nodeId: number | null;
  gameTitle: string | null;
  hasRestoreToken: boolean;
}

export interface AgentInstallStatus {
  installed: boolean;
  win32Ready: boolean;
  linuxReady: boolean;
  version: string | null;
  scriptsCount: number;
  dataDir: string;
  running: boolean;
  activeGame: string | null;
  activeScript: string | null;
  wsUrl: string;
  lastError: string | null;
}

export interface AgentProgressPayload {
  stage: string;
  message: string;
  percent: number;
}

export interface DetectedVnGame {
  id: string;
  title: string;
  appId: string | null;
  pname: string;
  runtime: 'proton' | 'linux';
  compatDataPath: string | null;
  installDir: string | null;
  suggestedScript: string | null;
  isRunning: boolean;
  windowId: string | null;
  isKnownVn: boolean;
}

export interface AgentScriptInfo {
  name: string;
  path: string;
  builtin: boolean;
}

export interface LaunchAgentRequest {
  gameTitle: string;
  appId?: string | null;
  pname: string;
  runtime: 'proton' | 'linux';
  scriptPath: string;
  compatDataPath?: string | null;
  installDir?: string | null;
  launchSteamGame?: boolean;
}

export interface LaunchAgentResult {
  wsUrl: string;
  gameTitle: string;
  windowId: string | null;
  scriptName: string;
}

interface TauriGlobal {
  core: {
    invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  };
  event: {
    listen<T = unknown>(
      event: string,
      handler: (ev: { payload: T }) => void
    ): Promise<() => void>;
  };
}

function getTauri(): TauriGlobal | null {
  const w = typeof window !== 'undefined' ? (window as unknown as { __TAURI__?: TauriGlobal }) : null;
  if (w?.__TAURI__?.core?.invoke) {
    return w.__TAURI__;
  }
  return null;
}

export function isTauriRuntime(): boolean {
  return getTauri() !== null;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const tauri = getTauri();
  if (!tauri) {
    throw new Error(`Tauri desktop runtime required for "${cmd}"`);
  }
  return tauri.core.invoke<T>(cmd, args);
}

export async function listenTauriEvent<T>(
  eventName: string,
  handler: (payload: T) => void
): Promise<() => void> {
  const tauri = getTauri();
  if (!tauri?.event?.listen) {
    return () => {};
  }
  return tauri.event.listen<T>(eventName, (ev) => handler(ev.payload));
}

export type OverlayAnchor = 'bottom' | 'top';
export type OverlayStage = 'compact' | 'popover' | 'modal';

export interface OverlayRect {
  x: number;
  y: number;
  width: number;
  height: number;
  matchedTarget: string;
}

export async function setOverlayMode(
  overlay: boolean,
  opts?: { windowId?: string; anchor?: OverlayAnchor; stage?: OverlayStage }
): Promise<OverlayRect | null> {
  if (!isTauriRuntime()) return null;
  return invoke<OverlayRect | null>('set_overlay_mode', {
    overlay,
    windowId: opts?.windowId ?? null,
    anchor: opts?.anchor ?? 'bottom',
    stage: opts?.stage ?? 'compact',
  });
}

export async function syncOverlayBounds(opts: {
  windowId?: string;
  anchor?: OverlayAnchor;
  stage?: OverlayStage;
}): Promise<OverlayRect | null> {
  if (!isTauriRuntime()) return null;
  return invoke<OverlayRect>('sync_overlay_bounds', {
    windowId: opts.windowId ?? null,
    anchor: opts.anchor ?? 'bottom',
    stage: opts.stage ?? 'compact',
  });
}

export async function setClickThrough(ignore: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('set_click_through', { ignore });
}

export async function startWindowDrag(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('start_window_drag');
}

export async function connectTexthooker(url: string): Promise<void> {
  await invoke('connect_texthooker', { url });
}

export async function disconnectTexthooker(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('disconnect_texthooker');
}

export async function setClipboardWatch(enabled: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('set_clipboard_watch', { enabled });
}

export async function getAudioSources(): Promise<AudioSourceInfo[]> {
  if (!isTauriRuntime()) return [];
  return invoke<AudioSourceInfo[]>('get_audio_sources');
}

export async function startAudioCapture(source?: string): Promise<AudioCaptureStatus> {
  return invoke<AudioCaptureStatus>('start_audio_capture', { source: source || null });
}

export async function stopAudioCapture(): Promise<AudioCaptureStatus> {
  return invoke<AudioCaptureStatus>('stop_audio_capture');
}

export async function getAudioStatus(): Promise<AudioCaptureStatus> {
  if (!isTauriRuntime()) {
    return {
      running: false,
      source: null,
      bufferedSecs: 0,
      sampleRate: 48000,
      channels: 2,
      lastError: null,
    };
  }
  return invoke<AudioCaptureStatus>('get_audio_status');
}

export async function extractAudioClip(
  startMs: number,
  endMs: number,
  fallbackMs = 5000,
  trimSilence = true
): Promise<ExtractedAudioClip> {
  return invoke<ExtractedAudioClip>('extract_audio_clip', {
    startMs,
    endMs,
    fallbackMs,
    trimSilence,
  });
}

export async function getOpenWindows(): Promise<WindowInfo[]> {
  if (!isTauriRuntime()) return [];
  return invoke<WindowInfo[]>('get_open_windows');
}

export async function getWindowCaptureStatus(
  gameTitle?: string
): Promise<WindowCaptureStatus> {
  if (!isTauriRuntime()) {
    return { active: false, nodeId: null, gameTitle: gameTitle ?? null, hasRestoreToken: false };
  }
  return invoke<WindowCaptureStatus>('get_window_capture_status', {
    gameTitle: gameTitle || null,
  });
}

export async function startWindowCapture(
  gameTitle?: string,
  forceRepick = false
): Promise<WindowCaptureStatus> {
  return invoke<WindowCaptureStatus>('start_window_capture', {
    gameTitle: gameTitle || null,
    forceRepick,
  });
}

export async function stopWindowCapture(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('stop_window_capture');
}

export async function captureVnScreenshot(
  gameTitle?: string,
  maxHeight?: number,
  format?: string
): Promise<ScreenshotResult> {
  return invoke<ScreenshotResult>('capture_vn_screenshot', {
    gameTitle: gameTitle || null,
    maxHeight: maxHeight ?? 480,
    format: format ?? 'jpeg',
  });
}

export async function getAgentStatus(): Promise<AgentInstallStatus> {
  if (!isTauriRuntime()) {
    return {
      installed: false,
      win32Ready: false,
      linuxReady: false,
      version: null,
      scriptsCount: 0,
      dataDir: '',
      running: false,
      activeGame: null,
      activeScript: null,
      wsUrl: 'ws://127.0.0.1:9001',
      lastError: null,
    };
  }
  return invoke<AgentInstallStatus>('get_agent_status');
}

export async function installManagedAgent(): Promise<AgentInstallStatus> {
  return invoke<AgentInstallStatus>('install_managed_agent');
}

export async function scanVnGames(): Promise<DetectedVnGame[]> {
  if (!isTauriRuntime()) return [];
  return invoke<DetectedVnGame[]>('scan_vn_games');
}

export async function listAgentScripts(): Promise<AgentScriptInfo[]> {
  if (!isTauriRuntime()) return [];
  return invoke<AgentScriptInfo[]>('list_agent_scripts');
}

export async function launchManagedAgent(
  request: LaunchAgentRequest
): Promise<LaunchAgentResult> {
  return invoke<LaunchAgentResult>('launch_managed_agent', { request });
}

export async function stopManagedAgent(): Promise<AgentInstallStatus> {
  return invoke<AgentInstallStatus>('stop_managed_agent');
}

/**
 * CORS-free HTTP fetch helper: routes through Tauri's Rust `reqwest` client when
 * inside the desktop app so Jisho.org, Google Translate, OpenRouter, and AnkiConnect
 * never hit WebKitGTK CORS blocks.
 */
export async function desktopFetch(
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; ok: boolean; headers?: Record<string, string>; body: string }> {
  if (isTauriRuntime()) {
    return invoke<{ status: number; ok: boolean; headers?: Record<string, string>; body: string }>(
      'http_fetch',
      {
        request: {
          url,
          method: init?.method ?? 'GET',
          headers: init?.headers,
          body: init?.body,
        },
      }
    );
  }

  const res = await fetch(url, {
    method: init?.method ?? 'GET',
    headers: init?.headers,
    body: init?.body,
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  const body = await res.text();
  return { status: res.status, ok: res.ok, headers, body };
}
