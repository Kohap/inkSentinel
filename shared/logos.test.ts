import { describe, expect, test } from "bun:test";
import { extractCid, isCid, logoBlobKey, sniffImage, thumbUrl } from "./logos";

const CID_V0 = "QmTQYPvhm6A9gTwwrQUnHqvuRFkcvfaiGRN49BnTSawzoH";
const CID_V1 = "bafybeif6ofdevsgalu4kyx3l3buwqwxzxfzmfwhk23u4cm5rrpct6wmyxm";

describe("extractCid", () => {
  test("accepts ipfs:// CIDv0 and CIDv1", () => {
    expect(extractCid(`ipfs://${CID_V0}`)).toBe(CID_V0);
    expect(extractCid(`ipfs://${CID_V1}`)).toBe(CID_V1);
  });
  test("accepts a bare CID and strips a path suffix", () => {
    expect(extractCid(CID_V1)).toBe(CID_V1);
    expect(extractCid(`ipfs://${CID_V0}/logo.png`)).toBe(CID_V0);
  });
  test("rejects arbitrary URLs, data URIs and junk", () => {
    expect(extractCid("https://example.com/logo.svg")).toBeNull();
    expect(extractCid("https://pbs.twimg.com/media/x.jpg")).toBeNull();
    expect(extractCid("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
    expect(extractCid("")).toBeNull();
    expect(extractCid(null)).toBeNull();
    expect(extractCid(undefined)).toBeNull();
    expect(extractCid(42)).toBeNull();
  });
  test("rejects path traversal and host injection attempts", () => {
    expect(extractCid("ipfs://../../etc/passwd")).toBeNull();
    expect(extractCid(`ipfs://${CID_V0}@evil.example/x`)).toBeNull();
    expect(extractCid("ipfs://QmShort")).toBeNull();
    // base58 excludes 0, O, I, l — a lookalike with those is not a CID
    expect(isCid("Qm" + "0".repeat(44))).toBe(false);
  });
});

describe("thumbUrl / logoBlobKey", () => {
  test("fixed Hookit host, content-addressed key", () => {
    expect(thumbUrl(CID_V0)).toBe(
      `https://www.hookit.fun/api/ipfs/thumb/128/${CID_V0}.webp`,
    );
    expect(logoBlobKey(CID_V0, "webp")).toBe(`logos/${CID_V0}.webp`);
  });
});

describe("sniffImage", () => {
  const bytes = (...parts: (number[] | string)[]) => {
    const out: number[] = [];
    for (const p of parts) {
      if (typeof p === "string") out.push(...[...p].map((c) => c.charCodeAt(0)));
      else out.push(...p);
    }
    return new Uint8Array(out);
  };
  test("accepts webp, png, jpeg, gif by magic bytes", () => {
    expect(sniffImage(bytes("RIFF", [0x24, 0, 0, 0], "WEBPVP8 "))?.contentType)
      .toBe("image/webp");
    expect(sniffImage(bytes([0x89], "PNG", [0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))?.ext)
      .toBe("png");
    expect(sniffImage(bytes([0xff, 0xd8, 0xff, 0xe0], "JFIF\0\0\0\0\0\0"))?.ext)
      .toBe("jpg");
    expect(sniffImage(bytes("GIF89a", [1, 0, 1, 0, 0, 0]))?.ext).toBe("gif");
  });
  test("rejects svg, html and truncated payloads", () => {
    expect(sniffImage(bytes("<svg xmlns='http://www.w3.org/2000/svg'>"))).toBeNull();
    expect(sniffImage(bytes("<!doctype html><html>"))).toBeNull();
    expect(sniffImage(bytes("RIFF", [0, 0]))).toBeNull();
    expect(sniffImage(new Uint8Array(0))).toBeNull();
  });
});
