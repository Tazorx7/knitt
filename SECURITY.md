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
- Release artifacts are signed for the AppImage updater; private signing keys
  are kept as repository secrets and never shipped.

## Known limits
- The webview currently runs without a Content-Security-Policy
  (`app.security.csp` is `null`).
- Git LFS commands use the Git credential helpers already configured on the
  machine for private repositories; Knitt does not hand its keyring token to
  `git-lfs`.
