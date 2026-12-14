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
#   git-shim, gh-shim, agentbox-tool-shim
#                             the box->host shims every Linux base bakes (packages/sandbox-docker/scripts)
#   custom-system-CLAUDE.md, claude-managed-settings.json, agentbox-codex-hooks.json,
#   agentbox-setup-skill.md, agentbox-identity-skill.md
#                             the agent config files every Linux base bakes
#   password                  the box user's password (0600), only for `sysadminctl`; removed here
#
# Env: AGENTBOX_BOX_USER (default vscode), AGENTBOX_TZ (an IANA zone, e.g. Europe/Rome).
#
# Like the Linux bases this one is agentless: an agent's install recipe runs in the box at create.
# Exit 72: the Command Line Tools could not be installed.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
BOX_USER="${AGENTBOX_BOX_USER:-vscode}"
NODE_MAJOR=24
NOVNC_TAG=v1.6.0
# tmux is built from source: macOS ships none and the base has no package manager. Pinned with
# the sha256 of each release tarball, checked before it is built.
LIBEVENT_VERSION=2.1.12-stable
LIBEVENT_SHA256=92e6de1be9ec176428fd2367677e61ceffc2ee1cb119035037a27d346b0403bb
UTF8PROC_VERSION=2.10.0
UTF8PROC_SHA256=6f4f1b639daa6dca9f80bc5db1233e9cbaa31a67790887106160b33ef743f136
TMUX_VERSION=3.5a
TMUX_SHA256=16216bd0877170dfcc64157085ba9013610b12b082548c7c9542cc0103198951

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

step "box user group"
# Agent install recipes and credential steps are shared with the Linux bases and say
# `chown vscode:vscode` / `install -g vscode`; on macOS the user's primary group is `staff` and no
# group of its name exists. A group of that name (the user a member) makes them work unchanged.
if ! dscl . -read "/Groups/$BOX_USER" >/dev/null 2>&1; then
  dseditgroup -o create -r "$BOX_USER" "$BOX_USER"
fi
dseditgroup -o edit -a "$BOX_USER" -t user "$BOX_USER"
id "$BOX_USER"
done_ "box user group"

step "tmux $TMUX_VERSION (from source)"
build="$(mktemp -d /tmp/agentbox-tmux.XXXXXX)"
prefix="$build/prefix"
fetch() { # <file> <url> <sha256>
  curl -fsSL --retry 3 -o "$build/$1" "$2"
  echo "$1: $(shasum -a 256 "$build/$1" | cut -d' ' -f1)"
  echo "$3  $build/$1" | shasum -a 256 -c -
}
fetch libevent.tar.gz \
  "https://github.com/libevent/libevent/releases/download/release-$LIBEVENT_VERSION/libevent-$LIBEVENT_VERSION.tar.gz" \
  "$LIBEVENT_SHA256"
fetch utf8proc.tar.gz \
  "https://github.com/JuliaStrings/utf8proc/archive/refs/tags/v$UTF8PROC_VERSION.tar.gz" \
  "$UTF8PROC_SHA256"
fetch tmux.tar.gz \
  "https://github.com/tmux/tmux/releases/download/$TMUX_VERSION/tmux-$TMUX_VERSION.tar.gz" \
  "$TMUX_SHA256"
