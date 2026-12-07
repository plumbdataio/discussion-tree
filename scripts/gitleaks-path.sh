#!/bin/sh
# Print the gitleaks binary to use, or nothing. Sourced by .githooks/pre-commit
# and .githooks/pre-push. Looks on PATH, then in the usual per-user / Homebrew
# spots (git hooks often run with a thinner PATH than an interactive shell).
command -v gitleaks 2>/dev/null ||
  ls "$HOME/.local/bin/gitleaks" "$HOME/.local/bin/gitleaks.exe" \
    /opt/homebrew/bin/gitleaks /usr/local/bin/gitleaks 2>/dev/null | head -1
