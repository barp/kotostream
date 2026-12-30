use base64::Engine;
use serde::{Deserialize, Serialize};
use std::process::{Command, Stdio};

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
    pub workspace_id: Option<i64>,
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotResult {
    pub data_url: String,
    pub format: String,
    pub meta: String,
}

fn is_excluded_helper_window(class_name: &str, title: &str) -> bool {
    let cls = class_name.to_lowercase();
    let ttl = title.to_lowercase();
    cls == "kotostream-vn"
        || ttl.starts_with("kotostream vn")
        || cls == "agent.exe"
        || cls == "agent"
        || ttl == "agent"
}

fn is_non_game_desktop_app(class_name: &str) -> bool {
    let cls = class_name.to_lowercase();
    matches!(
        cls.as_str(),
        "steam"
            | "foot"
            | "alacritty"
            | "kitty"
            | "ghostty"
            | "wezterm"
            | "google-chrome"
            | "chromium"
            | "firefox"
            | "brave-browser"
            | "code"
            | "cursor"
            | "anki"
    ) || cls.starts_with("chrome-")
        || cls.contains("discord")
        || cls.contains("whatsapp")
        || cls.contains("telegram")
        || cls.contains("slack")
}

// ── Multi-compositor window discovery (Hyprland, Sway, Niri) ─────────────────

#[derive(Debug, Deserialize)]
struct HyprWorkspaceRef {
    id: i64,
}

#[derive(Debug, Deserialize)]
struct HyprClient {
    address: String,
    title: String,
    class: String,
    pid: Option<i64>,
    at: [i32; 2],
    size: [i32; 2],
    mapped: Option<bool>,
    pinned: Option<bool>,
    workspace: Option<HyprWorkspaceRef>,
}

pub fn parse_hyprland_clients(json_str: &str) -> Vec<WindowInfo> {
    let parsed: Vec<HyprClient> = match serde_json::from_str(json_str) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };

    parsed
        .into_iter()
        .filter(|c| c.mapped.unwrap_or(true) && c.size[0] > 40 && c.size[1] > 40)
        .filter(|c| !is_excluded_helper_window(&c.class, &c.title))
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
            workspace_id: c.workspace.map(|w| w.id),
            pinned: c.pinned.unwrap_or(false),
        })
        .collect()
}

