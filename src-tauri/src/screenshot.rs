use ashpd::desktop::screencast::{CursorMode, Screencast, SourceType};
use ashpd::desktop::{PersistMode, Session};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::os::fd::{AsRawFd, OwnedFd};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub id: String,
    pub title: String,
    pub class_name: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotResult {
    pub data_url: String,
    pub format: String,
    pub meta: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowCaptureStatus {
    pub active: bool,
    pub node_id: Option<u32>,
    pub game_title: Option<String>,
    pub has_restore_token: bool,
}

struct ActivePortalSession {
    // Kept alive so the compositor keeps the PipeWire video node running
    _proxy: Screencast<'static>,
    _session: Session<'static, Screencast<'static>>,
    pw_fd: OwnedFd,
    node_id: u32,
    game_title: String,
    size: Option<(i32, i32)>,
}

/// Generic Linux (Wayland/PipeWire) per-window screenshot capture via
/// `org.freedesktop.portal.ScreenCast` + GStreamer `pipewiresrc`.
///
/// Captures ONLY the target game window's own framebuffer directly from the compositor:
/// - KotoStream VN's overlay NEVER appears in screenshots (even while floating on top)
/// - Mouse cursor is hidden cleanly (`CursorMode::Hidden`)
/// - Works across all Linux Wayland desktops (Hyprland, KDE, GNOME, Sway, Niri, COSMIC)
/// - Persists per-game `restore_token` (`PersistMode::ExplicitlyRevoked`) so portals
///   supporting restore tokens reconnect automatically without re-prompting.
pub struct PortalCaptureManager {
    active: Mutex<Option<ActivePortalSession>>,
}

impl PortalCaptureManager {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(None),
        }
    }

    pub async fn status(&self, game_title: Option<&str>) -> WindowCaptureStatus {
        let guard = self.active.lock().await;
        let tokens = load_restore_tokens();
        let key = normalize_game_key(game_title);
        let has_restore_token = tokens.contains_key(&key);

        if let Some(ref sess) = *guard {
            WindowCaptureStatus {
                active: true,
                node_id: Some(sess.node_id),
                game_title: Some(sess.game_title.clone()),
                has_restore_token,
            }
        } else {
            WindowCaptureStatus {
                active: false,
                node_id: None,
                game_title: game_title.map(|s| s.to_string()),
                has_restore_token,
            }
        }
    }

    pub async fn stop(&self) {
        let mut guard = self.active.lock().await;
        if let Some(sess) = guard.take() {
            let _ = sess._session.close().await;
        }
    }

    /// Starts (or reuses) a PipeWire window capture stream via XDG Desktop Portal.
    /// Automatically supplies any saved `restore_token` for `game_title` unless `force_repick` is true.
    pub async fn ensure_session(
        &self,
        game_title: Option<&str>,
        force_repick: bool,
    ) -> Result<WindowCaptureStatus, String> {
        let label = game_title
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("Visual Novel")
            .to_string();
        let key = normalize_game_key(Some(&label));

        {
            let mut guard = self.active.lock().await;
            if !force_repick {
                if let Some(ref sess) = *guard {
                    return Ok(WindowCaptureStatus {
                        active: true,
                        node_id: Some(sess.node_id),
                        game_title: Some(sess.game_title.clone()),
                        has_restore_token: load_restore_tokens().contains_key(&key),
                    });
                }
            } else if let Some(old) = guard.take() {
                let _ = old._session.close().await;
            }
        }

        let saved_token = if force_repick {
            None
        } else {
            load_restore_tokens().get(&key).cloned()
        };

        let proxy = Screencast::new()
            .await
            .map_err(|e| format!("XDG Desktop Portal ScreenCast unavailable: {e}"))?;
        let session = proxy
            .create_session()
            .await
            .map_err(|e| format!("Failed to create ScreenCast portal session: {e}"))?;

        proxy
            .select_sources(
                &session,
                CursorMode::Hidden,
                SourceType::Window.into(),
                false,
                saved_token.as_deref(),
                PersistMode::ExplicitlyRevoked,
            )
            .await
            .map_err(|e| format!("Failed to configure ScreenCast window source: {e}"))?
            .response()
            .map_err(|e| format!("ScreenCast source selection rejected: {e}"))?;

        let response = proxy
            .start(&session, None)
            .await
            .map_err(|e| format!("Failed to start ScreenCast portal: {e}"))?
            .response()
            .map_err(|e| format!("Window capture was cancelled ({e})"))?;

        let stream = response
            .streams()
            .first()
            .ok_or_else(|| "No window stream was returned by the desktop portal".to_string())?;
        let node_id = stream.pipe_wire_node_id();
        let size = stream.size();

        if let Some(tok) = response.restore_token() {
            save_restore_token(&key, tok);
        }

        let pw_fd = proxy
            .open_pipe_wire_remote(&session)
            .await
            .map_err(|e| format!("Failed to open PipeWire remote FD: {e}"))?;

        let mut guard = self.active.lock().await;
        *guard = Some(ActivePortalSession {
            _proxy: proxy,
            _session: session,
            pw_fd,
            node_id,
            game_title: label.clone(),
            size,
        });

        Ok(WindowCaptureStatus {
            active: true,
            node_id: Some(node_id),
            game_title: Some(label),
            has_restore_token: load_restore_tokens().contains_key(&key),
        })
    }

    /// Captures a single clean frame directly from the game window's PipeWire video node.
    /// Automatically initializes the portal session if not yet active, and self-heals once
    /// if the previous game window closed.
    pub async fn capture_frame(
        &self,
        game_title: Option<&str>,
        max_height: Option<u32>,
        format: Option<&str>,
    ) -> Result<ScreenshotResult, String> {
        let fmt = match format.unwrap_or("jpeg").to_lowercase().as_str() {
            "png" => "png",
            "webp" => "webp",
            _ => "jpeg",
        };

        // Ensure a portal capture session is active (reuses saved restore_token when supported)
        self.ensure_session(game_title, false).await?;

        // First capture attempt
        let first_attempt = self.grab_from_active_session(fmt, max_height).await;
        match first_attempt {
            Ok(res) => Ok(res),
            Err(_) => {
                // The game window may have closed/restarted; re-establish portal stream once
                self.stop().await;
                self.ensure_session(game_title, false).await?;
                self.grab_from_active_session(fmt, max_height).await
            }
        }
    }

    async fn grab_from_active_session(
        &self,
        fmt: &str,
        max_height: Option<u32>,
    ) -> Result<ScreenshotResult, String> {
        let (dup_fd, node_id, label, dims) = {
            let guard = self.active.lock().await;
            let sess = guard
                .as_ref()
                .ok_or_else(|| "No active game window capture session".to_string())?;
            let dup_fd = dup_inheritable_fd(sess.pw_fd.as_raw_fd())?;
            (dup_fd, sess.node_id, sess.game_title.clone(), sess.size)
        };

        let fmt_owned = fmt.to_string();
        let max_h = max_height.unwrap_or(480);

        let result = tokio::task::spawn_blocking(move || {
            grab_single_frame_gstreamer(dup_fd, node_id, &fmt_owned, max_h)
        })
        .await
        .map_err(|e| format!("Screenshot worker panicked: {e}"))??;

        let (final_bytes, final_fmt) = result;
        let mime = match final_fmt.as_str() {
            "png" => "image/png",
            "webp" => "image/webp",
            _ => "image/jpeg",
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&final_bytes);
        let kb = ((final_bytes.len() as f64) / 1024.0).round() as usize;
        let dim_note = dims
            .map(|(w, h)| format!(" {w}×{h}"))
            .unwrap_or_default();

        Ok(ScreenshotResult {
            data_url: format!("data:{mime};base64,{b64}"),
            format: final_fmt.clone(),
            meta: format!(
                "{label}{dim_note} (PipeWire) · {} · {kb} KB",
                final_fmt.to_uppercase()
            ),
        })
    }
}

