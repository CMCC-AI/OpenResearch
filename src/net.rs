//! The only place reqwest clients are built; `clippy.toml` bans building them elsewhere.

/// For servers on this machine. reqwest proxies 127.0.0.1 through `HTTP(S)_PROXY` too (OR-352).
#[allow(clippy::disallowed_methods)]
pub fn loopback_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .tls_built_in_root_certs(false)
}

/// For internet hosts; honors desktop proxy preferences (defaulting to direct).
#[allow(clippy::disallowed_methods)]
pub fn remote_client() -> reqwest::ClientBuilder {
    crate::desktop_prefs::apply_proxy_to_builder(reqwest::Client::builder())
}

/// Builds a client using explicit candidate proxy settings for connection testing.
#[allow(clippy::disallowed_methods)]
pub fn build_proxy_test_client(
    mode: crate::desktop_prefs::ProxyMode,
    protocol: crate::desktop_prefs::ProxyProtocol,
    host: &str,
    port: u16,
    bypass: &str,
) -> reqwest::ClientBuilder {
    crate::desktop_prefs::apply_explicit_proxy(
        reqwest::Client::builder(),
        mode,
        protocol,
        host,
        port,
        bypass,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_and_remote_clients_build() {
        assert!(loopback_client().build().is_ok());
        assert!(remote_client().no_proxy().build().is_ok());
    }
}
