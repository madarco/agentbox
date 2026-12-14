#!/usr/bin/env bash
# Build the `vz` Ubuntu base disk WITHOUT Apple's Virtualization framework, for CI.
#
# The local bake (packages/sandbox-vz/src/prepare.ts) boots Ubuntu's arm64 cloud image in a VZ
# builder VM and runs install-box.sh over SSH. GitHub's runners cannot run VZ guests and have no
# KVM on arm64, so this builds the same disk offline: the cloud image is loop-mounted on an arm64
# Linux host (an `ubuntu-24.04-arm` runner, or a privileged arm64 container) and install-box.sh
# runs in a chroot of it, natively, with no emulation and no nested VM. The result boots under VZ
# like a local bake: cloud-init has never run on it, so the first boot of every box is a fresh
# instance, which is what the local bake's `cloud-init clean` produces too.
#
# Usage (as root, on arm64 Linux):
#   build-vz-base.sh <assets-dir> <out.raw> [ubuntu-image]
#
#   <assets-dir>   the runtime assets under their /tmp basenames (scripts/ci/vz-base.mjs stage)
#   <out.raw>      the sparse raw disk to write
#   [ubuntu-image] a local noble arm64 cloud image (qcow2 or raw); default: download Ubuntu's
#                  current one and check it against SHA256SUMS
#
# Needs: qemu-utils, util-linux (losetup, sfdisk), e2fsprogs, curl. Prints the Ubuntu image's
# sha256 to <out.raw>.ubuntu-sha256.
set -euo pipefail

