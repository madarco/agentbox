#!/usr/bin/env bash
# AgentBox base installer for Omarchy (Arch Linux ARM) vz boxes.
#
# The Arch twin of packages/sandbox-hetzner/scripts/install-box.sh: run once as root in the
# installed Omarchy guest during `agentbox prepare --provider vz-omarchy`, after which the disk
# is generalised and becomes the base every box clones. It gives the box what install-box.sh
# gives Ubuntu (the vscode user with passwordless sudo, sshd hardening, Node, docker for
# agentbox-dockerd-start, agentbox-ctl and its runtime assets, the chromium resolver) plus what
# only Omarchy needs: wayvnc behind noVNC with its ufw rule, the per-box seed unit, a keyed DHCP
# identity for NetworkManager, and no idle lock on a screen nobody types a password into.
#
# Omarchy already ships git, tmux, docker, Node, python and a full desktop; the few extras come
# from the Omarchy ARM mirror. Steps print `>>> BEGIN` / `<<< END` like install-box.sh.
#
# Inputs in /tmp (the shared runtime assets, plus the Omarchy ones):
#   agentbox-ctl agentbox-vnc-start (wayvnc) agentbox-dockerd-start agentbox-portless-trust
#   agentbox-checkpoint-cleanup agentbox-open agentbox-chromium-resolver agentbox-gh-shim
#   agentbox-git-shim agentbox-tool-shim agentbox-custom-CLAUDE.md agentbox-managed-settings.json
#   agentbox-codex-hooks.json agentbox-setup-skill.md agentbox-identity-skill.md agentbox-seed
#   agentbox-clipboard-bridge

set -euo pipefail

