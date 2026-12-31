// Pro wallet linking (utility phase 2): proof of wallet ownership by
// EIP-191 personal_sign, verified server-side with no new dependency.
// Linking only binds a wallet to the signed-in account so Pro
// eligibility can be checked for that account; it grants no Pro
// features, no burn credit and no spending approval by itself.
// Those gates stay in the launch record until independently tested.

// ------------------------------------------------------------- keccak-256
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an,
  0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an,
  0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n,
  0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n,
  0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const ROT = [
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41,
  45, 15, 21, 8, 18, 2, 61, 56, 14,
];
const MASK64 = (1n << 64n) - 1n;
const rotl = (x: bigint, n: number) =>
  n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64;

function keccakF(state: bigint[]): void {
  for (let round = 0; round < 24; round++) {
    const c: bigint[] = [], d: bigint[] = [];
    for (let x = 0; x < 5; x++)
      c[x] = state[x]! ^ state[x + 5]! ^ state[x + 10]! ^ state[x + 15]! ^ state[x + 20]!;
    for (let x = 0; x < 5; x++)
      d[x] = c[(x + 4) % 5]! ^ rotl(c[(x + 1) % 5]!, 1);
    for (let x = 0; x < 5; x++)
      for (let y = 0; y < 5; y++) state[x + 5 * y]! ^= d[x]!;
    const b = new Array<bigint>(25).fill(0n);
    for (let x = 0; x < 5; x++)
      for (let y = 0; y < 5; y++)
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(state[x + 5 * y]!, ROT[x + 5 * y]!);
    for (let x = 0; x < 5; x++)
      for (let y = 0; y < 5; y++)
        state[x + 5 * y] = b[x + 5 * y]!
          ^ ((~b[((x + 1) % 5) + 5 * y]! & MASK64) & b[((x + 2) % 5) + 5 * y]!);
    state[0]! ^= RC[round]!;
  }
}

export function keccak256(data: Uint8Array): Uint8Array {
  const rate = 136; // 1088-bit rate for 256-bit output
  const state = new Array<bigint>(25).fill(0n);
  const padded = new Uint8Array(Math.ceil((data.length + 1) / rate) * rate);
  padded.set(data);
  padded[data.length] = 0x01; // Keccak domain padding, not SHA3 0x06
  padded[padded.length - 1]! |= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate; i++) {
      const lane = Math.floor(i / 8);
      state[lane]! ^= BigInt(padded[off + i]!) << BigInt(8 * (i % 8));
    }
    keccakF(state);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++)
    out[i] = Number((state[Math.floor(i / 8)]! >> BigInt(8 * (i % 8))) & 0xffn);
  return out;
}

// ------------------------------------------------------- secp256k1 recover
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
type Pt = { x: bigint; y: bigint } | null;
const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;
function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let r = 1n, b = mod(base, m), e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m; e >>= 1n;
  }
  return r;
}
const modInv = (a: bigint, m: bigint) => modPow(a, m - 2n, m); // prime moduli

function addPt(a: Pt, b: Pt): Pt {
  if (!a) return b;
  if (!b) return a;
  if (a.x === b.x && mod(a.y + b.y, P) === 0n) return null;
  const slope = a.x === b.x && a.y === b.y
    ? mod(3n * a.x * a.x * modInv(2n * a.y, P), P)
    : mod((b.y - a.y) * modInv(b.x - a.x, P), P);
  const x = mod(slope * slope - a.x - b.x, P);
  return { x, y: mod(slope * (a.x - x) - a.y, P) };
}
function mulPt(k: bigint, pt: Pt): Pt {
  let r: Pt = null, add = pt, e = mod(k, N);
  while (e > 0n) {
    if (e & 1n) r = addPt(r, add);
    add = addPt(add, add); e >>= 1n;
  }
  return r;
}
const bytesToBig = (b: Uint8Array) =>
  b.reduce((acc, x) => (acc << 8n) | BigInt(x), 0n);
function hexToBytes(hex: string): Uint8Array | null {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]+$/.test(h) || h.length % 2 !== 0) return null;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Recover the signer of an EIP-191 personal_sign message.
 *  Returns lowercase 0x address, or null for any malformed,
 *  malleable (high-s) or out-of-range signature. */