ASSETS=${1:?assets dir}
OUT=${2:?output raw disk}
IMAGE=${3:-}
DISK_GB=${VZ_BASE_DISK_GB:-32}
UBUNTU_URL=${VZ_UBUNTU_URL:-https://cloud-images.ubuntu.com/noble/current/}
UBUNTU_FILE=noble-server-cloudimg-arm64.img

step() { printf '\n>>> BEGIN %s\n' "$1"; }
done_() { printf '<<< END %s\n' "$1"; }

[ "$(id -u)" -eq 0 ] || { echo "build-vz-base.sh: must run as root" >&2; exit 64; }
[ "$(uname -m)" = aarch64 ] || { echo "build-vz-base.sh: needs an arm64 host (got $(uname -m)): the chroot runs arm64 binaries natively" >&2; exit 65; }
[ -f "$ASSETS/agentbox-install.sh" ] || { echo "build-vz-base.sh: $ASSETS has no agentbox-install.sh" >&2; exit 66; }

WORK=$(mktemp -d "${TMPDIR:-/tmp}/vz-base.XXXXXX")
ROOT="$WORK/root"
LOOPS=()
MOUNTS=()

cleanup() {
  set +e
  for ((i = ${#MOUNTS[@]} - 1; i >= 0; i--)); do umount -l "${MOUNTS[$i]}" 2>/dev/null; done
  for l in "${LOOPS[@]}"; do losetup -d "$l" 2>/dev/null; done
  rm -rf "$WORK"
}
trap cleanup EXIT

mnt() { mount "$@"; MOUNTS+=("${!#}"); }

step "ubuntu image"
if [ -z "$IMAGE" ]; then
  curl -fsSL -o "$WORK/SHA256SUMS" "${UBUNTU_URL}SHA256SUMS"
  WANT=$(awk -v f="$UBUNTU_FILE" '{ n = $2; sub(/^\*/, "", n); if (n == f) print $1 }' "$WORK/SHA256SUMS")
  [ -n "$WANT" ] || { echo "SHA256SUMS lists no $UBUNTU_FILE" >&2; exit 67; }
  curl -fsSL -o "$WORK/$UBUNTU_FILE" "${UBUNTU_URL}${UBUNTU_FILE}"
  GOT=$(sha256sum "$WORK/$UBUNTU_FILE" | cut -d' ' -f1)
  [ "$GOT" = "$WANT" ] || { echo "$UBUNTU_FILE: sha256 $GOT, want $WANT" >&2; exit 68; }
  IMAGE="$WORK/$UBUNTU_FILE"
fi
IMAGE_SHA=$(sha256sum "$IMAGE" | cut -d' ' -f1)
echo "image $IMAGE sha256 $IMAGE_SHA"
rm -f "$OUT"
qemu-img convert -p -O raw "$IMAGE" "$OUT"
done_ "ubuntu image"

step "grow the disk to ${DISK_GB} GB"
# The local bake's builder grows the root to its 32 GB disk on first boot (cloud-init growpart).
# Same here, so install-box.sh has room and the base has the same layout; each box's own first
# boot grows it again to the box's disk size.
truncate -s "${DISK_GB}G" "$OUT"
sfdisk --relocate gpt-bak-std "$OUT"
# The root filesystem is the partition the cloud image lays out last (number 1 on noble arm64).
echo ', +' | sfdisk --no-reread --no-tell-kernel -N 1 "$OUT"
sfdisk -d "$OUT"
done_ "grow the disk to ${DISK_GB} GB"

# Loop devices by offset, not `losetup -P`: a container has no udev to create partition nodes.
declare -A PART_DEV=()
part_loop() {
  local n=$1 start size dev
  read -r start size < <(sfdisk -d "$OUT" | awk -v p="$OUT$n" '$1 == p { s = $0; sub(/.*start= */, "", s); sub(/,.*/, "", s); z = $0; sub(/.*size= */, "", z); sub(/,.*/, "", z); print s, z }')
  [ -n "${start:-}" ] || return 1
  dev=$(losetup --find --show --offset $((start * 512)) --sizelimit $((size * 512)) "$OUT")
  LOOPS+=("$dev")
  PART_DEV[$n]=$dev
}

step "mount the image"
for n in $(sfdisk -d "$OUT" | awk -v p="$OUT" 'index($1, p) == 1 { sub(p, "", $1); print $1 }'); do
  part_loop "$n"
done
ROOT_DEV=${PART_DEV[1]}
e2fsck -fy "$ROOT_DEV" || [ $? -le 1 ]
resize2fs "$ROOT_DEV"
mkdir -p "$ROOT"
mnt "$ROOT_DEV" "$ROOT"
# /boot, then /boot/efi, by the labels the image's fstab names, so package triggers that touch
# them (initramfs, grub) write to the right filesystems.
for want in BOOT:/boot UEFI:/boot/efi; do
  for n in "${!PART_DEV[@]}"; do
    [ "$n" = 1 ] && continue
    if [ "$(blkid -o value -s LABEL "${PART_DEV[$n]}" || true)" = "${want%%:*}" ]; then
      mkdir -p "$ROOT${want#*:}"
      mnt "${PART_DEV[$n]}" "$ROOT${want#*:}"
    fi
  done
done
mnt --bind /dev "$ROOT/dev"
mnt -t devpts devpts "$ROOT/dev/pts"
mnt -t proc proc "$ROOT/proc"
mnt -t sysfs sysfs "$ROOT/sys"
mnt -t tmpfs tmpfs "$ROOT/run"
findmnt -R "$ROOT"
done_ "mount the image"

step "chroot setup"
# The image's resolv.conf points at systemd-resolved, which does not run in a chroot.
RESOLV_LINK=$(readlink "$ROOT/etc/resolv.conf" || true)
rm -f "$ROOT/etc/resolv.conf"
cp -L /etc/resolv.conf "$ROOT/etc/resolv.conf"
# No service starts in the chroot (docker.io's postinst would try).
printf '#!/bin/sh\nexit 101\n' > "$ROOT/usr/sbin/policy-rc.d"
chmod 0755 "$ROOT/usr/sbin/policy-rc.d"
# Two calls in install-box.sh assume a booted guest: `cloud-init status --wait` (it waits forever
# when cloud-init never started) and `sysctl -p` (it would set the build host's kernel). Shims
# first on PATH, removed below; the sysctl drop-in itself is written and applies on every boot.
SHIMS=/agentbox-ci-shims
mkdir -p "$ROOT$SHIMS"
printf '#!/bin/sh\necho "ci-shim: cloud-init $*: skipped (chroot build)"\nexit 0\n' > "$ROOT$SHIMS/cloud-init"
printf '#!/bin/sh\necho "ci-shim: sysctl $*: skipped (chroot build)"\nexit 0\n' > "$ROOT$SHIMS/sysctl"
chmod 0755 "$ROOT$SHIMS/cloud-init" "$ROOT$SHIMS/sysctl"
for f in "$ASSETS"/*; do install -m "$(stat -c %a "$f")" "$f" "$ROOT/tmp/$(basename "$f")"; done
ls -l "$ROOT/tmp"
done_ "chroot setup"

step "install-box.sh (chroot)"
set +e
chroot "$ROOT" /usr/bin/env -i \
  PATH="$SHIMS:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  HOME=/root TERM=dumb LANG=C.UTF-8 DEBIAN_FRONTEND=noninteractive \
  bash -c 'mkdir -p /var/log/agentbox && set -o pipefail && bash -x /tmp/agentbox-install.sh 2>&1 | tee /var/log/agentbox/install.log'
RC=$?
set -e
if [ "$RC" -ne 0 ]; then
  echo "install-box.sh failed in the chroot (exit $RC)" >&2
  exit "$RC"
fi
done_ "install-box.sh (chroot)"

step "generalise"
rm -rf "$ROOT$SHIMS" "$ROOT/usr/sbin/policy-rc.d"
rm -f "$ROOT/etc/resolv.conf"
if [ -n "$RESOLV_LINK" ]; then ln -s "$RESOLV_LINK" "$ROOT/etc/resolv.conf"; fi
# What the local bake's generalise step leaves: no cloud-init state, an uninitialized machine id
# (systemd's first-boot marker), no netplan of its own, no host keys, empty logs and /tmp.
# Not `cloud-init clean --machine-id`: in a chroot it sees no systemd and deletes the file, and a
# guest with no /etc/machine-id at all never finishes its first boot.
chroot "$ROOT" /usr/bin/cloud-init clean --logs
printf 'uninitialized\n' > "$ROOT/etc/machine-id"
rm -f "$ROOT/etc/netplan/50-cloud-init.yaml" "$ROOT"/etc/ssh/ssh_host_*
rm -rf "$ROOT/var/lib/cloud/instances" "$ROOT/var/lib/cloud/instance"
rm -rf "$ROOT"/tmp/* "$ROOT"/var/tmp/* "$ROOT/root/.npm" "$ROOT/root/.cache"
find "$ROOT/var/log" -type f \( -name '*.gz' -o -name '*.[0-9]' \) -delete
done_ "generalise"

step "trim and unmount"
# Discards punch holes in the image file, so it stays sparse for packing.
for ((i = ${#MOUNTS[@]} - 1; i >= 0; i--)); do
  case "${MOUNTS[$i]}" in
    "$ROOT"/dev* | "$ROOT"/proc | "$ROOT"/sys | "$ROOT"/run) umount "${MOUNTS[$i]}" ;;
  esac
done
fstrim -v "$ROOT/boot/efi" 2>/dev/null || true
fstrim -v "$ROOT/boot" 2>/dev/null || true
fstrim -v "$ROOT"
mountpoint -q "$ROOT/boot/efi" && umount "$ROOT/boot/efi"
mountpoint -q "$ROOT/boot" && umount "$ROOT/boot"
umount "$ROOT"
MOUNTS=()
e2fsck -fn "$ROOT_DEV"
for l in "${LOOPS[@]}"; do losetup -d "$l"; done
LOOPS=()
done_ "trim and unmount"

echo "$IMAGE_SHA" > "$OUT.ubuntu-sha256"
echo "built $OUT ($(du -h "$OUT" | cut -f1) allocated of $(du -h --apparent-size "$OUT" | cut -f1))"