/// Duplicates `raw_fd` without `O_CLOEXEC` so a child `gst-launch-1.0` process can inherit it.
fn dup_inheritable_fd(raw_fd: i32) -> Result<i32, String> {
    let dup_fd = unsafe { libc::dup(raw_fd) };
    if dup_fd < 0 {
        return Err("Failed to duplicate PipeWire remote FD".into());
    }
    let flags = unsafe { libc::fcntl(dup_fd, libc::F_GETFD) };
    if flags >= 0 {
        let _ = unsafe { libc::fcntl(dup_fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) };
    }
    Ok(dup_fd)
}

fn grab_single_frame_gstreamer(
    dup_fd: i32,
    node_id: u32,
    fmt: &str,
    max_height: u32,
) -> Result<(Vec<u8>, String), String> {
    let gst_fmt = if fmt == "png" { "png" } else { "jpeg" };
    let encoder = if gst_fmt == "png" {
        "pngenc"
    } else {
        "jpegenc quality=90"
    };

    let mut args: Vec<String> = vec![
        "-q".to_string(),
        "pipewiresrc".to_string(),
        format!("fd={dup_fd}"),
        format!("path={node_id}"),
        "num-buffers=1".to_string(),
        "do-timestamp=true".to_string(),
        "!".to_string(),
        "videoconvert".to_string(),
        "!".to_string(),
    ];
    for part in encoder.split_whitespace() {
        args.push(part.to_string());
    }
    args.push("!".to_string());
    args.push("fdsink".to_string());
    args.push("fd=1".to_string());

    let output_res = Command::new("gst-launch-1.0")
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();

    // Always close our parent copy of the duplicated FD
    unsafe {
        libc::close(dup_fd);
    }

    let out = output_res
        .map_err(|e| format!("Failed to launch gst-launch-1.0 for PipeWire capture: {e}"))?;

    if !out.status.success() || out.stdout.is_empty() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "PipeWire window frame capture failed: {}",
            stderr.trim()
        ));
    }

    let mut final_bytes = out.stdout;
    let mut final_fmt = gst_fmt.to_string();

    // Optional downscale or WebP transcode via ffmpeg (in-memory pipe, zero temp files)
    if max_height > 0 || fmt == "webp" {
        if let Ok(transcoded) = transcode_image_ffmpeg(&final_bytes, fmt, max_height) {
            final_bytes = transcoded;
            final_fmt = fmt.to_string();
        }
    }

    Ok((final_bytes, final_fmt))
}

