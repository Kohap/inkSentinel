// Token logo safety rules. A logo is creator-supplied metadata, so it is
// treated as untrusted input end to end:
//
// - Only IPFS CIDs are accepted from the Hookit feed. Arbitrary https
//   image URLs in launch metadata are never fetched (no SSRF surface, no
//   tracking pixels, no hotlinking); those launches keep the monogram.
// - Bytes are fetched server-side from Hookit's own fixed thumbnail
//   endpoint, never from a URL the feed controls.
// - The response must be small and must sniff as a real raster image by
//   magic bytes. SVG is rejected outright (scriptable), whatever the
//   Content-Type header claims.
// - Accepted bytes are cached in the Space's own blob storage and served
//   from there, so viewers' browsers never contact Hookit or IPFS.

/** CIDv0 (Qm…, base58) or CIDv1 (baf…, base32) as Hookit reports them. */
const CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|baf[a-z2-7]{50,62})$/;

export function isCid(value: string): boolean {
  return CID_RE.test(value);
}

/**
 * Extract a validated IPFS CID from a feed `image` value.
 * Accepts `ipfs://<cid>`, `ipfs://<cid>/<path>` (CID part only) and a
 * bare CID. Anything else — https URLs, data URIs, empty, junk — is null.
 */
export function extractCid(image: unknown): string | null {
  if (typeof image !== "string") return null;
  const raw = image.trim();
  if (!raw) return null;
  const rest = raw.startsWith("ipfs://") ? raw.slice("ipfs://".length) : raw;
  const cid = rest.split("/")[0] ?? "";
  return isCid(cid) ? cid : null;
}

/** Fixed-host thumbnail URL. The CID is charset-validated before this. */
export function thumbUrl(cid: string): string {
  return `https://www.hookit.fun/api/ipfs/thumb/128/${cid}.webp`;
}

export const MAX_LOGO_BYTES = 256 * 1024;

export type SniffedImage = { contentType: string; ext: string };

/**
 * Identify a raster image by magic bytes. Returns null for anything
 * else, including SVG/HTML error pages served with an image header.
 */
export function sniffImage(bytes: Uint8Array): SniffedImage | null {
  if (bytes.length < 12) return null;
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...bytes.slice(from, to));
  // WebP: RIFF....WEBP
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    return { contentType: "image/webp", ext: "webp" };
  }
  // PNG signature
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e &&
    bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a &&
    bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return { contentType: "image/png", ext: "png" };
  }
  // JPEG SOI + marker
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { contentType: "image/jpeg", ext: "jpg" };
  }
  // GIF87a / GIF89a
  if (ascii(0, 4) === "GIF8" && (ascii(4, 6) === "7a" || ascii(4, 6) === "9a")) {
    return { contentType: "image/gif", ext: "gif" };
  }
  return null;
}

/** Content-addressed blob key: identical logos shared by copycats dedupe. */
export function logoBlobKey(cid: string, ext: string): string {
  return `logos/${cid}.${ext}`;
}
