use futures_util::StreamExt;
use serde::Serialize;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VnLineEvent {
    pub raw_text: String,
    pub source: String, // "websocket" | "clipboard"
    pub received_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TexthookerStatusEvent {
    pub state: String, // "disconnected" | "connecting" | "connected" | "error"
    pub url: String,
    pub message: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Extracts raw text payload from Agent / Textractor / LunaTranslator WebSocket messages.
/// Filters out Agent's secondary `type: "translate"` echoes so only original hooked lines enter.
pub fn extract_ws_payload(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.starts_with('{') && trimmed.ends_with('}') {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if val.get("type").and_then(|v| v.as_str()) == Some("translate") {
                return None;
            }
            for key in ["sentence", "text", "line", "content", "message"] {
                if let Some(s) = val.get(key).and_then(|v| v.as_str()) {
                    let s = s.trim();
                    if !s.is_empty() {
                        return Some(s.to_string());
                    }
                }
            }
        }
    }

    Some(trimmed.to_string())
}

pub struct TexthookerManager {
    ws_stop: Arc<Mutex<Option<watch::Sender<bool>>>>,
    clip_stop: Arc<Mutex<Option<watch::Sender<bool>>>>,
}

impl TexthookerManager {
    pub fn new() -> Self {
        Self {
            ws_stop: Arc::new(Mutex::new(None)),
            clip_stop: Arc::new(Mutex::new(None)),
        }
    }

    pub fn disconnect_ws(&self) {
        if let Ok(mut guard) = self.ws_stop.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(true);
            }
        }
    }

    pub fn connect_ws(&self, app: AppHandle, url: String) {
        self.disconnect_ws();

        let (stop_tx, mut stop_rx) = watch::channel(false);
        if let Ok(mut guard) = self.ws_stop.lock() {
            *guard = Some(stop_tx);
        }

        tauri::async_runtime::spawn(async move {
            let mut backoff_ms = 1000u64;

            loop {
                if *stop_rx.borrow() {
                    break;
                }

                let _ = app.emit(
                    "vn:ws-status",
                    TexthookerStatusEvent {
                        state: "connecting".into(),
                        url: url.clone(),
                        message: None,
                    },
                );

                let connect_fut = tokio_tungstenite::connect_async(&url);
                let ws_result = tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() { break; }
                        continue;
                    }
                    res = connect_fut => res,
                };

                match ws_result {
                    Ok((ws_stream, _)) => {
                        backoff_ms = 1000;
                        let _ = app.emit(
                            "vn:ws-status",
                            TexthookerStatusEvent {
                                state: "connected".into(),
                                url: url.clone(),
                                message: None,
                            },
                        );

                        let (_write, mut read) = ws_stream.split();
                        loop {
                            tokio::select! {
                                _ = stop_rx.changed() => {
                                    if *stop_rx.borrow() { break; }
                                }
                                next_msg = read.next() => {
                                    match next_msg {
                                        Some(Ok(Message::Text(txt))) => {
                                            if let Some(cleaned) = extract_ws_payload(&txt) {
                                                let _ = app.emit(
                                                    "vn:line",
                                                    VnLineEvent {
                                                        raw_text: cleaned,
                                                        source: "websocket".into(),
                                                        received_at_ms: now_ms(),
                                                    },
                                                );
                                            }
                                        }
                                        Some(Ok(Message::Binary(bin))) => {
                                            if let Ok(txt) = String::from_utf8(bin.to_vec()) {
                                                if let Some(cleaned) = extract_ws_payload(&txt) {
                                                    let _ = app.emit(
                                                        "vn:line",
                                                        VnLineEvent {
                                                            raw_text: cleaned,
                                                            source: "websocket".into(),
                                                            received_at_ms: now_ms(),
                                                        },
                                                    );
                                                }
                                            }
                                        }
                                        Some(Ok(Message::Close(_))) | None => break,
                                        Some(Err(_)) => break,
                                        _ => {}
                                    }
                                }
                            }
                        }
                    }
                    Err(err) => {
                        let _ = app.emit(
                            "vn:ws-status",
                            TexthookerStatusEvent {
                                state: "error".into(),
                                url: url.clone(),
                                message: Some(format!("Waiting for texthooker ({err})")),
                            },
                        );
                    }
                }

                if *stop_rx.borrow() {
                    break;
                }

                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() { break; }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                }
                backoff_ms = (backoff_ms * 2).min(5000);
            }

            let _ = app.emit(
                "vn:ws-status",
                TexthookerStatusEvent {
                    state: "disconnected".into(),
                    url,
                    message: None,
                },
            );
        });
    }

    pub fn set_clipboard_watch(&self, app: AppHandle, enabled: bool) {
        if let Ok(mut guard) = self.clip_stop.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(true);
            }
        }
        if !enabled {
            return;
        }

        let (stop_tx, mut stop_rx) = watch::channel(false);
        if let Ok(mut guard) = self.clip_stop.lock() {
            *guard = Some(stop_tx);
        }

        tauri::async_runtime::spawn(async move {
            let mut last_seen = read_system_clipboard().unwrap_or_default();
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() { break; }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(350)) => {
                        if let Some(current) = read_system_clipboard() {
                            let trimmed = current.trim();
                            if !trimmed.is_empty() && trimmed != last_seen {
                                last_seen = trimmed.to_string();
                                let _ = app.emit(
                                    "vn:line",
                                    VnLineEvent {
                                        raw_text: last_seen.clone(),
                                        source: "clipboard".into(),
                                        received_at_ms: now_ms(),
                                    },
                                );
                            }
                        }
                    }
                }
            }
        });
    }

    pub fn stop_all(&self) {
        self.disconnect_ws();
        if let Ok(mut guard) = self.clip_stop.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(true);
            }
        }
    }
}

fn read_system_clipboard() -> Option<String> {
    // Wayland first (wl-paste), then X11 fallback (xclip)
    if let Ok(out) = std::process::Command::new("wl-paste")
        .args(["--no-newline", "--type", "text/plain;charset=utf-8"])
        .output()
    {
        if out.status.success() {
            return Some(String::from_utf8_lossy(&out.stdout).to_string());
        }
    }
    if let Ok(out) = std::process::Command::new("xclip")
        .args(["-o", "-selection", "clipboard"])
        .output()
    {
        if out.status.success() {
            return Some(String::from_utf8_lossy(&out.stdout).to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_agent_and_plain_payloads() {
        assert_eq!(
            extract_ws_payload(r#"{"sentence":"魔法使いの夜へようこそ。","type":"copyText"}"#),
            Some("魔法使いの夜へようこそ。".to_string())
        );
        assert_eq!(
            extract_ws_payload(r#"{"sentence":"Welcome to Witch on the Holy Night.","type":"translate"}"#),
            None
        );
        assert_eq!(
            extract_ws_payload(r#"{"text":"青子「ちょっと待ってよ」"}"#),
            Some("青子「ちょっと待ってよ」".to_string())
        );
        assert_eq!(
            extract_ws_payload("  単純なテキスト  "),
            Some("単純なテキスト".to_string())
        );
        assert_eq!(extract_ws_payload("   "), None);
    }
}
