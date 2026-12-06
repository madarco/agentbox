#!/bin/bash
# The vz-macos bake: turns a freshly provisioned macOS guest into the base every macOS box
# clones. Runs as root in the builder VM (`sudo bash -x install-macos.sh`), after the host has
# installed its builder key and passwordless sudo for the box user over the provisioning
# password. Inputs sit next to this script in /tmp/agentbox-macos/:
#
#   agentbox-ctl              the @agentbox/ctl bundle (cjs, `#!/usr/bin/env node`)
#   agentbox-vnc-start        Screen Sharing + websockify, which `agentbox-ctl bootstrap` runs
#   agentbox-seed             the first-boot identity script (per-box SSH key, host names)
#   sh.agent-box.seed.plist   its LaunchDaemon
#   password                  the box user's password (0600), only for `sysadminctl`; removed here
#
# Env: AGENTBOX_BOX_USER (default vscode), AGENTBOX_TZ (an IANA zone, e.g. Europe/Rome).
#
# Agents, tmux and the git shims are not baked here (Phase 6). Exit 72: the Command Line Tools
# could not be installed.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
BOX_USER="${AGENTBOX_BOX_USER:-vscode}"
NODE_MAJOR=24
NOVNC_TAG=v1.6.0

step() { echo "==> $*"; }
done_() { echo "<== $*"; }

if [[ "$(id -u)" != 0 ]]; then
  echo "install-macos.sh: run as root" >&2
  exit 64
fi
if ! id "$BOX_USER" >/dev/null 2>&1; then
  echo "install-macos.sh: no user $BOX_USER" >&2
  exit 64
fi

mkdir -p /usr/local/bin /usr/local/lib /usr/local/libexec /usr/local/share

step "time zone"
# The guest starts on US/Pacific whatever the host uses.
if [[ -n "${AGENTBOX_TZ:-}" ]]; then
  if [[ -e "/var/db/timezone/zoneinfo/$AGENTBOX_TZ" ]]; then
    ln -sf "/var/db/timezone/zoneinfo/$AGENTBOX_TZ" /etc/localtime
  elif [[ -e "/usr/share/zoneinfo/$AGENTBOX_TZ" ]]; then
    ln -sf "/usr/share/zoneinfo/$AGENTBOX_TZ" /etc/localtime
  else
    echo "unknown time zone $AGENTBOX_TZ; keeping $(readlink /etc/localtime)"
  fi
fi
echo "time zone: $(readlink /etc/localtime) ($(date +%Z))"
done_ "time zone"

step "power, screen lock and updates"
# A box runs unattended: no sleep, no screen saver or lock in front of Screen Sharing, and no
# macOS update downloading itself into a 64 GB disk (a new macOS is a new base).
pmset -a sleep 0 displaysleep 0 disksleep 0 >/dev/null 2>&1 || true
sudo -u "$BOX_USER" defaults -currentHost write com.apple.screensaver idleTime -int 0 || true
if [[ -f "$SRC/password" ]]; then
  sudo -u "$BOX_USER" sysadminctl -screenLock off -password "$(cat "$SRC/password")" >/dev/null 2>&1 || true
fi
rm -f "$SRC/password"
softwareupdate --schedule off >/dev/null 2>&1 || true
for k in AutomaticDownload AutomaticallyInstallMacOSUpdates ConfigDataInstall CriticalUpdateInstall; do
  defaults write /Library/Preferences/com.apple.SoftwareUpdate "$k" -bool false || true
done
defaults write /Library/Preferences/com.apple.commerce AutoUpdate -bool false || true
mdutil -a -i off >/dev/null 2>&1 || true
done_ "power, screen lock and updates"

step "Command Line Tools (headless)"
# A fresh guest has only the git/python3 stubs that pop a GUI installer. The marker file makes
# softwareupdate list the CLT package, which it then installs with nobody at the screen.
if ! xcode-select -p >/dev/null 2>&1 || [[ ! -x "$(xcode-select -p)/usr/bin/git" ]]; then
  marker=/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
  touch "$marker"
  label=""
  for attempt in 1 2 3; do
    label="$(softwareupdate -l 2>&1 | sed -n 's/^ *\* Label: *\(Command Line Tools.*\)$/\1/p' | tail -1)"
    [[ -n "$label" ]] && break
    echo "softwareupdate lists no Command Line Tools yet (attempt $attempt)"
    sleep 10
  done
  if [[ -z "$label" ]]; then
    rm -f "$marker"
    echo "install-macos.sh: softwareupdate offers no Command Line Tools" >&2
    exit 72
  fi
  echo "installing $label"
  if ! softwareupdate -i "$label" --verbose; then
    rm -f "$marker"
    exit 72
  fi
  rm -f "$marker"
fi
xcode-select -p
/usr/bin/git --version
/usr/bin/python3 --version
done_ "Command Line Tools (headless)"