export function recoverPersonalSigner(
  message: string, signature: unknown,
): string | null {
  if (typeof signature !== "string") return null;
  const sig = hexToBytes(signature.trim());
  if (!sig || sig.length !== 65) return null;
  const r = bytesToBig(sig.slice(0, 32));
  const s = bytesToBig(sig.slice(32, 64));
  let v = sig[64]!;
  if (v === 0 || v === 1) v += 27;
  if (v !== 27 && v !== 28) return null;
  if (r === 0n || r >= N || s === 0n || s > N / 2n) return null;
  const msgBytes = new TextEncoder().encode(message);
  const prefix = new TextEncoder().encode(
    `\x19Ethereum Signed Message:\n${msgBytes.length}`);
  const digest = keccak256(new Uint8Array([...prefix, ...msgBytes]));
  const z = bytesToBig(digest);
  // R point: x = r, y parity = v - 27
  const ySq = mod(r * r * r + 7n, P);
  let y = modPow(ySq, (P + 1n) / 4n, P);
  if (mod(y * y, P) !== ySq) return null;
  if (Number(y & 1n) !== v - 27) y = P - y;
  const rPt: Pt = { x: r, y };
  // Q = r^-1 (sR - zG)
  const q = mulPt(modInv(r, N),
    addPt(mulPt(s, rPt), mulPt(N - mod(z, N), { x: GX, y: GY })));
  if (!q) return null;
  const pub = new Uint8Array(64);
  const put = (val: bigint, off: number) => {
    let x = val;
    for (let i = 31; i >= 0; i--) { pub[off + i] = Number(x & 0xffn); x >>= 8n; }
  };
  put(q.x, 0); put(q.y, 32);
  const hash = keccak256(pub);
  return "0x" + [...hash.slice(12)]
    .map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------ challenge
export const WALLET_LINK_TTL_MS = 10 * 60_000;

/** Short non-reversible account binding for the signed message, so
 *  a signature captured for one account cannot link another. The
 *  raw account id never appears in what the wallet displays. */
export function accountIdHash(accountId: string): string {
  const digest = keccak256(new TextEncoder().encode(
    `inksentinel.xyz account ${accountId}`));
  return [...digest.slice(0, 8)]
    .map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------- link record integrity
// The link record lives in the preferences table. Until migration
// 007 is proven run in production, a signed-in account may still
// hold direct PostgREST insert/update/delete on its own preference
// rows (migration 001 grant), which would let it write a
// proWalletLink row for any whale wallet without a signature and
// pass the Pro balance check. So the server HMACs every link it
// creates (key derived from the service-role secret, which never
// leaves the server) and authorization paths accept only records
// whose MAC verifies for that account. A forged or pre-HMAC legacy
// row fails closed: the account simply links again with a fresh
// signature. Rotating the service-role key likewise invalidates
// existing links (re-link, no funds or data loss). This is defense
// in depth, not a substitute for running 007.
export interface WalletLinkRecord {
  wallet: string;
  linkedAtMs: number;
  chainId: number;
  mac: string;
}

const hex = (bytes: Uint8Array) =>
  [...bytes].map((x) => x.toString(16).padStart(2, "0")).join("");

async function walletLinkMac(
  secret: string, userId: string, wallet: string,
  linkedAtMs: number, chainId: number,
): Promise<string> {
  const keyMaterial = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`inksentinel pro wallet link v1\0${secret}`),
  );
  const key = await crypto.subtle.importKey(
    "raw", keyMaterial, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const message = `v1|${userId}|${wallet.toLowerCase()}|${linkedAtMs}|${chainId}`;
  const sig = await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(message),
  );
  return hex(new Uint8Array(sig));
}

export async function signWalletLink(
  secret: string, userId: string, wallet: string,
  linkedAtMs: number, chainId = 57073,
): Promise<WalletLinkRecord> {
  const normalized = wallet.toLowerCase();
  return {
    wallet: normalized, linkedAtMs, chainId,
    mac: await walletLinkMac(secret, userId, normalized, linkedAtMs, chainId),
  };
}

/** True only for a record this server signed for this account.
 *  Any missing/malformed field, wrong account, tampered wallet or
 *  timestamp, or empty secret fails closed. */
export async function verifyWalletLink(
  secret: string, userId: string, record: unknown,
): Promise<boolean> {
  if (!secret || !userId) return false;
  if (!record || typeof record !== "object" || Array.isArray(record))
    return false;
  const r = record as Record<string, unknown>;
  if (typeof r.wallet !== "string"
      || !/^0x[0-9a-f]{40}$/.test(r.wallet)) return false;
  if (typeof r.linkedAtMs !== "number" || !Number.isFinite(r.linkedAtMs)
      || r.linkedAtMs <= 0) return false;
  if (r.chainId !== 57073) return false;
  if (typeof r.mac !== "string" || !/^[0-9a-f]{64}$/.test(r.mac))
    return false;
  const expected = await walletLinkMac(
    secret, userId, r.wallet, r.linkedAtMs, r.chainId,
  );
  let diff = 0;
  for (let i = 0; i < expected.length; i++)
    diff |= expected.charCodeAt(i) ^ r.mac.charCodeAt(i);
  return diff === 0;
}

export function walletLinkMessage(
  wallet: string, nonce: string, expiresAtMs: number,
  accountHash = "",
): string {
  return [
    "InkSentinel Pro wallet link",
    "",
    "Sign to link this wallet to your InkSentinel account for Pro eligibility.",
    "This is not a transaction, costs no gas, and grants no spending approval.",
    "",
    "Domain: inksentinel.xyz",
    ...(accountHash ? [`Account: ${accountHash}`] : []),
    `Wallet: ${wallet}`,
    "Chain: Ink (57073)",
    `Nonce: ${nonce}`,
    `Expires: ${new Date(expiresAtMs).toISOString()}`,
  ].join("\n");
}
