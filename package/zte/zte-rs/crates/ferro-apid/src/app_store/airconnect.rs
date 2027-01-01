// SPDX-License-Identifier: GPL-2.0-only
//! AirConnect (`airupnp` + `aircast`) native UCI config and procd lifecycle handler.

use std::fs;
use std::path::Path;

use zte_sys::json::JsonWriter;

use crate::http::HttpResponse;

use super::shared::{
    collect_app_logs, is_truthy, lock_store, resolve_path, run_clean_status_timeout,
    scan_proc_for_names, write_atomic_0600, AppDetailReply, JVal, UciDoc,
};

#[derive(Clone, Debug)]
pub(super) struct AirConnectConfig {
    pub(super) enabled: bool,
    pub(super) upnp_enabled: bool,
    pub(super) cast_enabled: bool,
    pub(super) interface: String,
    pub(super) base_port: u16,
    pub(super) latency: String,
    pub(super) codec: String,
    pub(super) drift: bool,
    pub(super) extra_args: String,
}

impl Default for AirConnectConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            upnp_enabled: true,
            cast_enabled: false,
            interface: "br-lan".to_string(),
            base_port: 49152,
            latency: "1000:2000".to_string(),
            codec: "flac".to_string(),
            drift: false,
            extra_args: String::new(),
        }
    }
}

pub(super) fn load_airconnect_config(sysroot: Option<&Path>) -> AirConnectConfig {
    let raw =
        fs::read_to_string(resolve_path(sysroot, "/etc/config/airconnect")).unwrap_or_default();
    let doc = UciDoc::parse(&raw);
    let mut cfg = AirConnectConfig::default();
    if let Some(s) = doc
        .find_named("airconnect", "global")
        .or_else(|| doc.first_by_type("airconnect"))
    {
        if let Some(v) = s.get_option("enabled") {
            cfg.enabled = is_truthy(Some(v));
        }
        if let Some(v) = s.get_option("upnp_enabled") {
            cfg.upnp_enabled = is_truthy(Some(v));
        }
        if let Some(v) = s.get_option("cast_enabled") {
            cfg.cast_enabled = is_truthy(Some(v));
        }
        if let Some(v) = s.get_option("interface").filter(|x| !x.is_empty()) {
            cfg.interface = v.to_string();
        }
        if let Some(p) = s
            .get_option("base_port")
            .and_then(|v| v.parse::<u16>().ok())
            .filter(|&p| p >= 1024 && p <= 65500)
        {
            cfg.base_port = p;
        }
        if let Some(v) = s
            .get_option("latency")
            .filter(|x| !x.is_empty())
            .or_else(|| s.get_option("rtp_ports").filter(|x| !x.is_empty()))
        {
            cfg.latency = v.to_string();
        }
        if let Some(v) = s.get_option("codec").filter(|x| !x.is_empty()) {
            cfg.codec = v.to_string();
        }
        if let Some(v) = s.get_option("drift") {
            cfg.drift = is_truthy(Some(v));
        }
        if let Some(v) = s.get_option("extra_args") {
            cfg.extra_args = v.to_string();
        }
    }
    cfg
}

fn is_safe_iface(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 32
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn is_safe_latency(s: &str) -> bool {
    if s.is_empty() {
        return true;
    }
    s.len() <= 24
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b':' | b'f'))
}

fn is_safe_codec(s: &str) -> bool {
    matches!(s, "flac" | "mp3" | "aac" | "wav" | "pcm")
}

fn is_safe_extra_args(s: &str) -> bool {
    s.len() <= 128
        && !s.bytes().any(|b| {
            b < 0x20
                || b == 0x7f
                || matches!(b, b';' | b'|' | b'&' | b'$' | b'`' | b'(' | b')' | b'\'' | b'"')
        })
}

