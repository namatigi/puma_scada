//! Serving the HMI and the studio to other devices on the network.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener};

/// Ports tried first, so the studio keeps its origin (and its saved layout)
/// from one start to the next, and tablets keep their bookmarks. A random free
/// port if all are taken.
pub const PREFERRED_PORTS: std::ops::Range<u16> = 47801..47811;

/// The address the runtime listens on: this computer only, or every network
/// card (`lan`).
pub fn pick_listen(lan: bool) -> SocketAddr {
    let ip = if lan { Ipv4Addr::UNSPECIFIED } else { Ipv4Addr::LOCALHOST };
    for port in PREFERRED_PORTS {
        let addr = SocketAddr::from((ip, port));
        if TcpListener::bind(addr).is_ok() {
            return addr;
        }
    }
    SocketAddr::from((ip, 0))
}

/// The computer's IPv4 addresses that other devices can reach (no loopback,
/// no link-local `169.254.*`), Wi-Fi and Ethernet before virtual adapters.
pub fn lan_addresses() -> Vec<(String, Ipv4Addr)> {
    let mut out: Vec<(String, Ipv4Addr)> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|i| match i.ip() {
            IpAddr::V4(ip) if reachable(ip) => Some((i.name.clone(), ip)),
            _ => None,
        })
        .collect();
    out.sort_by_key(|(name, ip)| (is_virtual(name), *ip));
    out.dedup_by_key(|(_, ip)| *ip);
    out
}

fn reachable(ip: Ipv4Addr) -> bool {
    !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified()
}

/// Hyper-V, WSL, Docker, VirtualBox and VPN adapters: listed last.
fn is_virtual(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    ["vethernet", "wsl", "docker", "virtualbox", "vmware", "hyper-v", "loopback", "tailscale", "zerotier"].iter().any(|v| n.contains(v))
}

/// The message that tells the engineer which addresses to type on a tablet.
pub fn addresses_text(addrs: &[(String, Ipv4Addr)], port: u16) -> String {
    if addrs.is_empty() {
        return format!(
            "This computer has no network address yet (no network cable or Wi-Fi?).\n\nOnce it has one, other devices open http://<its address>:{port}/hmi/."
        );
    }
    let mut s = String::from("Other devices on the network open the HMI or the studio at:\n");
    for (name, ip) in addrs {
        s.push_str(&format!("\n{name}\n   HMI:     http://{ip}:{port}/hmi/\n   Studio:  http://{ip}:{port}/studio/\n"));
    }
    s.push_str(
        "\nEveryone signs in with a user of the project. If Windows Firewall asked, allow Moviclone Studio on private networks; \
         a device that cannot connect is usually stopped by the firewall.",
    );
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listens_on_loopback_or_every_card() {
        let local = pick_listen(false);
        assert!(local.ip().is_loopback());
        let lan = pick_listen(true);
        assert!(lan.ip().is_unspecified());
    }

    #[test]
    fn real_adapters_come_before_virtual_ones() {
        assert!(is_virtual("vEthernet (WSL (Hyper-V firewall))"));
        assert!(!is_virtual("Wi-Fi"));
        assert!(!reachable(Ipv4Addr::new(169, 254, 1, 2)));
        assert!(reachable(Ipv4Addr::new(10, 97, 152, 126)));
        for (name, ip) in lan_addresses() {
            assert!(reachable(ip), "{name} {ip}");
        }
    }

    #[test]
    fn the_message_lists_hmi_and_studio_per_address() {
        let t = addresses_text(&[("Wi-Fi".into(), Ipv4Addr::new(10, 0, 0, 5))], 47801);
        assert!(t.contains("http://10.0.0.5:47801/hmi/"));
        assert!(t.contains("http://10.0.0.5:47801/studio/"));
        assert!(addresses_text(&[], 47801).contains("no network address"));
    }
}
