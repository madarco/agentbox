/**
 * qcow2 to sparse raw, for Ubuntu's cloud image: VZ boots raw disks only and macOS ships no
 * `qemu-img`. Handles v2/v3 images with zlib-compressed and plain clusters, no backing file, no
 * encryption, no extended L2 entries, which is what cloud-images.ubuntu.com publishes.
 * All-zero clusters are skipped, so the output stays sparse on APFS.
 */
import { open } from 'node:fs/promises';
import { constants as zlibConstants, inflateRawSync } from 'node:zlib';

const MAGIC = 0x514649fb; // "QFI\xfb"

export interface Qcow2Header {
  version: number;
  clusterBits: number;
  size: number;
  l1Size: number;
  l1Offset: number;
}

export function parseQcow2Header(h: Buffer): Qcow2Header {
  if (h.length < 72 || h.readUInt32BE(0) !== MAGIC) throw new Error('vz: not a qcow2 image');
  const version = h.readUInt32BE(4);
  if (version !== 2 && version !== 3) throw new Error(`vz: qcow2 version ${String(version)}`);
  if (h.readBigUInt64BE(8) !== 0n) throw new Error('vz: qcow2 images with a backing file');
  const clusterBits = h.readUInt32BE(20);
  if (clusterBits < 9 || clusterBits > 21)
    throw new Error(`vz: qcow2 cluster bits ${String(clusterBits)}`);
  if (h.readUInt32BE(32) !== 0) throw new Error('vz: encrypted qcow2 images');
  if (version >= 3) {
    // Bit 0 (dirty) leaves the data readable; the others change the on-disk format.
    const incompatible = h.readBigUInt64BE(72) & ~1n;
    if (incompatible !== 0n) {
      throw new Error(`vz: qcow2 incompatible features 0x${incompatible.toString(16)}`);
    }
  }
  return {
    version,
    clusterBits,
    size: Number(h.readBigUInt64BE(24)),
    l1Size: h.readUInt32BE(36),
    l1Offset: Number(h.readBigUInt64BE(40)),
  };
}

const OFFSET_MASK = 0x00fffffffffffe00n;
const COMPRESSED = 1n << 62n;

export interface ConvertResult {
  size: number;
  /** Bytes of non-zero data written. */
  written: number;
}

export async function qcow2ToRaw(src: string, dst: string): Promise<ConvertResult> {
  const input = await open(src, 'r');
  try {
    const head = Buffer.alloc(112);
    await input.read(head, 0, head.length, 0);
    const hdr = parseQcow2Header(head);
    const cs = 2 ** hdr.clusterBits;
    const l2Entries = cs / 8;
    const l1 = Buffer.alloc(hdr.l1Size * 8);
    await input.read(l1, 0, l1.length, hdr.l1Offset);
    // Compressed descriptors: the low x bits are the host offset, the rest the sector count.
    const x = BigInt(62 - (hdr.clusterBits - 8));
    const offMask = (1n << x) - 1n;
    const sectorMask = (1n << BigInt(hdr.clusterBits - 8)) - 1n;

    const output = await open(dst, 'w', 0o644);
    let written = 0;
    try {
      await output.truncate(hdr.size);
      const l2 = Buffer.alloc(cs);
      const plain = Buffer.alloc(cs);
      const zero = Buffer.alloc(cs);
      for (let i = 0; i < hdr.l1Size; i++) {
        const l2Off = Number(l1.readBigUInt64BE(i * 8) & OFFSET_MASK);
        if (l2Off === 0) continue;
        await input.read(l2, 0, cs, l2Off);
        for (let j = 0; j < l2Entries; j++) {
          const vaddr = (i * l2Entries + j) * cs;
          if (vaddr >= hdr.size) break;
          const ent = l2.readBigUInt64BE(j * 8);
          if (ent === 0n) continue;
          let data: Buffer;
          if (ent & COMPRESSED) {
            const off = Number(ent & offMask);
            const nsec = Number((ent >> x) & sectorMask) + 1;
            const comp = Buffer.alloc(nsec * 512 - (off & 511));
            const { bytesRead } = await input.read(comp, 0, comp.length, off);
            // The descriptor rounds up to whole sectors, so trailing bytes follow the stream.
            data = inflateRawSync(comp.subarray(0, bytesRead), {
              finishFlush: zlibConstants.Z_SYNC_FLUSH,
            }).subarray(0, cs);
          } else {
            if (ent & 1n) continue; // zero cluster
            const off = Number(ent & OFFSET_MASK);
            if (off === 0) continue;
            await input.read(plain, 0, cs, off);
            data = plain;
          }
          if (data.length === cs ? data.equals(zero) : data.every((v) => v === 0)) continue;
          await output.write(data, 0, data.length, vaddr);
          written += data.length;
        }
      }
    } finally {
      await output.close();
    }
    return { size: hdr.size, written };
  } finally {
    await input.close();
  }
}