step "Node $NODE_MAJOR"
base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
sums="$(curl -fsSL --retry 3 "$base/SHASUMS256.txt")"
line="$(printf '%s\n' "$sums" | awk '$2 ~ /^node-v[0-9.]+-darwin-arm64\.tar\.gz$/ { print; exit }')"
[[ -n "$line" ]] || { echo "no darwin-arm64 tarball in $base/SHASUMS256.txt" >&2; exit 1; }
sum="${line%% *}"
file="${line##* }"
curl -fsSL --retry 3 -o /tmp/node.tar.gz "$base/$file"
echo "$sum  /tmp/node.tar.gz" | shasum -a 256 -c -
rm -rf /usr/local/lib/nodejs
mkdir -p /usr/local/lib/nodejs
tar -xzf /tmp/node.tar.gz -C /usr/local/lib/nodejs --strip-components 1
rm -f /tmp/node.tar.gz
for b in node npm npx corepack; do
  ln -sf "/usr/local/lib/nodejs/bin/$b" "/usr/local/bin/$b"
done
# Global npm installs land on the default PATH (/usr/local/bin), as on the Linux bases.
mkdir -p /usr/local/lib/nodejs/etc
echo "prefix=/usr/local" > /usr/local/lib/nodejs/etc/npmrc
/usr/local/bin/node --version
done_ "Node $NODE_MAJOR"

step "/workspace, /home and /run (synthetic.conf)"
# Root symlinks so the Linux paths every AgentBox component assumes resolve on macOS:
# /workspace (a dir on the data volume), /home -> /Users, /run -> /private/var/run.
mkdir -p /System/Volumes/Data/workspace
chown "$BOX_USER:staff" /System/Volumes/Data/workspace
if grep -qE '^/home[[:space:]]' /etc/auto_master; then
  sed -i '' -E 's|^(/home[[:space:]])|#\1|' /etc/auto_master
  automount -c >/dev/null 2>&1 || true
  umount /home >/dev/null 2>&1 || true
fi
touch /etc/synthetic.conf
add_synthetic() {
  if ! grep -qE "^$1([[:space:]]|$)" /etc/synthetic.conf; then
    printf '%s\t%s\n' "$1" "$2" >> /etc/synthetic.conf
  fi
}
add_synthetic workspace System/Volumes/Data/workspace
add_synthetic home Users
add_synthetic run private/var/run
chown root:wheel /etc/synthetic.conf
chmod 0644 /etc/synthetic.conf
# Applies the new entries now; a reboot applies them too. Its exit status is not reliable.
/System/Library/Filesystems/apfs.fs/Contents/Resources/apfs.util -t >/dev/null 2>&1 || true
for p in /workspace "/home/$BOX_USER" /run; do
  if [[ -d "$p" ]]; then echo "$p -> $(cd "$p" && pwd -P)"; else echo "$p: not yet (applied at the next boot)"; fi
done
mkdir -p /var/lib/agentbox /var/log/agentbox
chown "$BOX_USER:staff" /var/lib/agentbox /var/log/agentbox
done_ "/workspace, /home and /run (synthetic.conf)"

step "agentbox-ctl"
# `agentbox-ctl bootstrap` creates /run/agentbox and loads its own launchd job from there
# (packages/ctl/src/daemon-launch.ts); the bake only installs the binary.
install -m 0755 "$SRC/agentbox-ctl" /usr/local/bin/agentbox-ctl
sudo -u "$BOX_USER" -H /bin/bash -lc 'agentbox-ctl --version' || true
done_ "agentbox-ctl"

step "Screen Sharing"
# kickstart turns on Remote Management headlessly; the legacy VNC password is what noVNC
# speaks (classic VNC auth). The bake sets a throwaway one; each box sets its own through
# agentbox-vnc-start.
KS=/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart
"$KS" -configure -allowAccessFor -specifiedUsers >/dev/null
"$KS" -configure -access -on -users "$BOX_USER" -privs -all >/dev/null
"$KS" -configure -clientopts -setvnclegacy -vnclegacy yes -setvncpw -vncpw "$(openssl rand -hex 4)" >/dev/null
"$KS" -activate -restart -agent -menu >/dev/null
for i in $(seq 1 30); do
  if nc -z 127.0.0.1 5900 >/dev/null 2>&1; then echo "Screen Sharing listens on 5900"; break; fi
  [[ "$i" == 30 ]] && echo "Screen Sharing is not listening on 5900 yet"
  sleep 1
done
done_ "Screen Sharing"

step "noVNC + websockify"
python3 -m venv /usr/local/lib/agentbox-websockify
/usr/local/lib/agentbox-websockify/bin/pip install --quiet --disable-pip-version-check websockify
ln -sf /usr/local/lib/agentbox-websockify/bin/websockify /usr/local/bin/websockify
rm -rf /usr/local/share/novnc
git clone --quiet --depth 1 --branch "$NOVNC_TAG" https://github.com/novnc/noVNC /usr/local/share/novnc \
  || git clone --quiet --depth 1 https://github.com/novnc/noVNC /usr/local/share/novnc
rm -rf /usr/local/share/novnc/.git
install -m 0755 "$SRC/agentbox-vnc-start" /usr/local/bin/agentbox-vnc-start
/usr/local/bin/websockify --help >/dev/null
done_ "noVNC + websockify"

step "first-boot identity (agentbox-seed)"
install -m 0755 "$SRC/agentbox-seed" /usr/local/libexec/agentbox-seed
install -m 0644 -o root -g wheel "$SRC/sh.agent-box.seed.plist" /Library/LaunchDaemons/sh.agent-box.seed.plist
done_ "first-boot identity (agentbox-seed)"

rm -rf "$SRC"
echo "install-macos.sh: done"
