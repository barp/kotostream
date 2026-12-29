use crate::screenshot;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::process::{Child, Command};

pub const AGENT_DEFAULT_WS_URL: &str = "ws://127.0.0.1:9001";

const AGENT_RELEASES_API: &str = "https://api.github.com/repos/0xDC00/agent/releases/latest";
const SCRIPTS_ZIP_URL: &str = "https://github.com/0xDC00/scripts/archive/refs/heads/main.zip";

/// Built-in Frida Agent script for 魔法使いの夜 (Witch on the Holy Night, Steam `WoH.exe`).
/// Hooks the known dialogue rendering function (`RVA 0xB4A0` on v1.1+, with `0xB490` fallback)
/// matching community H-code `HQ-4C@B4A0:WoH.exe`, strips `<r...>...</r>` furigana tags,
/// and forwards clean lines to KotoStream VN over Agent's WebSocket server.
const BUILTIN_MAHOYO_STEAM_SCRIPT: &str = r#"// ==UserScript==
// @name         魔法使いの夜 (Witch on the Holy Night) - PC Steam
// @version      1.0
// @author       KotoStream VN
// @description  Built-in Frida hook for Steam Witch on the Holy Night (WoH.exe)
// ==/UserScript==

const mainMod = Process.findModuleByName('WoH.exe') || Process.enumerateModules()[0];
const RVA_CANDIDATES = [0xB4A0, 0xB490];
let lastLine = '';
let pendingTimer = null;
let pendingBuffer = '';

