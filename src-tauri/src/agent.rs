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

/// Fallback copy of the official v1.2 Steam script for 魔法使いの夜 (`WoH.exe`)
/// from `0xDC00/scripts` (used only if `scripts-main/PC_Steam_WITCH_ON_THE_HOLY_NIGHT.js`
/// hasn't been synced yet).
const BUILTIN_MAHOYO_STEAM_SCRIPT: &str = r#"// ==UserScript==
// @name         WITCH ON THE HOLY NIGHT
// @version      1.2
// @author       [blacktide082]
// @description  Steam
// * TYPE MOON
// * tested on ver1.2
//
// https://store.steampowered.com/app/2052410/WITCH_ON_THE_HOLY_NIGHT/
// ==/UserScript==

const __e = Process.enumerateModules()[0];
const handler = trans.send(s => s, '200+');

(function () {
    // Checks for U+FF08 and U+201C inside the dialogue function (ver1.1 and ver1.2)
    const dialogSig = 'BA 08 FF 00 00 41 B8 1C 20 00 00';
    const results = Memory.scanSync(__e.base, __e.size, dialogSig);
    if (results.length === 0) {
        console.error('[DialoguePattern] Hook not found!');
        return;
    }

    const address = findFunctionStart(results[0].address);
    console.log('[DialoguePattern] Found hook', address);
    Interceptor.attach(address, function (args) {
        // skip if not dialogue
        if (args[3] != 1) return;
        const text = args[2].readUtf16String()
            .replace(/<r.*?>(.*?)<\/r>/g, "$1") // remove furigana
            .split('\n')
            .map(s => s.trim())
            .join('');
        handler(text);
    });
})();

