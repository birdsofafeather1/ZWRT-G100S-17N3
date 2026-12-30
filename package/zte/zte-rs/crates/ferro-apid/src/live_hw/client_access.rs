// SPDX-License-Identifier: GPL-2.0-only
//! Shared link evidence for the home snapshot and the full client list.
//! A bridge, a lease and a traffic counter say nothing about the physical link.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use zte_sqm_ctl::parse::parse_mac_str;
use zte_sys::json::JsonWriter;

use super::wireless::{format_wired_port_label, WifiClientInfo};
use crate::zmesh::{normalize_mesh_band, MeshRemoteClient};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum AccessKind {
    #[default]
    Unknown,
    Wifi,
    Wired,
}

/// Only descriptive fields belong here. Never retain live signal, rates or association state.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ClientAccess {
    pub kind: AccessKind,
    pub band: String,
    pub wifi_standard: String,
    pub mld_sta: bool,
    pub mld_bands: String,
    pub port_label: String,
}

pub(crate) fn is_local_wifi_dev(dev: &str) -> bool {
    dev.starts_with("phy")
        || dev.starts_with("wl")
        || dev.starts_with("ra")
        || dev.starts_with("zte-mld")
}

/// Admission to the LAN table is separate from evidence of a wired port.
pub(crate) fn is_lan_neighbor_dev(dev: &str) -> bool {
    let dev = dev.trim();
    matches!(dev, "" | "br-lan" | "mesh-eth")
        || dev.starts_with("lan")
        || dev.starts_with("eth")
        || dev.starts_with("sfp")
        || is_local_wifi_dev(dev)
}

/// Dynamic LAN neighbor policy derived from `/etc/config/network`.
/// Excludes ports reassigned to `wan*` (e.g. `lan1` used as Ethernet WAN)
/// or removed from `br-lan` when bridge port membership is declared.
#[derive(Clone, Debug, Default)]
pub(crate) struct LanNeighborPolicy {
    has_network_cfg: bool,
    wan_devices: BTreeSet<String>,
    br_lan_ports: BTreeSet<String>,
}

fn base_netdev_name(raw: &str) -> String {
    let trimmed = raw.trim().trim_start_matches('@');
    trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .trim()
        .to_ascii_lowercase()
}

fn unquote_uci_val(raw: &str) -> &str {
    raw.trim().trim_matches(|c| c == '\'' || c == '"')
}