function cleanMahoyoText(raw) {
  if (!raw) return '';
  return raw
    .replace(/<r\s*[^>]+>([^<]*)<\/r>/gi, '$1')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

function flushText(text) {
  const cleaned = cleanMahoyoText(text);
  if (!cleaned || cleaned === lastLine) return;
  if (!/[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/.test(cleaned)) return;
  lastLine = cleaned;
  if (typeof trans !== 'undefined' && typeof trans.send === 'function') {
    trans.send(cleaned);
  }
}

function tryReadUtf16(ptrVal) {
  try {
    if (!ptrVal || ptrVal.isNull()) return null;
    const s = ptrVal.readUtf16String();
    if (s && s.length >= 2 && s.length < 4096) return s;
  } catch (_) {}
  return null;
}

if (mainMod) {
  for (const rva of RVA_CANDIDATES) {
    try {
      const addr = mainMod.base.add(rva);
      Interceptor.attach(addr, {
        onEnter(args) {
          // Matches HQ-4C@B4A0:WoH.exe (UTF-16LE string at stack/register pointer)
          let text = null;
          try {
            const stackPtr = this.context.rsp.sub(0x4C).readPointer();
            text = tryReadUtf16(stackPtr);
          } catch (_) {}
          if (!text) text = tryReadUtf16(args[0]) || tryReadUtf16(args[1]) || tryReadUtf16(args[2]);
          if (text) {
            pendingBuffer = text;
            if (pendingTimer) clearTimeout(pendingTimer);
            pendingTimer = setTimeout(() => {
              flushText(pendingBuffer);
              pendingTimer = null;
            }, 140);
          }
        },
      });
      break;
    } catch (_) {
      // Try next RVA candidate
    }
  }
}
"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInstallMeta {
    pub version: String,
    pub win32_installed: bool,
    pub linux_installed: bool,
    pub scripts_count: usize,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInstallStatus {
    pub installed: bool,
    pub win32_ready: bool,
    pub linux_ready: bool,
    pub version: Option<String>,
    pub scripts_count: usize,
    pub data_dir: String,
    pub running: bool,
    pub active_game: Option<String>,
    pub active_script: Option<String>,
    pub ws_url: String,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProgressEvent {
    pub stage: String, // "fetching" | "downloading" | "extracting" | "scripts" | "done" | "error"
    pub message: String,
    pub percent: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedVnGame {
    pub id: String,
    pub title: String,
    pub app_id: Option<String>,
    pub pname: String,
    pub runtime: String, // "proton" | "linux"
    pub compat_data_path: Option<String>,
    pub install_dir: Option<String>,
    pub suggested_script: Option<String>,
    pub is_running: bool,
    pub window_id: Option<String>,
    pub is_known_vn: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentScriptInfo {
    pub name: String,
    pub path: String,
    pub builtin: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchAgentRequest {
    pub game_title: String,
    pub app_id: Option<String>,
    pub pname: String,
    pub runtime: String, // "proton" | "linux"
    pub script_path: String,
    pub compat_data_path: Option<String>,
    pub launch_steam_game: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchAgentResult {
    pub ws_url: String,
    pub game_title: String,
    pub window_id: Option<String>,
    pub script_name: String,
}

#[derive(Debug, Clone)]
struct KnownVnSpec {
    app_id: &'static str,
    title: &'static str,
    pname: &'static str,
    script_hint: &'static str,
    keywords: &'static [&'static str],
}

const KNOWN_STEAM_VNS: &[KnownVnSpec] = &[
    KnownVnSpec {
        app_id: "2052410",
        title: "魔法使いの夜",
        pname: "WoH.exe",
        script_hint: "PC_Steam_Witch_on_the_Holy_Night.js",
        keywords: &["mahoyo", "witch on the holy night", "魔法使いの夜", "woh"],
    },
    KnownVnSpec {
        app_id: "2396980",
        title: "Fate/stay night REMASTERED",
        pname: "Fate.exe",
        script_hint: "Fate",
        keywords: &["fate/stay night", "fate"],
    },
    KnownVnSpec {
        app_id: "412830",
        title: "STEINS;GATE",
        pname: "Game.exe",
        script_hint: "Steins",
        keywords: &["steins;gate", "steins"],
    },
    KnownVnSpec {
        app_id: "303310",
        title: "The House in Fata Morgana",
        pname: "fatamorgana.exe",
        script_hint: "Fata_Morgana",
        keywords: &["fata morgana"],
    },
    KnownVnSpec {
        app_id: "324160",
        title: "CLANNAD",
        pname: "SiglusEngine.exe",
        script_hint: "CLANNAD",
        keywords: &["clannad"],
    },
    KnownVnSpec {
        app_id: "1230140",
        title: "ATRI -My Dear Moments-",
        pname: "ATRI.exe",
        script_hint: "ATRI",
        keywords: &["atri"],
    },
];

const NATIVE_EMULATORS: &[(&str, &str, &str)] = &[
    ("Ryujinx", "Ryujinx (Nintendo Switch)", "NS_010012A017F18000_Mahoyo.js"),
    ("sudachi", "Sudachi (Nintendo Switch)", "NS_010012A017F18000_Mahoyo.js"),
    ("eden", "Eden (Nintendo Switch)", "NS_010012A017F18000_Mahoyo.js"),
    ("yuzu", "Yuzu (Nintendo Switch)", "NS_010012A017F18000_Mahoyo.js"),
    ("citron", "Citron (Nintendo Switch)", "NS_010012A017F18000_Mahoyo.js"),
];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn agent_base_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("kotostream-vn").join("agent");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home)
        .join(".local")
        .join("share")
        .join("kotostream-vn")
        .join("agent")
}

/// Converts a Linux filesystem path into a Wine/Proton `Z:\...` Windows path.
pub fn linux_path_to_wine_z(path: &Path) -> String {
    let s = path.to_string_lossy();
    let trimmed = s.trim_start_matches('/');
    format!("Z:\\{}", trimmed.replace('/', "\\"))
}

fn find_executable_recursive(dir: &Path, target_name: &str, max_depth: usize) -> Option<PathBuf> {
    if max_depth == 0 || !dir.exists() {
        return None;
    }
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                if name.eq_ignore_ascii_case(target_name) {
                    return Some(p);
                }
            }
        } else if p.is_dir() {
            if let Some(found) = find_executable_recursive(&p, target_name, max_depth - 1) {
                return Some(found);
            }
        }
    }
    None
}

fn collect_js_scripts(dir: &Path, out: &mut Vec<AgentScriptInfo>, max_depth: usize) {
    if max_depth == 0 || !dir.exists() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                if ext.eq_ignore_ascii_case("js") {
                    let name = p
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("script.js")
                        .to_string();
                    if name.starts_with("lib") {
                        continue;
                    }
                    let builtin = name == "PC_Steam_Witch_on_the_Holy_Night.js";
                    out.push(AgentScriptInfo {
                        name,
                        path: p.to_string_lossy().to_string(),
                        builtin,
                    });
                }
            }
        } else if p.is_dir() {
            collect_js_scripts(&p, out, max_depth - 1);
        }
    }
}

pub fn list_agent_scripts() -> Vec<AgentScriptInfo> {
    let base = agent_base_dir();
    let scripts_dir = base.join("scripts");
    ensure_builtin_scripts(&scripts_dir);
    let mut scripts = Vec::new();
    collect_js_scripts(&scripts_dir, &mut scripts, 3);
    scripts.sort_by(|a, b| b.builtin.cmp(&a.builtin).then(a.name.cmp(&b.name)));
    scripts
}

