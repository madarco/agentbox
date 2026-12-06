/**
 * Full Xcode in a vz-macos box, with no Apple ID in the box (plan §6.3, Phase 6).
 *
 * The Command Line Tools in the base have no `xcodebuild`. Rather than downloading Xcode into
 * every base (it needs an Apple ID, and is 10+ GB per copy), the box mounts the Xcode already on
 * this Mac: `box.vzMacosXcode` names it, the create adds a read-only virtiofs share of it to the
 * VM, and at every boot the guest mounts it at /Applications/Xcode.app and `xcode-select`s it.
 * The licence acceptance is this Mac's own (its `com.apple.dt.Xcode` preference keys are copied,
 * never accepted on the user's behalf), and Xcode's first-launch packages are installed once per
 * box and Xcode version.
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { execa } from 'execa';
import { UserFacingError } from '@agentbox/core';
import type { VmShare } from './vm-config.js';

/** The virtiofs tag the guest mounts; also how a box's vm.json says it has Xcode. */
export const XCODE_SHARE_TAG = 'agentbox-xcode';
/** Where the guest mounts it: the path tools expect a single Xcode at. */
export const GUEST_XCODE_PATH = '/Applications/Xcode.app';

/** The host preference file holding the licence acceptance (`sudo xcodebuild -license` writes it). */
const HOST_XCODE_PREFS = '/Library/Preferences/com.apple.dt.Xcode.plist';
/** The keys `xcodebuild -license accept` writes; copied verbatim when present on the host. */
const LICENCE_KEYS = [
  'IDEXcodeVersionForAgreedToGMLicense',
  'IDELastGMLicenseAgreedTo',
  'IDEXcodeVersionForAgreedToBetaLicense',
  'IDELastBetaLicenseAgreedTo',
] as const;

export type XcodeLicence = Partial<Record<(typeof LICENCE_KEYS)[number], string>>;

/**
 * The Xcode to share, from `box.vzMacosXcode`: undefined when unset, else the real path of a
 * `.app` that holds `xcodebuild`. Anything else is refused at create, before a VM is made.
 */
export function resolveHostXcode(configured: string | undefined): string | undefined {
  const raw = configured?.trim() ?? '';
  if (raw === '') return undefined;
  if (!isAbsolute(raw)) {
    throw new UserFacingError(
      `vz-macos: box.vzMacosXcode '${raw}' is not an absolute path (e.g. /Applications/Xcode.app)`,
    );
  }
  let real: string;
  try {
    real = realpathSync(raw);
  } catch {
    throw new UserFacingError(
      `vz-macos: box.vzMacosXcode '${raw}' does not exist on this Mac. Install Xcode here (App Store ` +
        'or developer.apple.com) or unset the key: `agentbox config unset --global box.vzMacosXcode`.',
    );
  }
  const xcodebuild = join(real, 'Contents', 'Developer', 'usr', 'bin', 'xcodebuild');
  if (!real.endsWith('.app') || !statSync(real).isDirectory() || !existsSync(xcodebuild)) {
    throw new UserFacingError(
      `vz-macos: box.vzMacosXcode '${raw}' is not an Xcode app (no Contents/Developer/usr/bin/xcodebuild)`,
    );
  }
  return real;
}

export function xcodeShare(hostXcode: string): VmShare {
  return { tag: XCODE_SHARE_TAG, path: hostXcode, readOnly: true };
}

/** This Mac's acceptance of the Xcode licence, or {} when it has not accepted one. */
export async function readHostXcodeLicence(): Promise<XcodeLicence> {
  if (!existsSync(HOST_XCODE_PREFS)) return {};
  const out: XcodeLicence = {};
  for (const key of LICENCE_KEYS) {
    const r = await execa('defaults', ['read', HOST_XCODE_PREFS, key], { reject: false });
    const v = r.exitCode === 0 ? r.stdout.trim() : '';
    if (v !== '') out[key] = v;
  }
  return out;
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The guest script that mounts the share, selects it, carries the licence over and runs the
 * first-launch setup once per Xcode version. Idempotent: every boot runs it (a mount lasts one
 * boot). Prints `licence-missing` when there is no licence to carry, so the caller can say so.
 */
export function guestXcodeSetupScript(licence: XcodeLicence): string {
  const prefs = '/Library/Preferences/com.apple.dt.Xcode';
  const writes = Object.entries(licence).map(
    ([k, v]) => `sudo defaults write ${prefs} ${k} -string ${shq(v)}`,
  );
  return [
    'set -e',
    `sudo mkdir -p ${GUEST_XCODE_PATH}`,
    `if ! mount | grep -q " on ${GUEST_XCODE_PATH} "; then sudo mount_virtiofs ${XCODE_SHARE_TAG} ${GUEST_XCODE_PATH}; fi`,
    `sudo xcode-select -s ${GUEST_XCODE_PATH}/Contents/Developer`,
    ...(writes.length > 0 ? writes : ['echo licence-missing']),
    // First launch installs the system packages Xcode needs (once per version); it refuses
    // without an accepted licence, which is the host's to give.
    ...(writes.length > 0
      ? [
          `v="$(defaults read ${GUEST_XCODE_PATH}/Contents/Info CFBundleShortVersionString 2>/dev/null || echo unknown)"`,
          'marker="/var/db/agentbox/xcode-first-launch-$v"',
          'if [ ! -e "$marker" ]; then sudo xcodebuild -runFirstLaunch && sudo mkdir -p /var/db/agentbox && sudo touch "$marker"; fi',
        ]
      : []),
    'xcodebuild -version | head -1',
  ].join('\n');
}