step() { printf '\n>>> BEGIN %s\n' "$1"; }
done_() { printf '<<< END %s\n' "$1"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "install-box-arch.sh: must run as root (got uid $(id -u))" >&2
  exit 64
fi
if ! command -v pacman >/dev/null 2>&1; then
  echo "install-box-arch.sh: not an Arch system (no pacman)" >&2
  exit 65
fi

BOX_USER=vscode
BOX_HOME=/home/$BOX_USER

step "extra packages (pacman)"
# Only leaf tools Omarchy lacks. No -u: the base keeps the pinned ISO's packages.
for attempt in 1 2 3; do
  if pacman -Sy --needed --noconfirm \
      npm git-lfs lsof python-pip fuse-overlayfs wayvnc spice-vdagent xclip; then
    break
  fi
  if [ "$attempt" -eq 3 ]; then
    echo "install-box-arch.sh: pacman could not install the extra packages" >&2
    exit 66
  fi
  sleep $((attempt * 10))
done
done_ "extra packages (pacman)"

step "noVNC + websockify"
# Arch Linux ARM packages neither: websockify comes from PyPI into its own venv (Arch's python
# is externally managed), noVNC from its pinned release.
NOVNC_VERSION=1.6.0
WEBSOCKIFY_VERSION=0.12.0
install -d -m 0755 /opt/agentbox
python -m venv /opt/agentbox/websockify
/opt/agentbox/websockify/bin/pip install --disable-pip-version-check --no-cache-dir \
  "websockify==$WEBSOCKIFY_VERSION"
ln -sf /opt/agentbox/websockify/bin/websockify /usr/local/bin/websockify
rm -rf "/opt/agentbox/noVNC-$NOVNC_VERSION" /usr/local/share/novnc
curl -fsSL --retry 3 "https://github.com/novnc/noVNC/archive/refs/tags/v$NOVNC_VERSION.tar.gz" \
  | tar -xz -C /opt/agentbox
ln -sfn "/opt/agentbox/noVNC-$NOVNC_VERSION" /usr/local/share/novnc
test -f /usr/local/share/novnc/vnc.html
done_ "noVNC + websockify"

step "vscode user + sudoers"
if ! id "$BOX_USER" >/dev/null 2>&1; then
  echo "install-box-arch.sh: the Omarchy install did not create $BOX_USER" >&2
  exit 67
fi
install -d -m 0755 -o "$BOX_USER" -g "$BOX_USER" "$BOX_HOME"
echo "$BOX_USER ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/90-agentbox-vscode
chmod 0440 /etc/sudoers.d/90-agentbox-vscode
visudo -cf /etc/sudoers.d/90-agentbox-vscode >/dev/null
done_ "vscode user + sudoers"

step "agentbox base dirs + /workspace ownership"
mkdir -p /workspace /run/agentbox /var/log/agentbox /var/lib/agentbox /etc/agentbox /etc/claude-code \
         /usr/local/share/agentbox
chmod 755 /workspace
chown "$BOX_USER:$BOX_USER" /workspace /run/agentbox /var/log/agentbox /var/lib/agentbox
done_ "agentbox base dirs + /workspace ownership"

step "node setcap (port <1024 bind without root)"
NODE_BIN="$(readlink -f "$(command -v node)")"
setcap cap_net_bind_service=+ep "$NODE_BIN"
done_ "node setcap (port <1024 bind without root)"

step "corepack (pnpm + yarn shims)"
npm install -g corepack@latest
corepack enable pnpm yarn
sudo -u "$BOX_USER" -H mkdir -p "$BOX_HOME/.cache/node/corepack"
done_ "corepack (pnpm + yarn shims)"

step "git system config (safe.directory, lfs)"
git config --system --add safe.directory '*'
git lfs install --system --skip-repo
done_ "git system config (safe.directory, lfs)"

step "docker for agentbox-dockerd-start"
mkdir -p /etc/docker
printf '%s\n' '{ "iptables": true }' > /etc/docker/daemon.json
usermod -aG docker "$BOX_USER"
# The box's dockerd is started by agentbox-dockerd-start (storage-driver probe + flags), not
# by systemd, as on every other provider.
systemctl disable --now docker.service 2>/dev/null || true
systemctl disable --now docker.socket 2>/dev/null || true
done_ "docker for agentbox-dockerd-start"

step "agentbox-ctl + helper scripts"
install -m 0755 /tmp/agentbox-ctl                 /usr/local/bin/agentbox-ctl
install -m 0755 /tmp/agentbox-vnc-start           /usr/local/bin/agentbox-vnc-start
install -m 0755 /tmp/agentbox-dockerd-start       /usr/local/bin/agentbox-dockerd-start
install -m 0755 /tmp/agentbox-portless-trust      /usr/local/bin/agentbox-portless-trust
install -m 0755 /tmp/agentbox-checkpoint-cleanup  /usr/local/bin/agentbox-checkpoint-cleanup
install -m 0755 /tmp/agentbox-open                /usr/local/bin/agentbox-open
ln -sf /usr/local/bin/agentbox-open /usr/local/bin/xdg-open
install -m 0755 /tmp/agentbox-gh-shim             /usr/local/bin/gh
install -m 0755 /tmp/agentbox-git-shim            /usr/local/bin/git
install -m 0755 /tmp/agentbox-tool-shim           /usr/local/bin/agentbox-tool-shim
install -m 0755 /tmp/agentbox-chromium-resolver   /usr/local/bin/chromium
done_ "agentbox-ctl + helper scripts"

step "system CA store shim for agentbox-portless-trust"
# agentbox-portless-trust stages a CA in Debian's /usr/local/share/ca-certificates and runs
# update-ca-certificates; Arch's store is p11-kit's. This shim bridges the two.
install -d -m 0755 /usr/local/share/ca-certificates
cat > /usr/local/sbin/update-ca-certificates <<'SHIM'
#!/bin/sh
# AgentBox: Debian's update-ca-certificates on Arch (p11-kit trust anchors).
set -e
for crt in /usr/local/share/ca-certificates/*.crt; do
  [ -e "$crt" ] || continue
  install -m 0644 "$crt" "/etc/ca-certificates/trust-source/anchors/$(basename "$crt")"
done
exec update-ca-trust extract
SHIM
chmod 0755 /usr/local/sbin/update-ca-certificates
done_ "system CA store shim for agentbox-portless-trust"

step "baked config files (claude / codex / setup guide / tmux.conf)"
install -m 0644 /tmp/agentbox-custom-CLAUDE.md      /etc/claude-code/CLAUDE.md
install -m 0644 /tmp/agentbox-managed-settings.json /etc/claude-code/managed-settings.json
install -m 0644 /tmp/agentbox-codex-hooks.json      /usr/local/share/agentbox/codex-hooks.json
install -m 0644 /tmp/agentbox-setup-skill.md        /usr/local/share/agentbox/setup-guide.md
install -m 0644 /tmp/agentbox-identity-skill.md     /usr/local/share/agentbox/identity-skill.md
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
done_ "baked config files (claude / codex / setup guide / tmux.conf)"

step "login-shell shim (/etc/profile.d/agentbox.sh)"
cat > /etc/profile.d/agentbox.sh <<'PROFILE'
# Auto-loaded by login shells; box.env is written by agentbox-seed at first boot.
if [ -r /etc/agentbox/box.env ]; then
  set -a
  . /etc/agentbox/box.env
  set +a
fi
case ":$PATH:" in
  *:/home/vscode/.local/bin:*) : ;;
  *) PATH=/home/vscode/.local/bin:$PATH ;;
esac
export PATH
export COLORTERM=${COLORTERM:-truecolor}
export DISABLE_AUTOUPDATER=${DISABLE_AUTOUPDATER:-1}
export LANG=${LANG:-en_US.UTF-8}
export LC_ALL=${LC_ALL:-en_US.UTF-8}
# GUI apps an agent starts land on the Hyprland desktop the screen shows.
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
if [ -z "${WAYLAND_DISPLAY:-}" ] && [ -S "$XDG_RUNTIME_DIR/wayland-1" ]; then
  export WAYLAND_DISPLAY=wayland-1
fi
export DISPLAY=${DISPLAY:-:0}
export AGENT_BROWSER_EXECUTABLE_PATH=${AGENT_BROWSER_EXECUTABLE_PATH:-/usr/local/bin/chromium}
export BROWSER=${BROWSER:-/usr/local/bin/agentbox-open}
case $- in
  *i*)
    if [ "$PWD" = "$HOME" ] && [ -d /workspace ]; then
      cd /workspace
    fi
    ;;
esac
PROFILE
chmod 0644 /etc/profile.d/agentbox.sh
# Omarchy's terminals run non-login shells, which read /etc/bash.bashrc instead, and open in
# $HOME; the project is where claude is already trusted.
if ! grep -q 'agentbox: start in /workspace' /etc/bash.bashrc; then
  cat >> /etc/bash.bashrc <<'BASHRC'
# agentbox: start in /workspace, the box's project, when a terminal opens in $HOME.
if [[ $- == *i* && $PWD == "$HOME" && -d /workspace ]]; then cd /workspace; fi
BASHRC
fi
# Omarchy's agent launcher (omarchy-agent) starts in ~/Work; the link sends it to the project.
rm -rf "$BOX_HOME/Work"
ln -s /workspace "$BOX_HOME/Work"
chown -h "$BOX_USER:$BOX_USER" "$BOX_HOME/Work"
done_ "login-shell shim (/etc/profile.d/agentbox.sh)"

step "sshd hardening drop-in"
install -d -m 0755 /etc/ssh/sshd_config.d
if ! grep -qE '^Include /etc/ssh/sshd_config.d/\*\.conf' /etc/ssh/sshd_config; then
  sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
fi
cat > /etc/ssh/sshd_config.d/agentbox.conf <<'SSHD'
# Written by AgentBox install-box-arch.sh.
PasswordAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
AllowUsers vscode
AllowTcpForwarding yes
GatewayPorts no
PermitTunnel no
X11Forwarding no
ChallengeResponseAuthentication no
KbdInteractiveAuthentication no
SSHD
sshd -t
systemctl enable sshd.service
done_ "sshd hardening drop-in"

step "agent-browser + playwright + portless (global npm)"
npm install -g --allow-scripts=agent-browser agent-browser playwright portless
done_ "agent-browser + playwright + portless (global npm)"

step "wayvnc firewall rule"
# ufw runs default-deny incoming. The Omarchy install opened 22; 5900 opens only to the Mac,
# the NAT gateway, so no other VM on the shared VZ subnet reaches the unauthenticated RFB port.
ufw allow from 192.168.64.1 to any port 5900 proto tcp comment 'agentbox wayvnc'
done_ "wayvnc firewall rule"

step "clipboard sharing with the Mac"
# The helper plugs a SPICE agent port in while the box's window is focused. spice-vdagentd
# starts from its udev rule and the session agent from graphical-session.target (both shipped
# by the package); the agent speaks X11 only, so a user unit bridges the Xwayland clipboard and
# the Wayland one (Hyprland copies between them only while an X11 window has focus).
install -m 0755 /tmp/agentbox-clipboard-bridge /usr/local/bin/agentbox-clipboard-bridge
rm -f /tmp/agentbox-clipboard-bridge
cat > /usr/lib/systemd/user/agentbox-clipboard-bridge.service <<'UNIT'
[Unit]
Description=AgentBox: X11 <-> Wayland clipboard for spice-vdagent
PartOf=graphical-session.target
After=graphical-session.target

[Service]
ExecStart=/usr/local/bin/agentbox-clipboard-bridge
Restart=on-failure
RestartSec=2

[Install]
WantedBy=graphical-session.target
UNIT
systemctl --global enable agentbox-clipboard-bridge.service
done_ "clipboard sharing with the Mac"

step "per-box seed unit"
install -m 0755 /tmp/agentbox-seed /usr/local/sbin/agentbox-seed
cat > /etc/systemd/system/agentbox-seed.service <<'UNIT'
[Unit]
Description=AgentBox per-box identity from the seed disk
DefaultDependencies=no
After=local-fs.target systemd-udev-trigger.service
Before=NetworkManager.service systemd-networkd.service network-pre.target sshd.service sshdgenkeys.service systemd-hostnamed.service
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/agentbox-seed

[Install]
WantedBy=sysinit.target
UNIT
systemctl enable agentbox-seed.service
# Omarchy's network is NetworkManager. DHCP keyed on the MAC as well as the host name, so
# either lease lookup finds the box.
install -d -m 0755 /etc/NetworkManager/conf.d
printf '[connection]\nipv4.dhcp-client-id=mac\n' > /etc/NetworkManager/conf.d/90-agentbox.conf
done_ "per-box seed unit"

step "no idle lock or screensaver"
# The screen is a VM window and a VNC page; the host is the boundary, and the box user's
# password is random and kept nowhere, so a lock screen could never be unlocked.
idle="$BOX_HOME/.config/hypr/hypridle.conf"
install -d -m 0755 -o "$BOX_USER" -g "$BOX_USER" "$BOX_HOME/.config" "$BOX_HOME/.config/hypr"
cat > "$idle" <<'IDLE'
# AgentBox: no idle actions in a vz box (no lock, no screensaver, no display power-off).
general {
    lock_cmd = true
}
IDLE
chown "$BOX_USER:$BOX_USER" "$idle"
done_ "no idle lock or screensaver"

step "pacman cache cleanup"
yes | pacman -Scc >/dev/null 2>&1 || true
done_ "pacman cache cleanup"

step "trim /tmp/agentbox-*"
rm -f /tmp/agentbox-ctl /tmp/agentbox-vnc-start /tmp/agentbox-dockerd-start \
      /tmp/agentbox-checkpoint-cleanup /tmp/agentbox-open /tmp/agentbox-chromium-resolver \
      /tmp/agentbox-gh-shim /tmp/agentbox-git-shim /tmp/agentbox-tool-shim \
      /tmp/agentbox-custom-CLAUDE.md /tmp/agentbox-managed-settings.json \
      /tmp/agentbox-codex-hooks.json /tmp/agentbox-setup-skill.md /tmp/agentbox-identity-skill.md \
      /tmp/agentbox-seed /tmp/agentbox-portless-trust
mv /tmp/agentbox-install.sh /var/log/agentbox/install-box-arch.sh 2>/dev/null || true
done_ "trim /tmp/agentbox-*"

printf '\n*** install-box-arch.sh: complete.\n'