impl LanNeighborPolicy {
    pub fn from_network_cfg(text: &str) -> Self {
        let mut policy = Self {
            has_network_cfg: true,
            ..Self::default()
        };
        let mut section_kind = String::new();
        let mut section_name = String::new();
        let mut device_name = String::new();
        let mut device_ports: Vec<String> = Vec::new();
        let mut iface_devices: Vec<String> = Vec::new();

        let flush = |policy: &mut Self,
                     kind: &str,
                     name: &str,
                     dev_name: &str,
                     ports: &[String],
                     idevs: &[String]| {
            if kind == "interface" {
                let low = name.to_ascii_lowercase();
                if low == "wan" || low.starts_with("wan") {
                    for d in idevs {
                        let base = base_netdev_name(d);
                        if !base.is_empty() && base != "br-lan" && base != "lo" {
                            policy.wan_devices.insert(base);
                        }
                    }
                }
            } else if kind == "device" && dev_name == "br-lan" {
                for p in ports {
                    let base = base_netdev_name(p);
                    if !base.is_empty() {
                        policy.br_lan_ports.insert(base);
                    }
                }
            }
        };

        for raw in text.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some(rest) = line.strip_prefix("config ") {
                flush(
                    &mut policy,
                    &section_kind,
                    &section_name,
                    &device_name,
                    &device_ports,
                    &iface_devices,
                );
                let mut it = rest.split_ascii_whitespace();
                section_kind = it.next().unwrap_or("").to_string();
                section_name = unquote_uci_val(it.next().unwrap_or("")).to_string();
                device_name.clear();
                device_ports.clear();
                iface_devices.clear();
                continue;
            }
            let rest = line
                .strip_prefix("option ")
                .or_else(|| line.strip_prefix("list "));
            let Some(rest) = rest else {
                continue;
            };
            let mut it = rest.split_ascii_whitespace();
            let Some(key) = it.next() else {
                continue;
            };
            let Some(val_raw) = it.next() else {
                continue;
            };
            let val = unquote_uci_val(val_raw).to_string();
            match (section_kind.as_str(), key) {
                ("interface", "device") | ("interface", "ifname") => iface_devices.push(val),
                ("device", "name") => device_name = val,
                ("device", "ports") => device_ports.push(val),
                _ => {}
            }
        }
        flush(
            &mut policy,
            &section_kind,
            &section_name,
            &device_name,
            &device_ports,
            &iface_devices,
        );
        policy
    }

    pub fn load(sysroot: Option<&Path>) -> Self {
        let p = match sysroot {
            None => PathBuf::from("/etc/config/network"),
            Some(root) if root == Path::new("/") => PathBuf::from("/etc/config/network"),
            Some(root) => root.join("etc/config/network"),
        };
        match fs::read_to_string(p) {
            Ok(text) => Self::from_network_cfg(&text),
            Err(_) => Self::default(),
        }
    }

    pub fn allows(&self, dev: &str) -> bool {
        let trimmed = dev.trim();
        if !is_lan_neighbor_dev(trimmed) {
            return false;
        }
        if !self.has_network_cfg
            || matches!(trimmed, "" | "br-lan" | "mesh-eth")
            || is_local_wifi_dev(trimmed)
        {
            return true;
        }
        let base = base_netdev_name(trimmed);
        if self.wan_devices.contains(&base) {
            return false;
        }
        if !self.br_lan_ports.is_empty()
            && (base.starts_with("lan") || base.starts_with("eth") || base.starts_with("sfp"))
        {
            return self.br_lan_ports.contains(&base);
        }
        true
    }
}

impl ClientAccess {
    pub fn from_interface(iface: &str) -> Self {
        let name = iface.trim().to_ascii_lowercase();
        if is_local_wifi_dev(&name) {
            Self {
                kind: AccessKind::Wifi,
                ..Self::default()
            }
        } else if matches!(
            name.as_str(),
            "lan1"
                | "lan2"
                | "lan3"
                | "lan4"
                | "lan5"
                | "fttr0"
                | "mesh-eth"
                | "sfp"
                | "sfp-lan"
                | "sfp-wan"
                | "sfp0"
                | "sfp1"
        ) || name
            .strip_prefix("eth")
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
        {
            Self {
                kind: AccessKind::Wired,
                port_label: if name == "mesh-eth" {
                    String::new()
                } else {
                    format_wired_port_label(&name)
                },
                ..Self::default()
            }
        } else {
            Self::default()
        }
    }

    pub fn station(info: &WifiClientInfo) -> Self {
        let mut access = Self {
            kind: AccessKind::Wifi,
            wifi_standard: info.wifi_standard.clone(),
            mld_sta: info.mld_sta,
            ..Self::default()
        };
        if info.mld_sta {
            access.band = "MLO".into();
            access.mld_bands = info.bands.join("+");
        } else if let [band] = info.bands.as_slice() {
            // Conflicting observations while roaming do not identify a single band.
            access.band = (*band).into();
        }
        access
    }

    pub fn mesh(info: &MeshRemoteClient) -> (&'static str, Self) {
        if !info.is_wireless {
            return (
                "mesh-eth",
                Self {
                    kind: AccessKind::Wired,
                    port_label: info.port_label.clone(),
                    ..Self::default()
                },
            );
        }
        let band = normalize_mesh_band(&info.band);
        let iface = match band {
            "2.4G" => "mesh-2g",
            "5G" => "mesh-5g",
            "6G" => "mesh-6g",
            _ => "mesh-wifi",
        };
        let pm = info.phy_mode.to_ascii_lowercase();
        let standard = if pm.contains("eht") || pm.contains("11be") || pm.contains("wi-fi 7") {
            "Wi-Fi 7".into()
        } else if pm.contains("he") || pm.contains("11ax") || pm.contains("wi-fi 6") {
            "Wi-Fi 6".into()
        } else if pm.contains("vht") || pm.contains("11ac") || pm.contains("wi-fi 5") {
            "Wi-Fi 5".into()
        } else if pm.contains("ht") || pm.contains("11n") || pm.contains("wi-fi 4") {
            "Wi-Fi 4".into()
        } else if !info.phy_mode.is_empty() {
            info.phy_mode.clone()
        } else if !band.is_empty() {
            format!("Mesh {band}")
        } else {
            "Mesh Wi-Fi".into()
        };
        (
            iface,
            Self {
                kind: AccessKind::Wifi,
                band: band.into(),
                wifi_standard: standard,
                mld_sta: pm.contains("mlo"),
                port_label: info.port_label.clone(),
                ..Self::default()
            },
        )
    }