jobs="$(sysctl -n hw.ncpu)"
mkdir -p "$prefix/include" "$prefix/lib"
# Both libraries static (libevent without OpenSSL), so tmux is one self-contained binary.
# tmux's configure insists on utf8proc on macOS: the system wcwidth is out of date.
(
  cd "$build" && tar -xzf libevent.tar.gz && cd "libevent-$LIBEVENT_VERSION"
  ./configure --prefix="$prefix" --disable-shared --enable-static --disable-openssl \
    --disable-samples --disable-libevent-regress --disable-debug-mode >/dev/null
  make -j"$jobs" >/dev/null 2>&1
  make install >/dev/null
)
(
  cd "$build" && tar -xzf utf8proc.tar.gz && cd "utf8proc-$UTF8PROC_VERSION"
  make -j"$jobs" libutf8proc.a >/dev/null 2>&1
  install -m 0644 utf8proc.h "$prefix/include/"
  install -m 0644 libutf8proc.a "$prefix/lib/"
)
(
  cd "$build" && tar -xzf tmux.tar.gz && cd "tmux-$TMUX_VERSION"
  CPPFLAGS="-I$prefix/include" CFLAGS="-I$prefix/include" LDFLAGS="-L$prefix/lib" \
    LIBEVENT_CORE_CFLAGS="-I$prefix/include" LIBEVENT_CORE_LIBS="-L$prefix/lib -levent_core" \
    LIBUTF8PROC_CFLAGS="-I$prefix/include" LIBUTF8PROC_LIBS="-L$prefix/lib -lutf8proc" \
    ./configure --prefix=/usr/local --enable-utf8proc >/dev/null
  make -j"$jobs" >/dev/null 2>&1
  make install >/dev/null
)
rm -rf "$build"
/usr/local/bin/tmux -V
# Same settings as the Linux bases (install-box.sh); macOS ships the tmux-256color terminfo.
cat > /etc/tmux.conf <<'TMUX'
set -g default-terminal "tmux-256color"
set -as terminal-overrides ",*:Tc"
set -as terminal-overrides ",*:RGB"
set -as terminal-features ",*:hyperlinks"
set -as terminal-features ",*:RGB"
set -g allow-passthrough on
set -g set-clipboard on
set -g extended-keys on
set -as terminal-features ",*:extkeys"
set -g mouse on
bind -T copy-mode    WheelUpPane   send -N2 -X scroll-up
bind -T copy-mode    WheelDownPane send -N2 -X scroll-down
bind -T copy-mode-vi WheelUpPane   send -N2 -X scroll-up
bind -T copy-mode-vi WheelDownPane send -N2 -X scroll-down
set -g history-limit 50000
set -g escape-time 0
TMUX
done_ "tmux $TMUX_VERSION (from source)"

step "corepack (pnpm + yarn shims)"
# corepack is `#!/usr/bin/env node`; the bake runs this script with the non-login PATH (no
# /usr/local/bin), so put node on it.
PATH="/usr/local/bin:$PATH" /usr/local/bin/corepack enable --install-directory /usr/local/bin pnpm yarn
done_ "corepack (pnpm + yarn shims)"

step "git system config"
git config --system --add safe.directory '*'
done_ "git system config"

step "shims (git, gh, host tools)"
# /usr/local/bin precedes /usr/bin on every PATH the box sets up (below), so `git push|pull|
# fetch|clone` and `gh` go through the host relay as on the Linux bases; everything else execs
# /usr/bin/git (the Command Line Tools' git).
install -m 0755 "$SRC/git-shim" /usr/local/bin/git
install -m 0755 "$SRC/gh-shim" /usr/local/bin/gh
install -m 0755 "$SRC/agentbox-tool-shim" /usr/local/bin/agentbox-tool-shim
done_ "shims (git, gh, host tools)"

step "agent config files"
mkdir -p /etc/agentbox /etc/claude-code /usr/local/share/agentbox
install -m 0644 "$SRC/custom-system-CLAUDE.md" /etc/claude-code/CLAUDE.md
install -m 0644 "$SRC/claude-managed-settings.json" /etc/claude-code/managed-settings.json
install -m 0644 "$SRC/agentbox-codex-hooks.json" /usr/local/share/agentbox/codex-hooks.json
install -m 0644 "$SRC/agentbox-setup-skill.md" /usr/local/share/agentbox/setup-guide.md
install -m 0644 "$SRC/agentbox-identity-skill.md" /usr/local/share/agentbox/identity-skill.md
# Claude Code on macOS reads its managed settings, managed CLAUDE.md and managed skills from
# /Library/Application Support/ClaudeCode, not /etc/claude-code. Everything AgentBox writes
# there at create (box facts, box instructions, the hub's skills) targets /etc/claude-code, so
# the macOS path points at it.
rm -rf "/Library/Application Support/ClaudeCode"
ln -s /etc/claude-code "/Library/Application Support/ClaudeCode"
done_ "agent config files"

