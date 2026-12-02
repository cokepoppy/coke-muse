#!/bin/sh
set -eu

key=${MUSE_SSH_KEY:-}
admin_target=${MUSE_VPS_ADMIN_TARGET:-ubuntu@119.29.119.26}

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
case "$admin_target" in
  *@*) ;;
  *) echo "MUSE_VPS_ADMIN_TARGET must use user@host form." >&2; exit 2 ;;
esac

public_key=$(/usr/bin/ssh-keygen -y -f "$key" | /usr/bin/awk '{print $1 " " $2}')
if [ -z "$public_key" ]; then
  echo "Could not derive the public key from MUSE_SSH_KEY." >&2
  exit 2
fi
authorized_key="command=\"/usr/bin/false\",restrict,port-forwarding,permitlisten=\"127.0.0.1:14319\",permitopen=\"none.invalid:1\" $public_key coke-muse-tunnel"

/usr/bin/ssh \
  -i "$key" \
  -o BatchMode=yes \
  -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes \
  "$admin_target" \
  "sudo -n env MUSE_AUTHORIZED_KEY='$authorized_key' /bin/bash -s" <<'REMOTE_SCRIPT'
set -eu

name=muse-tunnel
home=/var/lib/muse-tunnel
shell=/usr/sbin/nologin

if [ ! -x "$shell" ]; then
  echo "Required no-login shell is missing: $shell" >&2
  exit 3
fi

if getent passwd "$name" >/dev/null 2>&1; then
  account=$(getent passwd "$name")
  current_home=$(printf '%s\n' "$account" | cut -d: -f6)
  current_shell=$(printf '%s\n' "$account" | cut -d: -f7)
  if [ "$current_home" != "$home" ] || [ "$current_shell" != "$shell" ]; then
    echo "Refusing to alter an existing non-Muse account named $name." >&2
    exit 3
  fi
  if [ "$(stat -c '%U:%G:%a' "$home")" != "root:root:755" ]; then
    echo "Refusing to alter unexpected ownership or mode on $home." >&2
    exit 3
  fi
else
  useradd --system --create-home --home-dir "$home" --shell "$shell" --user-group "$name"
  passwd --lock "$name" >/dev/null
  chown root:root "$home"
  chmod 0755 "$home"
fi

install -d -o "$name" -g "$name" -m 0700 "$home/.ssh"
authorized_keys="$home/.ssh/authorized_keys"
tmpfile=$(mktemp "$home/.ssh/authorized_keys.XXXXXX")
trap 'rm -f "$tmpfile"' EXIT HUP INT TERM
printf '%s\n' "$MUSE_AUTHORIZED_KEY" > "$tmpfile"
chown "$name:$name" "$tmpfile"
chmod 0600 "$tmpfile"

if [ -e "$authorized_keys" ]; then
  if ! cmp -s "$tmpfile" "$authorized_keys"; then
    echo "Refusing to replace a different $authorized_keys file." >&2
    exit 3
  fi
  rm -f "$tmpfile"
  chown "$name:$name" "$authorized_keys"
  chmod 0600 "$authorized_keys"
else
  mv "$tmpfile" "$authorized_keys"
fi
trap - EXIT HUP INT TERM
echo "VPS tunnel account is ready; only the loopback listener 127.0.0.1:14319 is authorized."
REMOTE_SCRIPT

echo "Configured restricted VPS account muse-tunnel on $admin_target."
