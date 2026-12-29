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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotResult {
    pub data_url: String,
    pub format: String,
    pub meta: String,
}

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
        .filter(|c| !c.class.eq_ignore_ascii_case("kotostream-vn") && !c.title.starts_with("KotoStream VN"))
        .map(|c| WindowInfo {
            id: c.address,
            title: if c.title.is_empty() { c.class.clone() } else { c.title },
            class_name: c.class,
            x: c.at[0],
            y: c.at[1],
            width: c.size[0],
            height: c.size[1],
        })
        .collect()
}

pub fn format_grim_geometry(x: i32, y: i32, width: i32, height: i32) -> String {
    format!("{},{} {}x{}", x.max(0), y.max(0), width.max(1), height.max(1))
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

    Vec::new()
}

/// Captures a clean screenshot of the specified window (or full screen when `window_id` is None).
/// Uses `grim` on Wayland and optionally downscales via `ffmpeg` to respect `max_height`.
pub fn capture_window_screenshot(
    window_id: Option<&str>,
    max_height: Option<u32>,
    format: Option<&str>,
) -> Result<ScreenshotResult, String> {
    let fmt = match format.unwrap_or("jpeg").to_lowercase().as_str() {
        "png" => "png",
        "webp" => "webp",
        _ => "jpeg",
    };

    let target_win = window_id
        .filter(|id| !id.trim().is_empty() && *id != "fullscreen")
        .and_then(|id| list_windows().into_iter().find(|w| w.id == id));

    let mut grim = Command::new("grim");
    if let Some(ref win) = target_win {
        grim.arg("-g")
            .arg(format_grim_geometry(win.x, win.y, win.width, win.height));
    }

    // grim natively writes png or jpeg to stdout (`-`)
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

    // Optional resize or WebP transcode using ffmpeg (in-memory pipe, zero temp files)
    let needs_ffmpeg = max_height.unwrap_or(0) > 0 || fmt == "webp";
    if needs_ffmpeg {
        if let Ok(transcoded) = transcode_image_ffmpeg(&final_bytes, fmt, max_height.unwrap_or(480)) {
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
        .unwrap_or_else(|| "Screen".to_string());

    Ok(ScreenshotResult {
        data_url: format!("data:{mime};base64,{b64}"),
        format: final_fmt.clone(),
        meta: format!("{label} · {} · {kb} KB", final_fmt.to_uppercase()),
    })
}

fn transcode_image_ffmpeg(input_bytes: &[u8], format: &str, max_height: u32) -> Result<Vec<u8>, String> {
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
    fn parses_hyprland_clients_and_filters_self() {
        let sample = r#"[
            {"address":"0x111","title":"魔法使いの夜","class":"steam_app_2052410","at":[0,0],"size":[1920,1080],"mapped":true},
            {"address":"0x222","title":"KotoStream VN","class":"kotostream-vn","at":[100,800],"size":[900,220],"mapped":true},
            {"address":"0x333","title":"tiny","class":"x","at":[0,0],"size":[10,10],"mapped":true}
        ]"#;
        let wins = parse_hyprland_clients(sample);
        assert_eq!(wins.len(), 1);
        assert_eq!(wins[0].id, "0x111");
        assert_eq!(wins[0].title, "魔法使いの夜");
        assert_eq!(format_grim_geometry(wins[0].x, wins[0].y, wins[0].width, wins[0].height), "0,0 1920x1080");
    }
}
