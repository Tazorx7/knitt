pub mod autostart;
pub mod crash;
pub mod diagnostics;
pub mod paths;
pub mod settings;
pub mod ssh;

/// Tauri's application identifier, and the reverse-DNS name the app uses in
/// AppStream and desktop metadata. It also prefixes the keyring service and the
/// HTTP user agent, so it lives in exactly one place here and is mirrored in
/// `tauri.conf.json`, which JSON cannot import.
pub const APP_ID: &str = "io.github.tazorx7.knitt";

#[cfg(test)]
mod tests {
    use serde_json::Value;

    fn security() -> Value {
        let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json"))
            .expect("tauri.conf.json is valid JSON");
        config["app"]["security"].clone()
    }

    fn directive<'a>(csp: &'a Value, key: &str) -> &'a str {
        csp[key]
            .as_str()
            .unwrap_or_else(|| panic!("CSP directive `{key}` must be a string"))
    }

    #[test]
    fn production_csp_restricts_scripts_and_allows_tauri_ipc() {
        let security = security();
        let csp = &security["csp"];
        assert!(!csp.is_null(), "app.security.csp must not be null");
        assert_eq!(directive(csp, "script-src"), "'self'");
        assert_eq!(directive(csp, "object-src"), "'none'");
        assert!(
            !csp.to_string().contains("unsafe-eval"),
            "production CSP must not allow eval"
        );
        let connect = directive(csp, "connect-src");
        for source in ["ipc:", "http://ipc.localhost"] {
            assert!(
                connect.split_whitespace().any(|s| s == source),
                "production connect-src must include {source}"
            );
        }
    }

    #[test]
    fn dev_csp_allows_the_vite_dev_server_and_hmr_socket() {
        let security = security();
        let csp = &security["devCsp"];
        assert!(!csp.is_null(), "app.security.devCsp must configure dev");
        let connect = directive(csp, "connect-src");
        for source in [
            "ipc:",
            "http://ipc.localhost",
            "http://localhost:1420",
            "ws://localhost:1420",
        ] {
            assert!(
                connect.split_whitespace().any(|s| s == source),
                "dev connect-src must include {source}"
            );
        }
    }
}
