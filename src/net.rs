//! The only place reqwest clients are built; `clippy.toml` bans building them elsewhere.

/// For servers on this machine. reqwest proxies 127.0.0.1 through `HTTP(S)_PROXY` too (OR-352).
#[allow(clippy::disallowed_methods)]
pub fn loopback_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .tls_built_in_root_certs(false)
}

/// For internet hosts; honors `HTTP(S)_PROXY` and `NO_PROXY`.
#[allow(clippy::disallowed_methods)]
pub fn remote_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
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
