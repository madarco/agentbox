/**
 * SHA-512 crypt (`$6$`), the hash archinstall writes to /etc/shadow from `enc_password`. Node
 * has no crypt(3) and macOS's does not do `$6$`, so the algorithm is implemented here, after
 * Ulrich Drepper's specification (https://akkadia.org/drepper/SHA-crypt.txt).
 */
import { createHash, randomBytes } from 'node:crypto';

const ITOA64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const DEFAULT_ROUNDS = 5000;

function sha512(...parts: Buffer[]): Buffer {
  const h = createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest();
}

/** `len` bytes taken from `digest` repeated, as steps 16 and 20 need. */
function repeatTo(digest: Buffer, len: number): Buffer {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i += 64) digest.copy(out, i, 0, Math.min(64, len - i));
  return out;
}

function b64From24(b2: number, b1: number, b0: number, n: number): string {
  let w = (b2 << 16) | (b1 << 8) | b0;
  let s = '';
  for (let i = 0; i < n; i++) {
    s += ITOA64[w & 0x3f];
    w >>>= 6;
  }
  return s;
}

const ORDER: ReadonlyArray<readonly [number, number, number]> = [
  [0, 21, 42],
  [22, 43, 1],
  [44, 2, 23],
  [3, 24, 45],
  [25, 46, 4],
  [47, 5, 26],
  [6, 27, 48],
  [28, 49, 7],
  [50, 8, 29],
  [9, 30, 51],
  [31, 52, 10],
  [53, 11, 32],
  [12, 33, 54],
  [34, 55, 13],
  [56, 14, 35],
  [15, 36, 57],
  [37, 58, 16],
  [59, 17, 38],
  [18, 39, 60],
  [40, 61, 19],
  [62, 20, 41],
];

/** `$6$<salt>$<hash>` for `password`. `salt` is cut to 16 characters, as crypt(3) does. */
export function sha512Crypt(password: string, salt: string, rounds = DEFAULT_ROUNDS): string {
  const key = Buffer.from(password, 'utf8');
  const s = Buffer.from(salt.slice(0, 16), 'utf8');

  const b = sha512(key, s, key);
  const aParts: Buffer[] = [key, s];
  for (let i = key.length; i > 0; i -= 64) aParts.push(b.subarray(0, Math.min(64, i)));
  for (let i = key.length; i > 0; i >>= 1) aParts.push(i & 1 ? b : key);
  let a = sha512(...aParts);

  const dpParts: Buffer[] = [];
  for (let i = 0; i < key.length; i++) dpParts.push(key);
  const p = repeatTo(sha512(...dpParts), key.length);

  const dsParts: Buffer[] = [];
  for (let i = 0; i < 16 + (a[0] ?? 0); i++) dsParts.push(s);
  const sb = repeatTo(sha512(...dsParts), s.length);

  for (let i = 0; i < rounds; i++) {
    const parts: Buffer[] = [];
    parts.push(i & 1 ? p : a);
    if (i % 3 !== 0) parts.push(sb);
    if (i % 7 !== 0) parts.push(p);
    parts.push(i & 1 ? a : p);
    a = sha512(...parts);
  }

  let out = '';
  for (const [x, y, z] of ORDER) out += b64From24(a[x] ?? 0, a[y] ?? 0, a[z] ?? 0, 4);
  out += b64From24(0, 0, a[63] ?? 0, 2);
  const prefix = rounds === DEFAULT_ROUNDS ? '$6$' : `$6$rounds=${String(rounds)}$`;
  return `${prefix}${salt.slice(0, 16)}$${out}`;
}

/** A random 16-character crypt salt. */
export function randomSalt(): string {
  const bytes = randomBytes(16);
  let s = '';
  for (const byte of bytes) s += ITOA64[byte & 0x3f];
  return s;
}