fn render_airconnect_uci(cfg: &AirConnectConfig) -> String {
    format!(
        "config airconnect 'global'\n\
         \toption enabled '{}'\n\
         \toption upnp_enabled '{}'\n\
         \toption cast_enabled '{}'\n\
         \toption interface '{}'\n\
         \toption base_port '{}'\n\
         \toption latency '{}'\n\
         \toption codec '{}'\n\
         \toption drift '{}'\n\
         \toption extra_args '{}'\n",
        u8::from(cfg.enabled),
        u8::from(cfg.upnp_enabled),
        u8::from(cfg.cast_enabled),
        cfg.interface,
        cfg.base_port,
        cfg.latency,
        cfg.codec,
        u8::from(cfg.drift),
        cfg.extra_args,
    )
}

pub(super) fn write_airconnect_detail(
    w: &mut JsonWriter,
    sysroot: Option<&Path>,
) -> (bool, bool, u32, String) {
    let proc_root = resolve_path(sysroot, "/proc");
    let installed = resolve_path(sysroot, "/usr/bin/airupnp").exists()
        || resolve_path(sysroot, "/usr/bin/aircast").exists()
        || resolve_path(sysroot, "/etc/init.d/airconnect").exists();
    let pid = scan_proc_for_names(&proc_root, &["airupnp", "aircast"]);
    let running = pid.is_some();
    let cfg = load_airconnect_config(sysroot);
    let summary = if !installed {
        "未安装".to_string()
    } else if running {
        format!(
            "运行中 · {} ({})",
            if cfg.upnp_enabled && cfg.cast_enabled {
                "UPnP+Cast"
            } else if cfg.upnp_enabled {
                "UPnP/DLNA"
            } else {
                "Chromecast"
            },
            cfg.codec
        )
    } else if cfg.enabled {
        "已启用待启动".to_string()
    } else {
        "已安装未启用".to_string()
    };

    w.kv_str("zh_name", "AirConnect 隔空投屏桥接");
    w.kv_bool("installed", installed);
    w.kv_bool("running", running);
    w.kv_u64("pid", pid.unwrap_or(0) as u64);
    w.kv_bool("has_native_config", true);
    w.kv_u64("webui_port", 0);
    w.kv_str("webui_path", "");
    w.kv_str("route_hint", "");
    w.kv_str("summary", &summary);

    w.key_obj("config");
    w.kv_bool("enabled", cfg.enabled);
    w.kv_bool("upnp_enabled", cfg.upnp_enabled);
    w.kv_bool("cast_enabled", cfg.cast_enabled);
    w.kv_str("interface", &cfg.interface);
    w.kv_u64("base_port", cfg.base_port as u64);
    w.kv_str("latency", &cfg.latency);
    w.kv_str("codec", &cfg.codec);
    w.kv_bool("drift", cfg.drift);
    w.kv_str("extra_args", &cfg.extra_args);
    w.end_obj();

    let logs = collect_app_logs(sysroot, "airconnect", &["airupnp", "aircast", "airconnect"], &[]);
    w.key_arr("logs");
    for line in &logs {
        w.val_str(line);
    }
    w.end_arr();

    (installed, running, pid.unwrap_or(0), summary)
}

