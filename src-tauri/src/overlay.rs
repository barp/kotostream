use crate::screenshot::WindowInfo;
use serde::{Deserialize, Serialize};
use std::process::Command;
use std::sync::Mutex;
use tauri::{LogicalPosition, LogicalSize, WebviewWindow};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OverlayAnchor {
    Bottom,
    Top,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OverlayStage {
    Compact,
    Popover,
    Modal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub matched_target: String,
}

#[derive(Debug, Default)]
pub struct OverlayState {
    was_floating: Option<bool>,
    was_pinned: Option<bool>,
    saved_reader_rect: Option<(i32, i32, i32, i32)>,
}

pub struct OverlayManager {
    state: Mutex<OverlayState>,
}

impl OverlayManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(OverlayState::default()),
        }
    }

    pub fn enter_overlay(
        &self,
        window: &WebviewWindow,
        target_window_id: Option<&str>,
        anchor: OverlayAnchor,
        stage: OverlayStage,
    ) -> Result<OverlayRect, String> {
        let self_hypr = find_self_hypr_client();
        if let Ok(mut st) = self.state.lock() {
            if st.was_floating.is_none() {
                if let Some(ref c) = self_hypr {
                    st.was_floating = Some(c.floating);
                    st.was_pinned = Some(c.pinned);
                    st.saved_reader_rect = Some((c.x, c.y, c.width, c.height));
                }
            }
        }

        window
            .set_decorations(false)
            .map_err(|e| format!("Failed to hide decorations: {e}"))?;
        window
            .set_always_on_top(true)
            .map_err(|e| format!("Failed to set always-on-top: {e}"))?;

        self.apply_bounds(window, target_window_id, anchor, stage, true)
    }

    pub fn sync_bounds(
        &self,
        window: &WebviewWindow,
        target_window_id: Option<&str>,
        anchor: OverlayAnchor,
        stage: OverlayStage,
    ) -> Result<OverlayRect, String> {
        self.apply_bounds(window, target_window_id, anchor, stage, false)
    }

    pub fn exit_overlay(&self, window: &WebviewWindow) -> Result<(), String> {
        let _ = window.set_ignore_cursor_events(false);
        window
            .set_always_on_top(false)
            .map_err(|e| format!("Failed to clear always-on-top: {e}"))?;
        window
            .set_decorations(true)
            .map_err(|e| format!("Failed to restore decorations: {e}"))?;

        let (was_floating, was_pinned, saved_rect) = {
            let mut st = self.state.lock().unwrap();
            (
                st.was_floating.take(),
                st.was_pinned.take(),
                st.saved_reader_rect.take(),
            )
        };

        if let Some(self_hypr) = find_self_hypr_client() {
            // Re-enable normal compositor blur/shadow/border/hyprbar on exit
            set_hypr_overlay_props(&self_hypr.address, false);

            let unpin = self_hypr.pinned && !was_pinned.unwrap_or(false);
            let retile = was_floating == Some(false) && self_hypr.floating;

            let mut lua_lines: Vec<String> = vec![format!(
                "local w = hl.get_window(\"address:{}\")",
                self_hypr.address
            )];
            lua_lines.push("if not w then return end".to_string());
            lua_lines.push("hl.dispatch(hl.dsp.window.tag({ tag = \"-pip\", window = w }))".to_string());
            if unpin {
                lua_lines.push("hl.dispatch(hl.dsp.window.pin({ window = w }))".to_string());
            }
            if retile {
                lua_lines.push(
                    "hl.dispatch(hl.dsp.window.float({ action = \"off\", window = w }))"
                        .to_string(),
                );
            } else if let Some((x, y, w, h)) = saved_rect {
                lua_lines.push(format!(
                    "hl.dispatch(hl.dsp.window.resize({{ x = {}, y = {}, relative = false, window = w }}))",
                    w.max(700),
                    h.max(520)
                ));
                lua_lines.push(format!(
                    "hl.dispatch(hl.dsp.window.move({{ x = {}, y = {}, relative = false, window = w }}))",
                    x, y
                ));
            }

            if run_hyprctl_eval(&lua_lines.join("; ")).is_err() {
                // Legacy Hyprland (<0.57) fallback
                let mut cmds = Vec::new();
                if unpin {
                    cmds.push(format!("dispatch pin address:{}", self_hypr.address));
                }
                if retile {
                    cmds.push(format!("dispatch settiled address:{}", self_hypr.address));
                }
                if !cmds.is_empty() {
                    let _ = run_hyprctl_batch(&cmds);
                }
            }
        } else {
            let _ = window.set_size(LogicalSize::new(1020.0, 720.0));
        }

        Ok(())
    }

    fn apply_bounds(
        &self,
        window: &WebviewWindow,
        target_window_id: Option<&str>,
        anchor: OverlayAnchor,
        stage: OverlayStage,
        ensure_float_pin: bool,
    ) -> Result<OverlayRect, String> {
        let target = resolve_target_rect(target_window_id);
        let rect = compute_overlay_rect(&target, anchor, stage);

        if let Some(self_hypr) = find_self_hypr_client() {
            // Disable Hyprland compositor blur, shadow, border, animations, and hyprbars titlebar
            set_hypr_overlay_props(&self_hypr.address, true);

            let mut lua_lines: Vec<String> = vec![format!(
                "local w = hl.get_window(\"address:{}\")",
                self_hypr.address
            )];
            lua_lines.push("if not w then return end".to_string());
            lua_lines.push("hl.dispatch(hl.dsp.window.tag({ tag = \"+pip\", window = w }))".to_string());

            if ensure_float_pin {
                if !self_hypr.floating {
                    lua_lines.push(
                        "hl.dispatch(hl.dsp.window.float({ action = \"on\", window = w }))"
                            .to_string(),
                    );
                }
                if !self_hypr.pinned {
                    lua_lines.push("hl.dispatch(hl.dsp.window.pin({ window = w }))".to_string());
                }
            }
            lua_lines.push(format!(
                "hl.dispatch(hl.dsp.window.resize({{ x = {}, y = {}, relative = false, window = w }}))",
                rect.width, rect.height
            ));
            lua_lines.push(format!(
                "hl.dispatch(hl.dsp.window.move({{ x = {}, y = {}, relative = false, window = w }}))",
                rect.x, rect.y
            ));

            if run_hyprctl_eval(&lua_lines.join("; ")).is_err() {
                // Legacy Hyprland (<0.57) fallback
                let mut cmds = Vec::new();
                if ensure_float_pin {
                    if !self_hypr.floating {
                        cmds.push(format!("dispatch setfloating address:{}", self_hypr.address));
                    }
                    if !self_hypr.pinned {
                        cmds.push(format!("dispatch pin address:{}", self_hypr.address));
                    }
                }
                cmds.push(format!(
                    "dispatch resizewindowpixel exact {} {},address:{}",
                    rect.width, rect.height, self_hypr.address
                ));
                cmds.push(format!(
                    "dispatch movewindowpixel exact {} {},address:{}",
                    rect.x, rect.y, self_hypr.address
                ));
                let _ = run_hyprctl_batch(&cmds);
            }
        } else {
            let _ = window.set_size(LogicalSize::new(rect.width as f64, rect.height as f64));
            let _ = window.set_position(LogicalPosition::new(rect.x as f64, rect.y as f64));
        }

        Ok(rect)
    }
}