    /// Call only after the bridge/FDB gate has decided final liveness. A stale Wi-Fi
    /// forwarding hint is not a past association, and a cache hit never brings a client online.
    pub fn resolve(
        &mut self,
        sysroot: Option<&Path>,
        mac: &str,
        online: bool,
        interface: &mut String,
    ) {
        static HISTORY: Mutex<AccessHistory> = Mutex::new(AccessHistory {
            entries: BTreeMap::new(),
            sequence: 0,
        });
        if online && self.kind == AccessKind::Unknown {
            return;
        }
        if !online {
            interface.clear();
            if self.kind != AccessKind::Wired {
                *self = Self::default();
            }
        }
        let Some(mac) = parse_mac_str(mac) else {
            return;
        };
        let key = (sysroot.map(Path::to_owned), mac);
        let mut history = HISTORY.lock().unwrap_or_else(|e| e.into_inner());
        if online {
            history.remember(key, self);
        } else if let Some((_, last)) = history.entries.get(&key) {
            self.clone_from(last);
            self.mld_bands.clear(); // Last access type is history, current links are not.
        }
    }

    pub fn connection(&self, online: bool, via_mesh: bool) -> &'static str {
        if !online {
            return "offline";
        }
        match self.kind {
            AccessKind::Unknown => "unknown",
            AccessKind::Wired if via_mesh => "mesh_eth",
            AccessKind::Wired => "wired",
            AccessKind::Wifi if via_mesh => match self.band.as_str() {
                "2.4G" => "mesh_2g",
                "5G" => "mesh_5g",
                "6G" => "mesh_6g",
                _ => "mesh_wifi",
            },
            AccessKind::Wifi if self.mld_sta => "wifi_mlo",
            AccessKind::Wifi => match self.band.as_str() {
                "2.4G" => "wifi_2g",
                "5G" => "wifi_5g",
                "6G" => "wifi_6g",
                _ => "wifi",
            },
        }
    }

    pub fn write_json(&self, w: &mut JsonWriter, online: bool, via_mesh: bool) {
        let (kind, access_type) = match self.kind {
            AccessKind::Wifi => ("wireless", "wifi"),
            AccessKind::Wired => ("wired", "wired"),
            AccessKind::Unknown => ("unknown", "unknown"),
        };
        w.kv_str("kind", kind);
        w.kv_str("access_type", access_type);
        w.kv_str("connection", self.connection(online, via_mesh));
        w.kv_str("band", &self.band);
        w.kv_str("wifi_standard", &self.wifi_standard);
        w.kv_bool("mld_sta", self.mld_sta);
        if self.mld_sta {
            w.kv_str("mld_bands", &self.mld_bands);
        }
        w.kv_str("port_label", &self.port_label);
    }
}

// A fixture root is its own namespace. Live snapshots use None and the same six MAC bytes.
type AccessKey = (Option<PathBuf>, [u8; 6]);
const MAX_ACCESS_HISTORY: usize = 512;

#[derive(Default)]
struct AccessHistory {
    entries: BTreeMap<AccessKey, (u64, ClientAccess)>,
    sequence: u64,
}