pub fn find_self_window_info() -> Option<WindowInfo> {
    let my_pid = std::process::id() as i64;
    let out = Command::new("hyprctl").args(["clients", "-j"]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let parsed: Vec<HyprClient> = serde_json::from_slice(&out.stdout).ok()?;
    parsed
        .into_iter()
        .find(|c| {
            c.pid == Some(my_pid)
                || c.class.eq_ignore_ascii_case("kotostream-vn")
                || c.title.starts_with("KotoStream VN")
        })
        .map(|c| WindowInfo {
            id: c.address,
            title: c.title,
            class_name: c.class,
            x: c.at[0],
            y: c.at[1],
            width: c.size[0],
            height: c.size[1],
            workspace_id: c.workspace.map(|w| w.id),
            pinned: c.pinned.unwrap_or(false),
        })
}

pub fn get_active_workspace_id() -> Option<i64> {
    let out = Command::new("hyprctl")
        .args(["activeworkspace", "-j"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let ws: HyprWorkspaceRef = serde_json::from_slice(&out.stdout).ok()?;
    Some(ws.id)
}

pub fn switch_hyprland_workspace(workspace_id: i64) {
    let lua = format!(
        "hl.dispatch(hl.dsp.focus({{ workspace = \"{}\" }}))",
        workspace_id
    );
    let ok = Command::new("hyprctl")
        .args(["eval", &lua])
        .output()
        .map(|o| {
            o.status.success()
                && !String::from_utf8_lossy(&o.stdout).contains("error:")
                && !String::from_utf8_lossy(&o.stderr).contains("error:")
        })
        .unwrap_or(false);
    if !ok {
        let _ = Command::new("hyprctl")
            .args(["dispatch", "workspace", &workspace_id.to_string()])
            .output();
    }
}

pub fn rects_overlap(a: &WindowInfo, b: &WindowInfo) -> bool {
    a.x < b.x + b.width
        && a.x + a.width > b.x
        && a.y < b.y + b.height
        && a.y + a.height > b.y
}

fn collect_sway_nodes(node: &serde_json::Value, out: &mut Vec<WindowInfo>) {
    if let Some(pid) = node.get("pid").and_then(|v| v.as_i64()) {
        if pid > 0 {
            let visible = node
                .get("visible")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let title = node
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let class_name = node
                .get("app_id")
                .and_then(|v| v.as_str())
                .or_else(|| {
                    node.get("window_properties")
                        .and_then(|wp| wp.get("class"))
                        .and_then(|v| v.as_str())
                })
                .unwrap_or("")
                .to_string();
            if visible && !is_excluded_helper_window(&class_name, &title) {
                if let Some(rect) = node.get("rect") {
                    let x = rect.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                    let y = rect.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                    let w = rect.get("width").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                    let h = rect.get("height").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                    if w > 40 && h > 40 {
                        let id = node
                            .get("id")
                            .and_then(|v| v.as_i64())
                            .map(|i| i.to_string())
                            .unwrap_or_default();
                        out.push(WindowInfo {
                            id,
                            title: if title.is_empty() {
                                class_name.clone()
                            } else {
                                title
                            },
                            class_name,
                            x,
                            y,
                            width: w,
                            height: h,
                            workspace_id: None,
                            pinned: false,
                        });
                    }
                }
            }
        }
    }
    for key in ["nodes", "floating_nodes"] {
        if let Some(arr) = node.get(key).and_then(|v| v.as_array()) {
            for child in arr {
                collect_sway_nodes(child, out);
            }
        }
    }
}

pub fn list_windows() -> Vec<WindowInfo> {
    // 1. Hyprland
    if let Ok(out) = Command::new("hyprctl").args(["clients", "-j"]).output() {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            let windows = parse_hyprland_clients(&text);
            if !windows.is_empty() {
                return windows;
            }
        }
    }

    // 2. Sway / i3-compatible wlroots
    if let Ok(out) = Command::new("swaymsg").args(["-t", "get_tree"]).output() {
        if out.status.success() {
            if let Ok(tree) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                let mut windows = Vec::new();
                collect_sway_nodes(&tree, &mut windows);
                if !windows.is_empty() {
                    return windows;
                }
            }
        }
    }

    Vec::new()
}

pub fn format_grim_geometry(x: i32, y: i32, width: i32, height: i32) -> String {
    format!(
        "{},{} {}x{}",
        x.max(0),
        y.max(0),
        width.max(1),
        height.max(1)
    )
}

/// Automatically resolves the running visual novel window without ever showing a picker dialog.
pub fn resolve_vn_screenshot_window(
    windows: &[WindowInfo],
    window_id: Option<&str>,
    game_title: Option<&str>,
    pname: Option<&str>,
) -> Option<WindowInfo> {
    let raw_id = window_id.map(|s| s.trim()).unwrap_or("");
    if raw_id == "monitor_full" {
        return None;
    }

    // 1. Explicit window ID (if still open)
    if !raw_id.is_empty() && raw_id != "auto" && raw_id != "fullscreen" {
        if let Some(exact) = windows.iter().find(|w| w.id == raw_id) {
            return Some(exact.clone());
        }
    }

    // 2. Match by launched process name (e.g. `WoH.exe` -> `woh`)
    let pname_stem = pname
        .map(|p| p.trim().to_lowercase())
        .map(|p| p.trim_end_matches(".exe").to_string())
        .filter(|p| p.len() >= 2);
    if let Some(ref stem) = pname_stem {
        if let Some(hit) = windows.iter().find(|w| {
            if is_non_game_desktop_app(&w.class_name) {
                return false;
            }
            let wc = w.class_name.to_lowercase();
            let wt = w.title.to_lowercase();
            wc.contains(stem) || wt.contains(stem)
        }) {
            return Some(hit.clone());
        }
    }

    // 3. Match by configured game title / Mahoyo aliases
    let title_lower = game_title.unwrap_or("").trim().to_lowercase();
    let is_mahoyo = title_lower.contains("魔法使いの夜")
        || title_lower.contains("witch on the holy night")
        || title_lower.contains("mahoyo");

    if !title_lower.is_empty() {
        if let Some(hit) = windows.iter().find(|w| {
            if is_non_game_desktop_app(&w.class_name) {
                return false;
            }
            let wt = w.title.to_lowercase();
            let wc = w.class_name.to_lowercase();
            wt.contains(&title_lower)
                || wc.contains(&title_lower)
                || (is_mahoyo
                    && (wc == "steam_app_2052410"
                        || wc.contains("woh")
                        || wt.contains("魔法使いの夜")
                        || wt.contains("witch on the holy night")
                        || wt.contains("mahoyo")))
        }) {
            return Some(hit.clone());
        }
    }

    // 4. Auto-detect any running Steam/Proton game or Switch emulator
    windows
        .iter()
        .find(|w| {
            if is_non_game_desktop_app(&w.class_name) {
                return false;
            }
            let wc = w.class_name.to_lowercase();
            let wt = w.title.to_lowercase();
            wc.starts_with("steam_app_")
                || wc.ends_with(".exe")
                || wc.contains("ryujinx")
                || wc.contains("sudachi")
                || wc.contains("eden")
                || wc.contains("yuzu")
                || wc.contains("citron")
                || wc.contains("wine")
                || wc.contains("proton")
                || wt.contains("魔法使いの夜")
                || wt.contains("witch on the holy night")
        })
        .cloned()
}

/// Captures ONLY the visual novel window cleanly with zero picker dialogs.
/// The frontend makes the transparent overlay invisible for ~50ms right before invoking
/// this command, so the KotoStream overlay never appears in the captured game CG.
pub fn capture_window_screenshot(
    window_id: Option<&str>,
    game_title: Option<&str>,
    pname: Option<&str>,
    max_height: Option<u32>,
    format: Option<&str>,
) -> Result<ScreenshotResult, String> {
    let fmt = match format.unwrap_or("jpeg").to_lowercase().as_str() {
        "png" => "png",
        "webp" => "webp",
        _ => "jpeg",
    };

    let explicit_full_monitor = window_id.map(|s| s.trim()) == Some("monitor_full");
    let windows = list_windows();
    let target_win = resolve_vn_screenshot_window(&windows, window_id, game_title, pname);

    if !explicit_full_monitor && target_win.is_none() {
        return Err(
            "Could not find the visual novel window on screen. Open the game window (or select it in Settings)."
                .into(),
        );
    }

    let mut grim = Command::new("grim");
    if let Some(ref win) = target_win {
        grim.arg("-g")
            .arg(format_grim_geometry(win.x, win.y, win.width, win.height));
    }

    let grim_fmt = if fmt == "png" { "png" } else { "jpeg" };
    grim.arg("-t").arg(grim_fmt);
    if grim_fmt == "jpeg" {
        grim.arg("-q").arg("88");
    }
    grim.arg("-");

    let grim_out = grim
        .output()
        .map_err(|e| format!("Failed to invoke grim for screenshot capture: {e}"))?;

    if !grim_out.status.success() || grim_out.stdout.is_empty() {
        let stderr = String::from_utf8_lossy(&grim_out.stderr);
        return Err(format!("Screenshot capture failed: {}", stderr.trim()));
    }

    let mut final_bytes = grim_out.stdout;
    let mut final_fmt = grim_fmt.to_string();

    if max_height.unwrap_or(0) > 0 || fmt == "webp" {
        if let Ok(transcoded) =
            transcode_image_ffmpeg(&final_bytes, fmt, max_height.unwrap_or(480))
        {
            final_bytes = transcoded;
            final_fmt = fmt.to_string();
        }
    }

    let mime = match final_fmt.as_str() {
        "png" => "image/png",
        "webp" => "image/webp",
        _ => "image/jpeg",
    };

    let b64 = base64::engine::general_purpose::STANDARD.encode(&final_bytes);
    let kb = ((final_bytes.len() as f64) / 1024.0).round() as usize;
    let label = target_win
        .as_ref()
        .map(|w| w.title.clone())
        .unwrap_or_else(|| "Full Screen".to_string());

    Ok(ScreenshotResult {
        data_url: format!("data:{mime};base64,{b64}"),
        format: final_fmt.clone(),
        meta: format!("{label} · {} · {kb} KB", final_fmt.to_uppercase()),
    })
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

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn auto_detects_vn_window_by_pname_and_title_without_picker() {
        let windows = vec![
            WindowInfo {
                id: "0xaaa".into(),
                title: "Discord".into(),
                class_name: "chrome-discord".into(),
                x: 0,
                y: 0,
                width: 3440,
                height: 1440,
                workspace_id: Some(3),
                pinned: false,
            },
            WindowInfo {
                id: "0xbbb".into(),
                title: "WITCH ON THE HOLY NIGHT".into(),
                class_name: "woh.exe".into(),
                x: 5,
                y: 37,
                width: 1710,
                height: 1398,
                workspace_id: Some(2),
                pinned: false,
            },
        ];

        let by_pname =
            resolve_vn_screenshot_window(&windows, Some("auto"), Some("魔法使いの夜"), Some("WoH.exe"));
        assert_eq!(by_pname.as_ref().map(|w| w.id.as_str()), Some("0xbbb"));

        let stale =
            resolve_vn_screenshot_window(&windows, Some("0xdead"), Some("魔法使いの夜"), None);
        assert_eq!(stale.as_ref().map(|w| w.id.as_str()), Some("0xbbb"));

        assert!(resolve_vn_screenshot_window(&windows, Some("monitor_full"), None, None).is_none());
    }
}