/// Disables/restores Hyprland compositor blur, drop shadow, animations, border, and hyprbars
/// on the overlay window so empty transparent pixels stay 100% crystal-clear over VN artwork.
fn set_hypr_overlay_props(address: &str, overlay_active: bool) {
    let addr = format!("address:{address}");
    let (bool_val, border_size) = if overlay_active {
        ("true", "0")
    } else {
        ("false", "2")
    };
    for prop in ["no_blur", "no_shadow", "no_anim"] {
        let _ = Command::new("hyprctl")
            .args(["setprop", &addr, prop, bool_val])
            .output();
    }
    let _ = Command::new("hyprctl")
        .args(["setprop", &addr, "border_size", border_size])
        .output();
    // Apply hyprbars:no_bar + no_blur via Hyprland 0.57 Lua set_prop/window_rule too
    let lua = if overlay_active {
        format!(
            "local w = hl.get_window(\"{addr}\"); if w then hl.dispatch(hl.dsp.window.set_prop({{ prop = \"no_blur\", value = true, window = w }})); hl.dispatch(hl.dsp.window.set_prop({{ prop = \"no_shadow\", value = true, window = w }})); hl.dispatch(hl.dsp.window.set_prop({{ prop = \"no_anim\", value = true, window = w }})); hl.dispatch(hl.dsp.window.set_prop({{ prop = \"border_size\", value = 0, window = w }})) end"
        )
    } else {
        format!(
            "local w = hl.get_window(\"{addr}\"); if w then hl.dispatch(hl.dsp.window.set_prop({{ prop = \"no_blur\", value = false, window = w }})); hl.dispatch(hl.dsp.window.set_prop({{ prop = \"no_shadow\", value = false, window = w }})); hl.dispatch(hl.dsp.window.set_prop({{ prop = \"no_anim\", value = false, window = w }})) end"
        )
    };
    let _ = run_hyprctl_eval(&lua);
}