fn transcode_image_ffmpeg(
    input_bytes: &[u8],
    format: &str,
    max_height: u32,
) -> Result<Vec<u8>, String> {
    use std::io::Write;

    let (codec, out_fmt) = match format {
        "png" => ("png", "image2pipe"),
        "webp" => ("libwebp", "webp"),
        _ => ("mjpeg", "image2pipe"),
    };

    let scale_filter = if max_height > 0 {
        format!("scale=-2:'min({max_height},ih)'")
    } else {
        "null".to_string()
    };

    let mut child = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-vf",
            &scale_filter,
            "-frames:v",
            "1",
            "-c:v",
            codec,
            "-f",
            out_fmt,
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("ffmpeg spawn failed: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input_bytes);
    }

    let out = child
        .wait_with_output()
        .map_err(|e| format!("ffmpeg wait failed: {e}"))?;

    if out.status.success() && !out.stdout.is_empty() {
        Ok(out.stdout)
    } else {
        Err("ffmpeg image transcode failed".into())
    }
}

// ── Per-game XDG Portal restore_token persistence ────────────────────────────

pub fn normalize_game_key(game_title: Option<&str>) -> String {
    let raw = game_title.unwrap_or("default").trim().to_lowercase();
    if raw.is_empty() {
        "default".to_string()
    } else {
        raw
    }
}

fn portal_tokens_path() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join("kotostream-vn")
                .join("portal_tokens.json");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home)
        .join(".local")
        .join("share")
        .join("kotostream-vn")
        .join("portal_tokens.json")
}

fn load_restore_tokens() -> HashMap<String, String> {
    let path = portal_tokens_path();
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_restore_token(game_key: &str, token: &str) {
    let path = portal_tokens_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut map = load_restore_tokens();
    map.insert(game_key.to_string(), token.to_string());
    if let Ok(json) = serde_json::to_string_pretty(&map) {
        let _ = fs::write(path, json);
    }
}

// ── Window discovery helper (used by Managed Agent & Overlay snapping) ───────

#[derive(Debug, Deserialize)]
struct HyprClient {
    address: String,
    title: String,
    class: String,
    at: [i32; 2],
    size: [i32; 2],
    mapped: Option<bool>,
}

pub fn parse_hyprland_clients(json_str: &str) -> Vec<WindowInfo> {
    let parsed: Vec<HyprClient> = match serde_json::from_str(json_str) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };

    parsed
        .into_iter()
        .filter(|c| c.mapped.unwrap_or(true) && c.size[0] > 40 && c.size[1] > 40)
        .filter(|c| {
            let cls = c.class.to_lowercase();
            let ttl = c.title.to_lowercase();
            !(cls == "kotostream-vn"
                || ttl.starts_with("kotostream vn")
                || cls == "agent.exe"
                || cls == "agent"
                || ttl == "agent")
        })
        .map(|c| WindowInfo {
            id: c.address,
            title: if c.title.is_empty() {
                c.class.clone()
            } else {
                c.title
            },
            class_name: c.class,
            x: c.at[0],
            y: c.at[1],
            width: c.size[0],
            height: c.size[1],
        })
        .collect()
}

pub fn list_windows() -> Vec<WindowInfo> {
    if let Ok(out) = Command::new("hyprctl").args(["clients", "-j"]).output() {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            let windows = parse_hyprland_clients(&text);
            if !windows.is_empty() {
                return windows;
            }
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_game_keys_for_portal_restore_tokens() {
        assert_eq!(normalize_game_key(Some("  魔法使いの夜  ")), "魔法使いの夜");
        assert_eq!(normalize_game_key(Some("WITCH ON THE HOLY NIGHT")), "witch on the holy night");
        assert_eq!(normalize_game_key(None), "default");
        assert_eq!(normalize_game_key(Some("   ")), "default");
    }

    #[test]
    fn parses_window_list_and_excludes_self_and_agent() {
        let sample = r#"[
            {"address":"0x111","title":"魔法使いの夜","class":"steam_app_2052410","at":[5,37],"size":[1710,1398],"mapped":true},
            {"address":"0x222","title":"KotoStream VN","class":"kotostream-vn","at":[1725,37],"size":[1710,1398],"mapped":true},
            {"address":"0x444","title":"Agent","class":"agent.exe","at":[0,0],"size":[764,774],"mapped":true}
        ]"#;
        let wins = parse_hyprland_clients(sample);
        assert_eq!(wins.len(), 1);
        assert_eq!(wins[0].title, "魔法使いの夜");
    }
}
