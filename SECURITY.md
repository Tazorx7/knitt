# Security policy

## Reporting a vulnerability
Report security vulnerabilities privately to the maintainers. Do not open a public issue.

## Security practices
- GitHub tokens live in the Linux Secret Service via `keyring`, never in the
  frontend, `settings.json`, logs or crash reports.
- Repository IPC commands validate paths before reading or writing: absolute
  paths and `..` are refused, and working-tree reads stay inside the
  canonical repository directory so a symlink cannot escape it.
- External tools (editor, difftool, mergetool, terminal, file manager) are
  launched with an argument vector, never through a shell.
- Destructive actions require a named confirmation, force push uses
  `--force-with-lease`, and opt-in crash reports stay local and redact paths.
- The webview runs under a Content-Security-Policy (`app.security.csp`):
  scripts, workers, fonts and stylesheets are limited to the bundled frontend,
  connections to Tauri IPC (`ipc:` / `http://ipc.localhost`), images to the
  bundle, `data:` URLs and HTTPS (GitHub avatars), and objects, frames, base
  URLs and form submissions are blocked. `script-src` is `'self'` with no
  `'unsafe-eval'`. Development uses a separate `devCsp` that adds the Vite dev
  server origin and WebSocket for HMR; it is not used in bundles.
- Release artifacts are signed for the AppImage updater; private signing keys
  are kept as repository secrets and never shipped.

## Known limits
- Inline styles are allowed (`style-src 'self' 'unsafe-inline'`) because React
  and Monaco set style attributes and inject stylesheets at runtime; scripts
  remain restricted to the bundle.
- Git LFS commands use the Git credential helpers already configured on the
  machine for private repositories; Knitt does not hand its keyring token to
  `git-lfs`.