fn ensure_builtin_scripts(scripts_dir: &Path) {
    let _ = fs::create_dir_all(scripts_dir);
    let mahoyo_path = scripts_dir.join("PC_Steam_Witch_on_the_Holy_Night.js");
    if !mahoyo_path.exists() {
        let _ = fs::write(&mahoyo_path, BUILTIN_MAHOYO_STEAM_SCRIPT);
    }
}

pub fn match_script_for_game(
    scripts: &[AgentScriptInfo],
    hint: Option<&str>,
    title: &str,
) -> Option<String> {
    if let Some(h) = hint {
        let hl = h.to_lowercase();
        if let Some(exact) = scripts.iter().find(|s| s.name.eq_ignore_ascii_case(h)) {
            return Some(exact.path.clone());
        }
        if let Some(partial) = scripts.iter().find(|s| s.name.to_lowercase().contains(&hl)) {
            return Some(partial.path.clone());
        }
    }

    let tl = title.to_lowercase();
    if tl.contains("魔法使いの夜") || tl.contains("witch on the holy night") || tl.contains("mahoyo") {
        if let Some(s) = scripts
            .iter()
            .find(|s| s.name == "PC_Steam_Witch_on_the_Holy_Night.js")
        {
            return Some(s.path.clone());
        }
    }

    let tokens: Vec<String> = tl
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 4)
        .map(|s| s.to_string())
        .collect();
    for tok in &tokens {
        if let Some(hit) = scripts.iter().find(|s| s.name.to_lowercase().contains(tok)) {
            return Some(hit.path.clone());
        }
    }

    None
}

// ── Steam Library & Proton Auto-Discovery ────────────────────────────────────

/// Parses Steam's `libraryfolders.vdf` to extract all Steam library folder paths.
pub fn parse_steam_library_folders(vdf_content: &str) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    for line in vdf_content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("\"path\"") {
            let quoted: Vec<&str> = trimmed.split('"').collect();
            if quoted.len() >= 4 {
                let raw = quoted[3].replace("\\\\", "/");
                if !raw.is_empty() && seen.insert(raw.clone()) {
                    paths.push(PathBuf::from(raw));
                }
            }
        }
    }
    paths
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SteamManifestInfo {
    pub app_id: String,
    pub name: String,
    pub install_dir: String,
}

/// Parses a Steam `appmanifest_<appid>.acf` file for `appid`, `name`, and `installdir`.
pub fn parse_steam_appmanifest(acf_content: &str) -> Option<SteamManifestInfo> {
    let mut app_id = None;
    let mut name = None;
    let mut install_dir = None;

    for line in acf_content.lines() {
        let trimmed = line.trim();
        let parts: Vec<&str> = trimmed.split('"').collect();
        if parts.len() >= 4 {
            match parts[1] {
                "appid" => app_id = Some(parts[3].to_string()),
                "name" => name = Some(parts[3].to_string()),
                "installdir" => install_dir = Some(parts[3].to_string()),
                _ => {}
            }
        }
    }

    Some(SteamManifestInfo {
        app_id: app_id?,
        name: name?,
        install_dir: install_dir.unwrap_or_default(),
    })
}

fn find_steam_roots() -> Vec<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_default();
    let candidates = [
        PathBuf::from(&home).join(".local/share/Steam"),
        PathBuf::from(&home).join(".steam/steam"),
        PathBuf::from(&home).join(".var/app/com.valvesoftware.Steam/.local/share/Steam"),
    ];
    let mut roots = Vec::new();
    let mut seen = HashSet::new();
    for c in candidates {
        if c.join("steamapps").exists() {
            let canon = fs::canonicalize(&c).unwrap_or(c);
            if seen.insert(canon.clone()) {
                roots.push(canon);
            }
        }
    }
    roots
}

fn find_proton_binary() -> Option<(PathBuf, PathBuf)> {
    let steam_roots = find_steam_roots();
    let primary_steam = steam_roots.first()?.clone();

    let mut proton_candidates: Vec<PathBuf> = Vec::new();

    // 1. Custom GE-Proton installs in compatibilitytools.d
    for root in &steam_roots {
        let compat_tools = root.join("compatibilitytools.d");
        if let Ok(entries) = fs::read_dir(compat_tools) {
            for e in entries.flatten() {
                let p = e.path().join("proton");
                if p.is_file() {
                    proton_candidates.push(p);
                }
            }
        }
    }

    // 2. Official Steam Proton builds across all library folders
    let mut libraries = steam_roots.clone();
    for root in &steam_roots {
        let vdf = root.join("steamapps/libraryfolders.vdf");
        if let Ok(content) = fs::read_to_string(vdf) {
            libraries.extend(parse_steam_library_folders(&content));
        }
    }
    for lib in libraries {
        let common = lib.join("steamapps/common");
        if let Ok(entries) = fs::read_dir(common) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with("Proton") {
                    let p = e.path().join("proton");
                    if p.is_file() {
                        proton_candidates.push(p);
                    }
                }
            }
        }
    }

    // Prefer Proton Experimental / highest version name
    proton_candidates.sort_by(|a, b| {
        let sa = a.to_string_lossy();
        let sb = b.to_string_lossy();
        let a_exp = sa.contains("Experimental");
        let b_exp = sb.contains("Experimental");
        b_exp.cmp(&a_exp).then(sb.cmp(&sa))
    });

    proton_candidates
        .into_iter()
        .next()
        .map(|p| (p, primary_steam))
}