/// Computes a sleek, non-intrusive subtitle overlay strip matched to the target VN window.
pub fn compute_overlay_rect(
    target: &WindowInfo,
    anchor: OverlayAnchor,
    stage: OverlayStage,
) -> OverlayRect {
    let margin_x = 24;
    let margin_y = 18;
    let max_usable_w = (target.width - margin_x * 2).max(460);
    let max_usable_h = (target.height - margin_y * 2).max(140);

    let desired_w = match stage {
        OverlayStage::Modal => ((target.width as f64) * 0.72).round() as i32,
        _ => ((target.width as f64) * 0.84).round() as i32,
    };
    let width = desired_w.clamp(520, max_usable_w.min(1260));

    let desired_h = match stage {
        OverlayStage::Compact => 156,
        OverlayStage::Popover => 495,
        OverlayStage::Modal => 700,
    };
    let height = desired_h.min(max_usable_h);

    let x = target.x + (target.width - width) / 2;
    let y = match anchor {
        OverlayAnchor::Bottom => target.y + target.height - height - margin_y,
        OverlayAnchor::Top => target.y + margin_y,
    };

    OverlayRect {
        x: x.max(target.x),
        y: y.max(target.y),
        width,
        height,
        matched_target: target.title.clone(),
    }
}

#[derive(Debug, Deserialize)]
struct HyprClientFull {
    address: String,
    title: String,
    class: String,
    pid: Option<i64>,
    at: [i32; 2],
    size: [i32; 2],
    floating: bool,
    pinned: bool,
    mapped: Option<bool>,
}

#[derive(Debug, Clone)]
struct SelfHyprWindow {
    address: String,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    floating: bool,
    pinned: bool,
}

#[derive(Debug, Deserialize)]
struct HyprMonitor {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    focused: Option<bool>,
    name: String,
}

fn query_hypr_clients() -> Vec<HyprClientFull> {
    let Ok(out) = Command::new("hyprctl").args(["clients", "-j"]).output() else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    serde_json::from_slice(&out.stdout).unwrap_or_default()
}

fn find_self_hypr_client() -> Option<SelfHyprWindow> {
    let my_pid = std::process::id() as i64;
    let clients = query_hypr_clients();
    clients
        .into_iter()
        .find(|c| {
            c.pid == Some(my_pid)
                || c.class.eq_ignore_ascii_case("kotostream-vn")
                || c.title.starts_with("KotoStream VN")
        })
        .map(|c| SelfHyprWindow {
            address: c.address,
            x: c.at[0],
            y: c.at[1],
            width: c.size[0],
            height: c.size[1],
            floating: c.floating,
            pinned: c.pinned,
        })
}