function findFunctionStart(address) {
    const RtlLookupFunctionEntry = new NativeFunction(
        Process.getModuleByName('ntdll.dll').getExportByName('RtlLookupFunctionEntry'),
        'pointer', ['pointer', 'pointer', 'pointer']
    );
    let entry = RtlLookupFunctionEntry(address, Memory.alloc(8), NULL);
    while (true) {
        const unwindInfo = __e.base.add(entry.add(8).readU32());
        const isChained = (unwindInfo.readU8() >> 3) & 4;
        if (!isChained) return __e.base.add(entry.readU32());
        const codeCount = unwindInfo.add(2).readU8();
        entry = unwindInfo.add(4 + ((codeCount + 1) & ~1) * 2);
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
    pub install_dir: Option<String>,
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
        script_hint: "PC_Steam_WITCH_ON_THE_HOLY_NIGHT.js",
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
                    let builtin = name == "PC_Steam_WITCH_ON_THE_HOLY_NIGHT.js";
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
    // Clean up older mixed-case custom script if the official script is present
    let legacy_custom = scripts_dir.join("PC_Steam_Witch_on_the_Holy_Night.js");
    let official_synced = scripts_dir
        .join("scripts-main")
        .join("PC_Steam_WITCH_ON_THE_HOLY_NIGHT.js");
    if official_synced.exists() {
        let _ = fs::remove_file(&legacy_custom);
    } else {
        let fallback_path = scripts_dir.join("PC_Steam_WITCH_ON_THE_HOLY_NIGHT.js");
        if !fallback_path.exists() {
            let _ = fs::write(&fallback_path, BUILTIN_MAHOYO_STEAM_SCRIPT);
        }
        let _ = fs::remove_file(&legacy_custom);
    }
}

/// Ensures Agent's own `data/scripts` directory contains `libWebSocket.js` and the synced
/// community scripts—Agent ONLY starts its WebSocket server on `127.0.0.1:9001` when
/// `<agent_dir>/data/scripts/libWebSocket.js` exists!
fn link_agent_runtime_scripts(base: &Path) {
    let synced_root = base.join("scripts").join("scripts-main");
    let source_dir = if synced_root.join("libWebSocket.js").exists() {
        synced_root
    } else {
        base.join("scripts")
    };
    if !source_dir.exists() {
        return;
    }

    for sub in ["win32", "linux"] {
        let runtime_dir = base.join(sub);
        if !runtime_dir.exists() {
            continue;
        }
        let data_dir = runtime_dir.join("data");
        let _ = fs::create_dir_all(&data_dir);
        let target_scripts = data_dir.join("scripts");
        if target_scripts.join("libWebSocket.js").exists() {
            continue;
        }
        let _ = fs::remove_file(&target_scripts);
        let _ = fs::remove_dir_all(&target_scripts);
        #[cfg(unix)]
        {
            if std::os::unix::fs::symlink(&source_dir, &target_scripts).is_ok() {
                continue;
            }
        }
        let _ = copy_dir_recursive(&source_dir, &target_scripts);
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let dst_path = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&entry.path(), &dst_path)?;
        } else {
            fs::copy(entry.path(), dst_path)?;
        }
    }
    Ok(())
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
            .find(|s| s.name.eq_ignore_ascii_case("PC_Steam_WITCH_ON_THE_HOLY_NIGHT.js"))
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
                Some("PC_Steam_WITCH_ON_THE_HOLY_NIGHT.js"),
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
        link_agent_runtime_scripts(&base);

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
        // Self-heal runtime scripts symlink so `win32/data/scripts/libWebSocket.js` is always present
        ensure_builtin_scripts(&base.join("scripts"));
        link_agent_runtime_scripts(&base);

        let mut script_path = PathBuf::from(&req.script_path);
        if !script_path.exists() {
            // Fall back to re-matching by filename in case the legacy custom script was replaced
            let scripts = list_agent_scripts();
            if let Some(matched) = match_script_for_game(&scripts, None, &req.game_title) {
                script_path = PathBuf::from(matched);
            }
        }
        if !script_path.exists() {
            return Err(format!("Hook script not found: {}", req.script_path));
        }

        // Resolve the game's executable path when available (used for `--target` so Agent spawns
        // the game inside the EXACT same Proton/bwrap container and PID namespace!)
        let target_exe_path: Option<PathBuf> = req
            .install_dir
            .as_ref()
            .map(|d| PathBuf::from(d).join(&req.pname))
            .filter(|p| p.is_file());

        let game_already_running = read_running_proc_cmdlines()
            .iter()
            .any(|c| c.to_lowercase().contains(&req.pname.to_lowercase()));

        // Spawn Managed Agent with the matching runtime
        let child = if req.runtime == "proton" {
            let agent_exe = find_executable_recursive(&base.join("win32"), "agent.exe", 3)
                .ok_or("Windows/Proton Agent is not installed yet. Click '1-Click Install Hook Engine' first.")?;

            let wine_script = linux_path_to_wine_z(&script_path);
            let mut agent_args: Vec<String> = Vec::new();

            // Best path on Linux/Proton: if the game isn't running yet and we have its `.exe`,
            // let Agent spawn it via `--target` inside the SAME protontricks/Proton container!
            // That completely avoids Steam Pressure Vessel PID-namespace isolation ("Process not found").
            let launch_via_target =
                req.launch_steam_game.unwrap_or(false) && !game_already_running && target_exe_path.is_some();

            if let (true, Some(ref exe_path)) = (launch_via_target, &target_exe_path) {
                let wine_target = linux_path_to_wine_z(exe_path);
                agent_args.push(format!("--target={wine_target}"));
                agent_args.push(format!("--script={wine_script}"));
                // Give SteamStub DRM + engine 4.5s to unpack `.text` in memory before Frida scans
                agent_args.push("--delay=4500".to_string());
                agent_args.push(format!("--pname={}", req.pname));
            } else {
                agent_args.push(format!("--script={wine_script}"));
                agent_args.push(format!("--pname={}", req.pname));
            }

            let has_protontricks = std::process::Command::new("which")
                .arg("protontricks-launch")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);

            if has_protontricks && req.app_id.as_deref().is_some_and(|s| !s.is_empty()) {
                let app_id = req.app_id.as_deref().unwrap();
                let mut cmd = Command::new("protontricks-launch");
                cmd.arg("--no-term")
                    .arg("--cwd-app")
                    .arg("--appid")
                    .arg(app_id)
                    .arg(&agent_exe)
                    .args(&agent_args)
                    .env("SteamAppId", app_id)
                    .env("SteamGameId", app_id)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                cmd.spawn()
                    .map_err(|e| format!("Failed to launch Managed Agent via protontricks-launch: {e}"))?
            } else {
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

                let mut cmd = Command::new(&proton_bin);
                cmd.arg("run")
                    .arg(&agent_exe)
                    .args(&agent_args)
                    .env("STEAM_COMPAT_DATA_PATH", &compat_data)
                    .env("STEAM_COMPAT_CLIENT_INSTALL_PATH", &steam_root)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                if let Some(ref app_id) = req.app_id {
                    cmd.env("SteamAppId", app_id).env("SteamGameId", app_id);
                }
                if let Some(ref install_dir) = req.install_dir {
                    if Path::new(install_dir).is_dir() {
                        cmd.current_dir(install_dir);
                    }
                }
                cmd.spawn()
                    .map_err(|e| format!("Failed to launch Managed Agent inside Proton prefix: {e}"))?
            }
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

        // Brief wait if launching a fresh game window so Hyprland window matching can lock onto it
        if !game_already_running && req.launch_steam_game.unwrap_or(false) {
            tokio::time::sleep(Duration::from_millis(2500)).await;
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