fn read_running_proc_cmdlines() -> Vec<String> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return out;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if !s.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        if let Ok(raw) = fs::read(entry.path().join("cmdline")) {
            let cmd = String::from_utf8_lossy(&raw).replace('\0', " ");
            if !cmd.trim().is_empty() {
                out.push(cmd);
            }
        }
    }
    out
}

fn find_first_exe_in_dir(dir: &Path) -> Option<String> {
    let entries = fs::read_dir(dir).ok()?;
    for e in entries.flatten() {
        let p = e.path();
        if p.is_file() {
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                let lower = name.to_lowercase();
                if lower.ends_with(".exe")
                    && !lower.contains("unins")
                    && !lower.contains("crash")
                    && !lower.contains("unitycrash")
                    && !lower.contains("vc_redist")
                {
                    return Some(name.to_string());
                }
            }
        }
    }
    None
}

pub fn scan_vn_games() -> Vec<DetectedVnGame> {
    let scripts = list_agent_scripts();
    let windows = screenshot::list_windows();
    let cmdlines = read_running_proc_cmdlines();

    let mut games: Vec<DetectedVnGame> = Vec::new();
    let mut seen_ids = HashSet::new();

    // 1. Scan installed Steam games across all libraries
    let steam_roots = find_steam_roots();
    let mut library_dirs: Vec<PathBuf> = steam_roots.clone();
    for root in &steam_roots {
        let vdf = root.join("steamapps/libraryfolders.vdf");
        if let Ok(content) = fs::read_to_string(vdf) {
            for lib in parse_steam_library_folders(&content) {
                if !library_dirs.contains(&lib) {
                    library_dirs.push(lib);
                }
            }
        }
    }

    for lib in &library_dirs {
        let steamapps = lib.join("steamapps");
        let Ok(entries) = fs::read_dir(&steamapps) else {
            continue;
        };
        for entry in entries.flatten() {
            let fname = entry.file_name().to_string_lossy().to_string();
            if !fname.starts_with("appmanifest_") || !fname.ends_with(".acf") {
                continue;
            }
            let Ok(content) = fs::read_to_string(entry.path()) else {
                continue;
            };
            let Some(manifest) = parse_steam_appmanifest(&content) else {
                continue;
            };
            if !seen_ids.insert(format!("steam:{}", manifest.app_id)) {
                continue;
            }

            let known = KNOWN_STEAM_VNS.iter().find(|k| k.app_id == manifest.app_id);
            let install_path = steamapps.join("common").join(&manifest.install_dir);
            let compat_path = steamapps.join("compatdata").join(&manifest.app_id);

            let pname = known
                .map(|k| k.pname.to_string())
                .or_else(|| find_first_exe_in_dir(&install_path))
                .unwrap_or_else(|| format!("{}.exe", manifest.install_dir));

            let suggested_script = match_script_for_game(
                &scripts,
                known.map(|k| k.script_hint),
                &manifest.name,
            );

            // Check if running via Hyprland class `steam_app_<id>` or /proc cmdline
            let steam_class = format!("steam_app_{}", manifest.app_id);
            let win = windows.iter().find(|w| {
                w.class_name.eq_ignore_ascii_case(&steam_class)
                    || w.title.to_lowercase().contains(&manifest.name.to_lowercase())
                    || known
                        .map(|k| {
                            k.keywords
                                .iter()
                                .any(|kw| w.title.to_lowercase().contains(kw))
                        })
                        .unwrap_or(false)
            });

            let proc_running = cmdlines.iter().any(|c| {
                c.to_lowercase().contains(&pname.to_lowercase())
                    || c.contains(&format!("AppId={}", manifest.app_id))
            });

            let is_running = win.is_some() || proc_running;
            let is_known_vn = known.is_some() || suggested_script.is_some();

            // Skip Proton/Steamworks runtime tools from the list
            let lower_name = manifest.name.to_lowercase();
            if lower_name.starts_with("proton")
                || lower_name.contains("steam linux runtime")
                || lower_name.contains("steamworks common")
            {
                continue;
            }

            // Include known VNs, running games, or games with matching scripts
            if is_known_vn || is_running {
                games.push(DetectedVnGame {
                    id: format!("steam:{}", manifest.app_id),
                    title: known
                        .map(|k| k.title.to_string())
                        .unwrap_or(manifest.name),
                    app_id: Some(manifest.app_id),
                    pname,
                    runtime: "proton".to_string(),
                    compat_data_path: Some(compat_path.to_string_lossy().to_string()),
                    install_dir: Some(install_path.to_string_lossy().to_string()),
                    suggested_script,
                    is_running,
                    window_id: win.map(|w| w.id.clone()),
                    is_known_vn,
                });
            }
        }
    }

    // 2. Detect running Switch emulators (native Linux)
    for (proc_key, label, default_script) in NATIVE_EMULATORS {
        let lower_key = proc_key.to_lowercase();
        let win = windows.iter().find(|w| {
            w.class_name.to_lowercase().contains(&lower_key)
                || w.title.to_lowercase().contains(&lower_key)
        });
        let proc_running = cmdlines
            .iter()
            .any(|c| c.to_lowercase().contains(&lower_key));
        if win.is_some() || proc_running {
            let suggested = match_script_for_game(&scripts, Some(default_script), label);
            games.push(DetectedVnGame {
                id: format!("emu:{lower_key}"),
                title: win
                    .map(|w| w.title.clone())
                    .unwrap_or_else(|| label.to_string()),
                app_id: None,
                pname: proc_key.to_string(),
                runtime: "linux".to_string(),
                compat_data_path: None,
                install_dir: None,
                suggested_script: suggested,
                is_running: true,
                window_id: win.map(|w| w.id.clone()),
                is_known_vn: true,
            });
        }
    }

    // 3. Always include a ready-to-use 魔法使いの夜 entry even if Steam wasn't scanned yet
    if !seen_ids.contains("steam:2052410") {
        let win = windows.iter().find(|w| {
            let t = w.title.to_lowercase();
            w.class_name.eq_ignore_ascii_case("steam_app_2052410")
                || t.contains("魔法使いの夜")
                || t.contains("witch on the holy night")
                || t.contains("mahoyo")
        });
        let compat_default = find_steam_roots()
            .first()
            .map(|r| r.join("steamapps/compatdata/2052410").to_string_lossy().to_string());
        games.push(DetectedVnGame {
            id: "steam:2052410".to_string(),
            title: "魔法使いの夜 (Witch on the Holy Night)".to_string(),
            app_id: Some("2052410".to_string()),
            pname: "WoH.exe".to_string(),
            runtime: "proton".to_string(),
            compat_data_path: compat_default,
            install_dir: None,
            suggested_script: match_script_for_game(
                &scripts,
                Some("PC_Steam_Witch_on_the_Holy_Night.js"),
                "魔法使いの夜",
            ),
            is_running: win.is_some(),
            window_id: win.map(|w| w.id.clone()),
            is_known_vn: true,
        });
    }

    // Sort: running games first, then known VNs, then alphabetical
    games.sort_by(|a, b| {
        b.is_running
            .cmp(&a.is_running)
            .then(b.is_known_vn.cmp(&a.is_known_vn))
            .then(a.title.cmp(&b.title))
    });

    games
}

