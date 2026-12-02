#!/bin/sh
set -eu

key=${MUSE_SSH_KEY:-}
local_port=${MUSE_TUNNEL_LOCAL_PORT:-18081}
target=${MUSE_TUNNEL_TARGET:-muse-tunnel@119.29.119.26}
app_support="$HOME/Library/Application Support/Coke Muse"
launch_agents="$HOME/Library/LaunchAgents"
logs="$HOME/Library/Logs/Coke Muse"
identity="$app_support/vps-tunnel-existing.pem"
plist="$launch_agents/com.coke.muse.tunnel.plist"
label=com.coke.muse.tunnel

if [ -z "$key" ]; then
  echo "Set MUSE_SSH_KEY to the existing VPS identity file." >&2
  exit 2
fi
case "$key" in
  /*) ;;
  *) key="$PWD/$key" ;;
esac
if [ ! -f "$key" ] || [ -L "$key" ]; then
  echo "MUSE_SSH_KEY must be a regular, non-symlink file." >&2
  exit 2
fi
if [ "$(stat -f '%u' "$key")" != "$(id -u)" ]; then
  echo "MUSE_SSH_KEY must be owned by the current user." >&2
  exit 2
fi
case "$(stat -f '%Lp' "$key")" in
  400|600) ;;
  *) echo "MUSE_SSH_KEY must have mode 0400 or 0600." >&2; exit 2 ;;
esac
case "$local_port" in
  ''|*[!0-9]*) echo "MUSE_TUNNEL_LOCAL_PORT must be numeric." >&2; exit 2 ;;
esac
case "$target" in
  muse-tunnel@*) ;;
  *) echo "MUSE_TUNNEL_TARGET must use the restricted muse-tunnel account." >&2; exit 2 ;;
esac

mkdir -p "$app_support" "$launch_agents" "$logs"
chmod 0700 "$app_support" "$logs"
if [ -e "$identity" ]; then
  if [ ! -f "$identity" ] || [ -L "$identity" ] || ! cmp -s "$key" "$identity"; then
    echo "Refusing to overwrite an existing, different Muse tunnel identity." >&2
    exit 3
  fi
fi
tmp_identity=$(/usr/bin/mktemp "$app_support/.vps-tunnel.XXXXXX")
tmp_plist="$app_support/com.coke.muse.tunnel.plist.tmp"
trap 'rm -f "$tmp_identity" "$tmp_plist"' EXIT HUP INT TERM
(umask 077; /bin/cat "$key" > "$tmp_identity")
chmod 0600 "$tmp_identity"
if ! cmp -s "$key" "$tmp_identity"; then
  echo "Could not create a byte-identical Muse tunnel identity." >&2
  exit 3
fi
mv -f "$tmp_identity" "$identity"

xml_escape() {
  /usr/bin/sed \
    -e 's/\&/\&amp;/g' \
    -e 's/</\&lt;/g' \
    -e 's/>/\&gt;/g'
}

xml_home=$(printf '%s' "$HOME" | xml_escape)
xml_identity=$(printf '%s' "$identity" | xml_escape)
xml_logs=$(printf '%s' "$logs" | xml_escape)
xml_target=$(printf '%s' "$target" | xml_escape)

cat > "$tmp_plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/ssh</string>
    <string>-N</string><string>-T</string>
    <string>-o</string><string>BatchMode=yes</string>
    <string>-o</string><string>ExitOnForwardFailure=yes</string>
    <string>-o</string><string>ServerAliveInterval=15</string>
    <string>-o</string><string>ServerAliveCountMax=3</string>
    <string>-o</string><string>IdentitiesOnly=yes</string>
    <string>-o</string><string>StrictHostKeyChecking=yes</string>
    <string>-i</string><string>$xml_identity</string>
    <string>-R</string><string>127.0.0.1:14319:127.0.0.1:$local_port</string>
    <string>$xml_target</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>HOME</key><string>$xml_home</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$xml_logs/tunnel.out.log</string>
  <key>StandardErrorPath</key><string>$xml_logs/tunnel.err.log</string>
</dict>
</plist>
PLIST
chmod 0600 "$tmp_plist"
/usr/bin/plutil -lint "$tmp_plist"
mv "$tmp_plist" "$plist"
chmod 0600 "$plist"

launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "Installed and loaded the loopback-only Muse SSH tunnel LaunchAgent."