impl AccessHistory {
    fn remember(&mut self, key: AccessKey, access: &ClientAccess) {
        self.sequence += 1;
        if let Some((seen, last)) = self.entries.get_mut(&key) {
            *seen = self.sequence;
            // A timeout or FDB-only Wi-Fi hint has no new band evidence. Keep
            // history without labelling the live row with a stale association.
            if access.kind == AccessKind::Wifi
                && access.band.is_empty()
                && last.kind == AccessKind::Wifi
                && !last.band.is_empty()
            {
                return;
            }
            if last != access {
                last.clone_from(access);
            }
            return;
        }
        if self.entries.len() >= MAX_ACCESS_HISTORY {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (seen, _))| *seen)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(key, (self.sequence, access.clone()));
    }
}

#[derive(Default)]
pub(crate) struct AccessCounts {
    pub online: u64,
    pub wireless: u64,
    pub wired: u64,
    pub wireless_total: u64,
    pub wired_total: u64,
}

pub(crate) fn count_access(entries: impl Iterator<Item = (bool, AccessKind)>) -> AccessCounts {
    let mut counts = AccessCounts::default();
    for (online, kind) in entries {
        counts.online += u64::from(online);
        match kind {
            AccessKind::Wifi => {
                counts.wireless_total += 1;
                counts.wireless += u64::from(online);
            }
            AccessKind::Wired => {
                counts.wired_total += 1;
                counts.wired += u64::from(online);
            }
            AccessKind::Unknown => {}
        }
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_online_wifi_does_not_erase_last_band_or_revive_a_client() {
        let root = Some(Path::new("/fixtures/wifi-timeout"));
        let mac = "02:01:02:03:04:05";
        let mut iface = "phy0.1-ap0".to_owned();
        let mut confirmed = ClientAccess::station(&WifiClientInfo {
            associated: true,
            bands: vec!["5G"],
            wifi_standard: "Wi-Fi 6".into(),
            ..Default::default()
        });
        confirmed.resolve(root, mac, true, &mut iface);
        let mut unknown = ClientAccess::from_interface("zte-mld0");
        unknown.resolve(root, mac, true, &mut iface);
        assert!(unknown.band.is_empty());
        unknown.resolve(root, mac, false, &mut iface);
        assert_eq!(unknown, confirmed);
        assert_eq!(unknown.connection(false, false), "offline");
        assert!(iface.is_empty());

        let mut wired = ClientAccess::from_interface("lan2");
        wired.resolve(root, mac, true, &mut iface);
        unknown.resolve(root, mac, false, &mut iface);
        assert_eq!(unknown, wired);
    }

    #[test]
    fn history_evicts_the_least_recent_online_observation() {
        let mut history = AccessHistory::default();
        let key = |n: usize| (None, [2, 0, 0, 0, (n >> 8) as u8, n as u8]);
        let lan = ClientAccess::from_interface("lan2");
        for i in 0..MAX_ACCESS_HISTORY {
            history.remember(key(i), &lan);
        }
        history.remember(key(0), &ClientAccess::from_interface("wlan1"));
        history.remember(key(MAX_ACCESS_HISTORY), &lan);
        assert_eq!(history.entries.len(), MAX_ACCESS_HISTORY);
        assert_eq!(history.entries[&key(0)].1.kind, AccessKind::Wifi);
        assert!(!history.entries.contains_key(&key(1)));
    }

    #[test]
    fn lan_neighbor_policy_excludes_wan_reassigned_lan_port() {
        let cfg = "\
config device
\toption name 'br-lan'
\toption type 'bridge'
\tlist ports 'lan2'
\tlist ports 'lan3'
\tlist ports 'lan4'

config interface 'wan'
\toption device 'lan1'
\toption proto 'dhcp'

config interface 'wan6'
\toption device 'lan1.100'
\toption proto 'dhcpv6'
";
        let policy = LanNeighborPolicy::from_network_cfg(cfg);
        assert!(!policy.allows("lan1"));
        assert!(!policy.allows("lan1.100"));
        assert!(!policy.allows("wan"));
        assert!(policy.allows("lan2"));
        assert!(policy.allows("br-lan"));
        assert!(policy.allows("phy0-ap0"));
        assert!(!policy.allows("eth0"));
        assert!(!policy.allows("sfp-wan"));

        let empty = LanNeighborPolicy::default();
        assert!(empty.allows("lan1"));
        assert!(empty.allows("br-lan"));
        assert!(!empty.allows("pon"));
    }
}