// ── Managed Agent Lifecycle & 1-Click Installer ──────────────────────────────

struct ManagedAgentInner {
    child: Option<Child>,
    active_game: Option<String>,
    active_script: Option<String>,
    last_error: Option<String>,
}

pub struct ManagedAgentManager {
    inner: Arc<Mutex<ManagedAgentInner>>,
}

impl ManagedAgentManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(ManagedAgentInner {
                child: None,
                active_game: None,
                active_script: None,
                last_error: None,
            })),
        }
    }

    pub fn status(&self) -> AgentInstallStatus {
        let base = agent_base_dir();
        let win32_exe = find_executable_recursive(&base.join("win32"), "agent.exe", 3);
        let linux_bin = find_executable_recursive(&base.join("linux"), "agent", 3);
        let scripts = list_agent_scripts();
        let meta: Option<AgentInstallMeta> = fs::read_to_string(base.join("meta.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok());

        let (running, active_game, active_script, last_error) = {
            let mut guard = self.inner.lock().unwrap();
            let is_alive = if let Some(ref mut child) = guard.child {
                match child.try_wait() {
                    Ok(None) => true,
                    _ => {
                        guard.child = None;
                        guard.active_game = None;
                        guard.active_script = None;
                        false
                    }
                }
            } else {
                false
            };
            (
                is_alive,
                guard.active_game.clone(),
                guard.active_script.clone(),
                guard.last_error.clone(),
            )
        };

        AgentInstallStatus {
            installed: win32_exe.is_some() || linux_bin.is_some(),
            win32_ready: win32_exe.is_some(),
            linux_ready: linux_bin.is_some(),
            version: meta.map(|m| m.version),
            scripts_count: scripts.len(),
            data_dir: base.to_string_lossy().to_string(),
            running,
            active_game,
            active_script,
            ws_url: AGENT_DEFAULT_WS_URL.to_string(),
            last_error,
        }
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut child) = guard.child.take() {
                let _ = child.start_kill();
            }
            guard.active_game = None;
            guard.active_script = None;
        }
    }

    pub async fn install_or_update(&self, app: AppHandle) -> Result<AgentInstallStatus, String> {
        let base = agent_base_dir();
        let win32_dir = base.join("win32");
        let linux_dir = base.join("linux");
        let scripts_dir = base.join("scripts");
        let tmp_dir = base.join("tmp");

        fs::create_dir_all(&win32_dir).map_err(|e| format!("Failed to create agent dir: {e}"))?;
        fs::create_dir_all(&linux_dir).map_err(|e| format!("Failed to create linux dir: {e}"))?;
        fs::create_dir_all(&scripts_dir).map_err(|e| format!("Failed to create scripts dir: {e}"))?;
        fs::create_dir_all(&tmp_dir).map_err(|e| format!("Failed to create tmp dir: {e}"))?;

        let emit_progress = |stage: &str, message: &str, percent: u8| {
            let _ = app.emit(
                "vn:agent-progress",
                AgentProgressEvent {
                    stage: stage.to_string(),
                    message: message.to_string(),
                    percent,
                },
            );
        };

        emit_progress("fetching", "Checking latest 0xDC00/agent release…", 10);

        let client = reqwest::Client::builder()
            .user_agent("KotoStream-VN/0.1")
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;

        let release_json: serde_json::Value = client
            .get(AGENT_RELEASES_API)
            .send()
            .await
            .map_err(|e| format!("Failed to contact GitHub Releases: {e}"))?
            .error_for_status()
            .map_err(|e| format!("GitHub Releases API error: {e}"))?
            .json()
            .await
            .map_err(|e| format!("Invalid GitHub release JSON: {e}"))?;

        let version = release_json
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or("latest")
            .to_string();

        let assets = release_json
            .get("assets")
            .and_then(|a| a.as_array())
            .ok_or("No downloadable assets found in 0xDC00/agent release")?;

        let find_asset_url = |needle_a: &str, needle_b: &str| -> Option<(String, String)> {
            for asset in assets {
                let name = asset.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let url = asset
                    .get("browser_download_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let lower = name.to_lowercase();
                if lower.contains(needle_a)
                    && lower.contains(needle_b)
                    && (lower.ends_with(".zip") || lower.ends_with(".tar.gz"))
                {
                    return Some((name.to_string(), url.to_string()));
                }
            }
            None
        };

        let mut win32_ok = false;
        let mut linux_ok = false;

        // 1. Download Windows x64 Agent (required for Steam/Proton/Wine visual novels!)
        if let Some((name, url)) = find_asset_url("win32", "x64") {
            emit_progress(
                "downloading",
                &format!("Downloading Agent {version} (Windows/Proton build)…"),
                25,
            );
            let archive_path = tmp_dir.join(&name);
            download_to_file(&client, &url, &archive_path).await?;
            emit_progress("extracting", "Extracting Proton/Windows Agent…", 50);
            let _ = fs::remove_dir_all(&win32_dir);
            fs::create_dir_all(&win32_dir).map_err(|e| e.to_string())?;
            extract_archive(&archive_path, &win32_dir)?;
            win32_ok = find_executable_recursive(&win32_dir, "agent.exe", 3).is_some();
        }

        // 2. Download Linux x64 Agent (for native Linux Switch emulators)
        if let Some((name, url)) = find_asset_url("linux", "x64") {
            emit_progress(
                "downloading",
                &format!("Downloading Agent {version} (Native Linux build)…"),
                65,
            );
            let archive_path = tmp_dir.join(&name);
            if download_to_file(&client, &url, &archive_path).await.is_ok() {
                let _ = fs::remove_dir_all(&linux_dir);
                let _ = fs::create_dir_all(&linux_dir);
                if extract_archive(&archive_path, &linux_dir).is_ok() {
                    linux_ok = find_executable_recursive(&linux_dir, "agent", 3).is_some();
                }
            }
        }

        // 3. Download community 0xDC00/scripts + write built-in 魔法使いの夜 Steam script
        emit_progress("scripts", "Syncing VN hook scripts (0xDC00/scripts + Mahoyo)…", 82);
        let scripts_zip = tmp_dir.join("scripts.zip");
        if download_to_file(&client, SCRIPTS_ZIP_URL, &scripts_zip).await.is_ok() {
            let _ = extract_archive(&scripts_zip, &scripts_dir);
        }
        ensure_builtin_scripts(&scripts_dir);

        let _ = fs::remove_dir_all(&tmp_dir);

        let scripts_count = list_agent_scripts().len();
        let meta = AgentInstallMeta {
            version: version.clone(),
            win32_installed: win32_ok,
            linux_installed: linux_ok,
            scripts_count,
            updated_at_ms: now_ms(),
        };
        let _ = fs::write(
            base.join("meta.json"),
            serde_json::to_string_pretty(&meta).unwrap_or_default(),
        );

        emit_progress(
            "done",
            &format!("Agent {version} ready ({scripts_count} scripts)"),
            100,
        );

        Ok(self.status())
    }

    pub async fn launch(&self, req: LaunchAgentRequest) -> Result<LaunchAgentResult, String> {
        self.stop();

        let base = agent_base_dir();
        let script_path = PathBuf::from(&req.script_path);
        if !script_path.exists() {
            return Err(format!("Hook script not found: {}", req.script_path));
        }

        // 1. Optionally launch Steam game first and wait for its process/window
        if req.launch_steam_game.unwrap_or(false) {
            if let Some(ref app_id) = req.app_id {
                let already_running = read_running_proc_cmdlines()
                    .iter()
                    .any(|c| c.to_lowercase().contains(&req.pname.to_lowercase()));
                if !already_running {
                    let _ = std::process::Command::new("steam")
                        .arg(format!("steam://rungameid/{app_id}"))
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn();

                    // Wait up to 25 seconds for the game process to appear
                    for _ in 0..50 {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        let found = read_running_proc_cmdlines()
                            .iter()
                            .any(|c| c.to_lowercase().contains(&req.pname.to_lowercase()));
                        if found {
                            // Brief extra settle so the window & main module finish loading
                            tokio::time::sleep(Duration::from_millis(2000)).await;
                            break;
                        }
                    }
                }
            }
        }

        // 2. Spawn Managed Agent with the matching runtime
        let child = if req.runtime == "proton" {
            let agent_exe = find_executable_recursive(&base.join("win32"), "agent.exe", 3)
                .ok_or("Windows/Proton Agent is not installed yet. Click '1-Click Install Hook Engine' first.")?;

            let (proton_bin, steam_root) = find_proton_binary().ok_or(
                "Could not find an installed Steam Proton runtime (e.g. Proton Experimental).",
            )?;

            let compat_data = req
                .compat_data_path
                .clone()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    req.app_id.as_ref().map(|id| {
                        steam_root
                            .join("steamapps/compatdata")
                            .join(id)
                            .to_string_lossy()
                            .to_string()
                    })
                })
                .ok_or("Could not determine Steam Proton compatdata prefix for this game.")?;

            let wine_script = linux_path_to_wine_z(&script_path);
            let mut cmd = Command::new(&proton_bin);
            cmd.arg("run")
                .arg(&agent_exe)
                .arg(format!("--script={wine_script}"))
                .arg(format!("--pname={}", req.pname))
                .env("STEAM_COMPAT_DATA_PATH", &compat_data)
                .env("STEAM_COMPAT_CLIENT_INSTALL_PATH", &steam_root)
                .stdout(Stdio::null())
                .stderr(Stdio::null());

            cmd.spawn()
                .map_err(|e| format!("Failed to launch Managed Agent inside Proton prefix: {e}"))?
        } else {
            let agent_bin = find_executable_recursive(&base.join("linux"), "agent", 3)
                .ok_or("Native Linux Agent is not installed yet. Click '1-Click Install Hook Engine' first.")?;

            let mut cmd = Command::new(&agent_bin);
            cmd.arg(format!("--script={}", script_path.to_string_lossy()))
                .arg(format!("--pname={}", req.pname))
                .stdout(Stdio::null())
                .stderr(Stdio::null());

            cmd.spawn()
                .map_err(|e| format!("Failed to launch native Linux Agent: {e}"))?
        };

        let script_name = script_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("script.js")
            .to_string();

        {
            let mut guard = self.inner.lock().unwrap();
            guard.child = Some(child);
            guard.active_game = Some(req.game_title.clone());
            guard.active_script = Some(script_name.clone());
            guard.last_error = None;
        }

        // Resolve the game's Hyprland window ID so screenshot capture auto-locks onto it
        let windows = screenshot::list_windows();
        let lower_title = req.game_title.to_lowercase();
        let steam_class = req.app_id.as_ref().map(|id| format!("steam_app_{id}"));
        let matched_window = windows.iter().find(|w| {
            steam_class
                .as_ref()
                .map(|c| w.class_name.eq_ignore_ascii_case(c))
                .unwrap_or(false)
                || w.title.to_lowercase().contains(&lower_title)
                || w.class_name
                    .to_lowercase()
                    .contains(&req.pname.to_lowercase().trim_end_matches(".exe"))
        });

        Ok(LaunchAgentResult {
            ws_url: AGENT_DEFAULT_WS_URL.to_string(),
            game_title: req.game_title,
            window_id: matched_window.map(|w| w.id.clone()),
            script_name,
        })
    }
}