pub(super) fn handle_airconnect_post(
    root: &JVal,
    action: &str,
    sysroot: Option<&Path>,
    req_id: &str,
) -> Result<AppDetailReply, HttpResponse> {
    let _guard = lock_store();
    let cfg_path = resolve_path(sysroot, "/etc/config/airconnect");
    let mut cfg = load_airconnect_config(sysroot);

    match action {
        "save" | "apply" => {
            if let Some(b) = root.get("enabled").and_then(|v| v.as_bool_flex()) {
                cfg.enabled = b;
            }
            if let Some(b) = root.get("upnp_enabled").and_then(|v| v.as_bool_flex()) {
                cfg.upnp_enabled = b;
            }
            if let Some(b) = root.get("cast_enabled").and_then(|v| v.as_bool_flex()) {
                cfg.cast_enabled = b;
            }
            if let Some(s) = root.get("interface").and_then(|v| v.as_str()) {
                let t = s.trim();
                if !is_safe_iface(t) {
                    return Err(HttpResponse::error_json(
                        400,
                        "VALIDATION_ERROR",
                        "invalid interface name",
                        req_id,
                    ));
                }
                cfg.interface = t.to_string();
            }
            if let Some(p) = root.get("base_port").and_then(|v| v.as_u64_flex()) {
                if !(49152..=65500).contains(&p) {
                    return Err(HttpResponse::error_json(
                        400,
                        "VALIDATION_ERROR",
                        "base_port must be 49152..65500",
                        req_id,
                    ));
                }
                cfg.base_port = p as u16;
            }
            if let Some(s) = root
                .get("latency")
                .or_else(|| root.get("rtp_ports"))
                .and_then(|v| v.as_str())
            {
                let t = s.trim();
                if !is_safe_latency(t) {
                    return Err(HttpResponse::error_json(
                        400,
                        "VALIDATION_ERROR",
                        "invalid latency format (expected e.g. 1000:2000)",
                        req_id,
                    ));
                }
                cfg.latency = t.to_string();
            }
            if let Some(s) = root.get("codec").and_then(|v| v.as_str()) {
                let t = s.trim();
                if !is_safe_codec(t) {
                    return Err(HttpResponse::error_json(
                        400,
                        "VALIDATION_ERROR",
                        "codec must be flac|mp3|aac|wav|pcm",
                        req_id,
                    ));
                }
                cfg.codec = t.to_string();
            }
            if let Some(b) = root.get("drift").and_then(|v| v.as_bool_flex()) {
                cfg.drift = b;
            }
            if let Some(s) = root.get("extra_args").and_then(|v| v.as_str()) {
                let t = s.trim();
                if !is_safe_extra_args(t) {
                    return Err(HttpResponse::error_json(
                        400,
                        "VALIDATION_ERROR",
                        "extra_args contains forbidden characters",
                        req_id,
                    ));
                }
                cfg.extra_args = t.to_string();
            }
            let rendered = render_airconnect_uci(&cfg);
            write_atomic_0600(&cfg_path, &rendered).map_err(|e| {
                HttpResponse::error_json(500, "IO_ERROR", &format!("save failed: {e}"), req_id)
            })?;
            if sysroot.is_none() {
                if cfg.enabled {
                    let _ = run_clean_status_timeout("/etc/init.d/airconnect", &["enable"], 8000);
                    let _ = run_clean_status_timeout("/etc/init.d/airconnect", &["restart"], 8000);
                } else {
                    let _ = run_clean_status_timeout("/etc/init.d/airconnect", &["stop"], 8000);
                    let _ = run_clean_status_timeout("/etc/init.d/airconnect", &["disable"], 8000);
                }
            }
        }
        "start" | "restart" => {
            cfg.enabled = true;
            let _ = write_atomic_0600(&cfg_path, &render_airconnect_uci(&cfg));
            if sysroot.is_none() {
                let _ = run_clean_status_timeout("/etc/init.d/airconnect", &["enable"], 8000);
                let _ = run_clean_status_timeout("/etc/init.d/airconnect", &[action], 8000);
            }
        }
        "stop" => {
            cfg.enabled = false;
            let _ = write_atomic_0600(&cfg_path, &render_airconnect_uci(&cfg));
            if sysroot.is_none() {
                let _ = run_clean_status_timeout("/etc/init.d/airconnect", &["stop"], 8000);
                let _ = run_clean_status_timeout("/etc/init.d/airconnect", &["disable"], 8000);
            }
        }
        _ => {
            return Err(HttpResponse::error_json(
                400,
                "VALIDATION_ERROR",
                "unsupported airconnect action",
                req_id,
            ));
        }
    }

    let msg = match action {
        "stop" => "AirConnect 已停止并禁用自启",
        "start" => "AirConnect 已启用并启动",
        "restart" => "AirConnect 已重启",
        _ => {
            if cfg.enabled {
                "AirConnect 配置已保存并重启"
            } else {
                "AirConnect 配置已保存（未启用）"
            }
        }
    };
    Ok(AppDetailReply {
        action: action.to_string(),
        applied_live: sysroot.is_none(),
        message: msg.to_string(),
        use_live_sysroot: false,
        tailscale_login_url_fallback: None,
        version: None,
    })
}
