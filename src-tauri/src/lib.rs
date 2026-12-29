mod agent;
mod audio;
mod net;
mod overlay;
mod screenshot;
mod texthooker;

use agent::{
    AgentInstallStatus, AgentScriptInfo, DetectedVnGame, LaunchAgentRequest, LaunchAgentResult,
    ManagedAgentManager,
};
use audio::{AudioCaptureManager, AudioCaptureStatus, AudioSourceInfo, ExtractedAudioClip};
use net::{perform_http_fetch, HttpFetchRequest, HttpFetchResponse};
use overlay::{OverlayAnchor, OverlayManager, OverlayRect, OverlayStage};
use screenshot::{capture_window_screenshot, list_windows, ScreenshotResult, WindowInfo};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use texthooker::TexthookerManager;

struct AppState {
    audio: AudioCaptureManager,
    texthooker: TexthookerManager,
    agent: ManagedAgentManager,
    overlay: OverlayManager,
}

#[tauri::command]
fn set_overlay_mode(
    window: WebviewWindow,
    state: State<'_, AppState>,
    overlay: bool,
    window_id: Option<String>,
    anchor: Option<OverlayAnchor>,
    stage: Option<OverlayStage>,
) -> Result<Option<OverlayRect>, String> {
    if overlay {
        let rect = state.overlay.enter_overlay(
            &window,
            window_id.as_deref(),
            anchor.unwrap_or(OverlayAnchor::Bottom),
            stage.unwrap_or(OverlayStage::Compact),
        )?;
        Ok(Some(rect))
    } else {
        state.overlay.exit_overlay(&window)?;
        Ok(None)
    }
}

#[tauri::command]
fn sync_overlay_bounds(
    window: WebviewWindow,
    state: State<'_, AppState>,
    window_id: Option<String>,
    anchor: Option<OverlayAnchor>,
    stage: Option<OverlayStage>,
) -> Result<OverlayRect, String> {
    state.overlay.sync_bounds(
        &window,
        window_id.as_deref(),
        anchor.unwrap_or(OverlayAnchor::Bottom),
        stage.unwrap_or(OverlayStage::Compact),
    )
}

#[tauri::command]
fn set_click_through(window: WebviewWindow, ignore: bool) -> Result<(), String> {
    window
        .set_ignore_cursor_events(ignore)
        .map_err(|e| format!("Failed to update click-through: {e}"))
}

#[tauri::command]
fn start_window_drag(window: WebviewWindow) -> Result<(), String> {
    window
        .start_dragging()
        .map_err(|e| format!("Failed to start window drag: {e}"))
}

#[tauri::command]
fn connect_texthooker(app: AppHandle, state: State<'_, AppState>, url: String) -> Result<(), String> {
    let trimmed = url.trim().to_string();
    if trimmed.is_empty() {
        return Err("WebSocket URL cannot be empty".into());
    }
    state.texthooker.connect_ws(app, trimmed);
    Ok(())
}

#[tauri::command]
fn disconnect_texthooker(state: State<'_, AppState>) {
    state.texthooker.disconnect_ws();
}

#[tauri::command]
fn set_clipboard_watch(app: AppHandle, state: State<'_, AppState>, enabled: bool) {
    state.texthooker.set_clipboard_watch(app, enabled);
}

#[tauri::command]
fn get_audio_sources() -> Vec<AudioSourceInfo> {
    audio::list_audio_sources()
}

#[tauri::command]
fn start_audio_capture(
    state: State<'_, AppState>,
    source: Option<String>,
) -> Result<AudioCaptureStatus, String> {
    state.audio.start(source)
}

#[tauri::command]
fn stop_audio_capture(state: State<'_, AppState>) -> AudioCaptureStatus {
    state.audio.stop();
    state.audio.status()
}

#[tauri::command]
fn get_audio_status(state: State<'_, AppState>) -> AudioCaptureStatus {
    state.audio.status()
}

#[tauri::command]
fn extract_audio_clip(
    state: State<'_, AppState>,
    start_ms: u64,
    end_ms: u64,
    fallback_ms: Option<u64>,
    trim_silence: Option<bool>,
) -> Result<ExtractedAudioClip, String> {
    state.audio.extract_clip(
        start_ms,
        end_ms,
        fallback_ms.unwrap_or(5000),
        trim_silence.unwrap_or(true),
    )
}

#[tauri::command]
fn get_open_windows() -> Vec<WindowInfo> {
    list_windows()
}

#[tauri::command]
fn capture_vn_screenshot(
    window_id: Option<String>,
    max_height: Option<u32>,
    format: Option<String>,
) -> Result<ScreenshotResult, String> {
    capture_window_screenshot(window_id.as_deref(), max_height, format.as_deref())
}

#[tauri::command]
async fn http_fetch(request: HttpFetchRequest) -> Result<HttpFetchResponse, String> {
    perform_http_fetch(request).await
}

#[tauri::command]
fn get_agent_status(state: State<'_, AppState>) -> AgentInstallStatus {
    state.agent.status()
}

#[tauri::command]
async fn install_managed_agent(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AgentInstallStatus, String> {
    state.agent.install_or_update(app).await
}

#[tauri::command]
fn scan_vn_games() -> Vec<DetectedVnGame> {
    agent::scan_vn_games()
}

#[tauri::command]
fn list_agent_scripts() -> Vec<AgentScriptInfo> {
    agent::list_agent_scripts()
}

#[tauri::command]
async fn launch_managed_agent(
    state: State<'_, AppState>,
    request: LaunchAgentRequest,
) -> Result<LaunchAgentResult, String> {
    state.agent.launch(request).await
}

#[tauri::command]
fn stop_managed_agent(state: State<'_, AppState>) -> AgentInstallStatus {
    state.agent.stop();
    state.agent.status()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState {
            audio: AudioCaptureManager::new(),
            texthooker: TexthookerManager::new(),
            agent: ManagedAgentManager::new(),
            overlay: OverlayManager::new(),
        })
        .invoke_handler(tauri::generate_handler![
            set_overlay_mode,
            sync_overlay_bounds,
            set_click_through,
            start_window_drag,
            connect_texthooker,
            disconnect_texthooker,
            set_clipboard_watch,
            get_audio_sources,
            start_audio_capture,
            stop_audio_capture,
            get_audio_status,
            extract_audio_clip,
            get_open_windows,
            capture_vn_screenshot,
            http_fetch,
            get_agent_status,
            install_managed_agent,
            scan_vn_games,
            list_agent_scripts,
            launch_managed_agent,
            stop_managed_agent,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let state = window.state::<AppState>();
                state.audio.stop();
                state.texthooker.stop_all();
                state.agent.stop();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running KotoStream VN desktop client");
}