fn resolve_target_rect(target_window_id: Option<&str>) -> WindowInfo {
    let clients = query_hypr_clients();
    let my_pid = std::process::id() as i64;

    let to_win = |c: &HyprClientFull| WindowInfo {
        id: c.address.clone(),
        title: if c.title.is_empty() {
            c.class.clone()
        } else {
            c.title.clone()
        },
        class_name: c.class.clone(),
        x: c.at[0],
        y: c.at[1],
        width: c.size[0],
        height: c.size[1],
        workspace_id: None,
        pinned: c.pinned,
    };

    // 1. Exact selected screenshot/game window ID
    if let Some(id) = target_window_id.filter(|s| !s.trim().is_empty() && *s != "fullscreen") {
        if let Some(found) = clients.iter().find(|c| c.address == id) {
            return to_win(found);
        }
    }

    // 2. Auto-detect any running Steam game or Switch emulator (excluding KotoStream & Agent)
    if let Some(vn_win) = clients.iter().find(|c| {
        if c.pid == Some(my_pid) || !c.mapped.unwrap_or(true) || c.size[0] < 200 || c.size[1] < 200
        {
            return false;
        }
        let cls = c.class.to_lowercase();
        let ttl = c.title.to_lowercase();
        if cls == "kotostream-vn" || ttl.starts_with("kotostream") || ttl == "agent" {
            return false;
        }
        cls.starts_with("steam_app_")
            || ttl.contains("魔法使いの夜")
            || ttl.contains("witch on the holy night")
            || cls.contains("ryujinx")
            || cls.contains("sudachi")
            || cls.contains("eden")
            || cls.contains("yuzu")
            || cls.contains("woh")
    }) {
        return to_win(vn_win);
    }

    // 3. Fallback to focused Hyprland monitor geometry
    if let Ok(out) = Command::new("hyprctl").args(["monitors", "-j"]).output() {
        if out.status.success() {
            if let Ok(monitors) = serde_json::from_slice::<Vec<HyprMonitor>>(&out.stdout) {
                if let Some(mon) = monitors
                    .iter()
                    .find(|m| m.focused.unwrap_or(false))
                    .or_else(|| monitors.first())
                {
                    return WindowInfo {
                        id: mon.name.clone(),
                        title: format!("Monitor {}", mon.name),
                        class_name: "monitor".to_string(),
                        x: mon.x,
                        y: mon.y,
                        width: mon.width,
                        height: mon.height,
                        workspace_id: None,
                        pinned: false,
                    };
                }
            }
        }
    }

    WindowInfo {
        id: "default".to_string(),
        title: "Screen".to_string(),
        class_name: "screen".to_string(),
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        workspace_id: None,
        pinned: false,
    }
}

fn run_hyprctl_eval(lua_code: &str) -> Result<(), String> {
    let out = Command::new("hyprctl")
        .args(["eval", lua_code])
        .output()
        .map_err(|e| format!("Failed to invoke hyprctl eval: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if !out.status.success() || stdout.contains("error:") || stderr.contains("error:") {
        return Err(format!("hyprctl eval failed: {stdout} {stderr}"));
    }
    Ok(())
}

fn run_hyprctl_batch(commands: &[String]) -> Result<(), String> {
    let batch = commands.join(" ; ");
    let out = Command::new("hyprctl")
        .args(["--batch", &batch])
        .output()
        .map_err(|e| format!("Failed to invoke hyprctl: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_bottom_and_top_anchored_rects_matching_vn_window() {
        let vn = WindowInfo {
            id: "0x123".into(),
            title: "魔法使いの夜".into(),
            class_name: "steam_app_2052410".into(),
            x: 760,
            y: 180,
            width: 1920,
            height: 1080,
            workspace_id: Some(2),
            pinned: false,
        };

        let compact = compute_overlay_rect(&vn, OverlayAnchor::Bottom, OverlayStage::Compact);
        let popover = compute_overlay_rect(&vn, OverlayAnchor::Bottom, OverlayStage::Popover);

        // Both keep the exact same bottom edge so the Japanese line never jumps when hovering!
        assert_eq!(compact.y + compact.height, popover.y + popover.height);
        assert_eq!(compact.width, 1260);
        assert_eq!(compact.height, 156);
        assert_eq!(popover.height, 495);
        assert_eq!(compact.x, 760 + (1920 - 1260) / 2);

        let top_compact = compute_overlay_rect(&vn, OverlayAnchor::Top, OverlayStage::Compact);
        let top_popover = compute_overlay_rect(&vn, OverlayAnchor::Top, OverlayStage::Popover);
        assert_eq!(top_compact.y, top_popover.y);
        assert_eq!(top_compact.y, vn.y + 18);
    }
}