async fn download_to_file(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
) -> Result<(), String> {
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Download failed ({url}): {e}"))?
        .error_for_status()
        .map_err(|e| format!("HTTP error downloading {url}: {e}"))?;

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading download body: {e}"))?;

    fs::write(dest, &bytes).map_err(|e| format!("Failed saving {}: {e}", dest.display()))
}

fn extract_archive(archive: &Path, dest: &Path) -> Result<(), String> {
    let lower = archive.to_string_lossy().to_lowercase();
    let status = if lower.ends_with(".zip") {
        std::process::Command::new("unzip")
            .args(["-oq"])
            .arg(archive)
            .arg("-d")
            .arg(dest)
            .status()
            .or_else(|_| {
                std::process::Command::new("bsdtar")
                    .arg("-xf")
                    .arg(archive)
                    .arg("-C")
                    .arg(dest)
                    .status()
            })
            .map_err(|e| format!("Failed to extract zip archive: {e}"))?
    } else {
        std::process::Command::new("tar")
            .arg("-xf")
            .arg(archive)
            .arg("-C")
            .arg(dest)
            .status()
            .map_err(|e| format!("Failed to extract tar archive: {e}"))?
    };

    if !status.success() {
        return Err(format!("Archive extraction exited with status {status}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_steam_library_folders_and_mahoyo_manifest() {
        let vdf = r#"
        "libraryfolders"
        {
            "0"
            {
                "path"      "/home/bar/.local/share/Steam"
            }
            "1"
            {
                "path"      "/mnt/games/SteamLibrary"
            }
        }
        "#;
        let libs = parse_steam_library_folders(vdf);
        assert_eq!(libs.len(), 2);
        assert_eq!(libs[0], PathBuf::from("/home/bar/.local/share/Steam"));
        assert_eq!(libs[1], PathBuf::from("/mnt/games/SteamLibrary"));

        let acf = r#"
        "AppState"
        {
            "appid"         "2052410"
            "name"          "WITCH ON THE HOLY NIGHT"
            "installdir"    "WITCH ON THE HOLY NIGHT"
        }
        "#;
        let info = parse_steam_appmanifest(acf).unwrap();
        assert_eq!(info.app_id, "2052410");
        assert_eq!(info.name, "WITCH ON THE HOLY NIGHT");
        assert_eq!(info.install_dir, "WITCH ON THE HOLY NIGHT");
    }

    #[test]
    fn converts_linux_path_to_wine_z_drive() {
        let p = Path::new("/home/bar/.local/share/kotostream-vn/agent/scripts/PC_Steam_Witch_on_the_Holy_Night.js");
        assert_eq!(
            linux_path_to_wine_z(p),
            r"Z:\home\bar\.local\share\kotostream-vn\agent\scripts\PC_Steam_Witch_on_the_Holy_Night.js"
        );
    }

    #[test]
    fn matches_mahoyo_script_automatically() {
        let scripts = vec![
            AgentScriptInfo {
                name: "PC_Steam_Witch_on_the_Holy_Night.js".into(),
                path: "/scripts/PC_Steam_Witch_on_the_Holy_Night.js".into(),
                builtin: true,
            },
            AgentScriptInfo {
                name: "NS_010012A017F18000_Mahoyo.js".into(),
                path: "/scripts/NS_010012A017F18000_Mahoyo.js".into(),
                builtin: false,
            },
        ];

        assert_eq!(
            match_script_for_game(&scripts, Some("PC_Steam_Witch_on_the_Holy_Night.js"), "魔法使いの夜"),
            Some("/scripts/PC_Steam_Witch_on_the_Holy_Night.js".to_string())
        );
        assert_eq!(
            match_script_for_game(&scripts, Some("NS_010012A017F18000_Mahoyo.js"), "Ryujinx"),
            Some("/scripts/NS_010012A017F18000_Mahoyo.js".to_string())
        );
    }
}
