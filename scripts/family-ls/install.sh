#!/bin/bash
# Usage: install.sh /path/to/mounted/Antigravity\ IDE.app
set -euo pipefail
umask 077
cd "$(dirname "$0")"
runtime="$HOME/Library/Application Support/GFA-LS"
data="${GFA_DATA_DIR:-$HOME/.config/gfa-local}"
mkdir -p "$runtime" "$data" "$HOME/Library/LaunchAgents"
if [[ $# == 1 ]]; then
  src="$1/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm"
  test -x "$src"
  codesign --verify --strict "$src"
  codesign -dv "$src" 2>&1 | grep -q '^TeamIdentifier=EQHXZ8M8AV$'
  cp "$src" "$runtime/language_server.new"
  mv "$runtime/language_server.new" "$runtime/language_server"
  cp "$1/Contents/Info.plist" "$runtime/Info.plist"
fi
test -x "$runtime/language_server"
if ! openssl x509 -in "$runtime/cert.pem" -checkend 86400 -noout >/dev/null 2>&1; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj /CN=localhost \
    -keyout "$runtime/key.pem" -out "$runtime/cert.pem" 2>/dev/null
fi
label=local.gfa.family-ls
plist="$HOME/Library/LaunchAgents/$label.plist"
python3 - "$plist" "$label" "$(command -v node)" "$PWD/bridge.cjs" "$data" <<'PY'
import plistlib,sys
_,path,label,node,script,data=sys.argv
with open(path,'wb') as f:
    plistlib.dump(dict(Label=label,ProgramArguments=[node,script],
        EnvironmentVariables=dict(GFA_DATA_DIR=data),RunAtLoad=True,KeepAlive=True,ThrottleInterval=20),f)
PY
domain="gui/$(id -u)"
launchctl bootout "$domain/$label" 2>/dev/null || true
launchctl bootstrap "$domain" "$plist"