step "login environment (profile, PATH, sshd)"
# The Linux bases put this in /etc/profile.d/agentbox.sh; macOS's /etc/profile and /etc/zprofile
# do not read profile.d, so both source it explicitly. box.env is written at create.
mkdir -p /etc/profile.d
cat > /etc/profile.d/agentbox.sh <<PROFILE
# Auto-loaded by login shells (bash -l, zsh -l); box.env is written at create time.
if [ -r /etc/agentbox/box.env ]; then
  set -a
  . /etc/agentbox/box.env
  set +a
fi
case ":\$PATH:" in
  :/home/$BOX_USER/.local/bin:*) : ;;
  *) PATH=/home/$BOX_USER/.local/bin:\$PATH ;;
esac
export PATH
export COLORTERM=\${COLORTERM:-truecolor}
export DISABLE_AUTOUPDATER=\${DISABLE_AUTOUPDATER:-1}
export LANG=\${LANG:-en_US.UTF-8}
export LC_ALL=\${LC_ALL:-en_US.UTF-8}
# Interactive login shells land in the workspace (as on the Linux bases), only when still at \$HOME.
case \$- in
  *i*)
    if [ "\$PWD" = "\$HOME" ] && [ -d /workspace ]; then
      cd /workspace
    fi
    ;;
esac
PROFILE
chmod 0644 /etc/profile.d/agentbox.sh
for rc in /etc/profile /etc/zprofile; do
  touch "$rc"
  if ! grep -q '/etc/profile.d/agentbox.sh' "$rc"; then
    printf '\n# AgentBox\n[ -r /etc/profile.d/agentbox.sh ] && . /etc/profile.d/agentbox.sh\n' >> "$rc"
  fi
done
# A command over SSH (`ssh box tmux ...`, the attach) runs in a non-login shell, where sshd's
# default PATH has no /usr/local/bin: no tmux, no shims, no agentbox-ctl. sshd sets this one.
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/100-agentbox.conf <<SSHD
# Written by AgentBox install-macos.sh.
SetEnv PATH=/home/$BOX_USER/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
SSHD
chmod 0644 /etc/ssh/sshd_config.d/100-agentbox.conf
grep -qE '^Include /etc/ssh/sshd_config.d/' /etc/ssh/sshd_config || echo "warning: sshd_config does not include sshd_config.d"
done_ "login environment (profile, PATH, sshd)"

step "Screen Sharing"
# kickstart turns on Remote Management headlessly; the legacy VNC password is what noVNC
# speaks (classic VNC auth). The bake sets a throwaway one; each box sets its own through
# agentbox-vnc-start.
KS=/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart
"$KS" -configure -allowAccessFor -specifiedUsers >/dev/null
"$KS" -configure -access -on -users "$BOX_USER" -privs -all >/dev/null
"$KS" -configure -clientopts -setvnclegacy -vnclegacy yes -setvncpw -vncpw "$(openssl rand -hex 4)" >/dev/null
# A legacy VNC viewer (noVNC) authenticates as no user, so with vscode logged in screensharingd
# would open a separate login-window session for it (the viewer sees a lock screen); this shows
# it the console instead. The agent's Screen Recording and input grant is written by the host
# into the stopped disk after this script (macos-tcc.ts): SIP keeps TCC.db read-only in here.
defaults write /Library/Preferences/com.apple.RemoteManagement VNCAlwaysStartOnConsole -bool true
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
# The CLT git, not the shim above (which hands a clone to the host relay).
/usr/bin/git clone --quiet --depth 1 --branch "$NOVNC_TAG" https://github.com/novnc/noVNC /usr/local/share/novnc \
  || /usr/bin/git clone --quiet --depth 1 https://github.com/novnc/noVNC /usr/local/share/novnc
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
