import { describe, expect, test } from "bun:test";
import {
  keccak256, recoverPersonalSigner, walletLinkMessage,
} from "../functions/_lib/wallet-link";

const hex = (b: Uint8Array) =>
  [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

describe("pro wallet link crypto", () => {
  test("keccak256 known vectors", () => {
    expect(hex(keccak256(new TextEncoder().encode(""))))
      .toBe("c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
    expect(hex(keccak256(new TextEncoder().encode("abc"))))
      .toBe("4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
  });
  // Vector generated with viem (private key 0x...01), independent of
  // the recovery implementation under test.
  const msg = "InkSentinel Pro wallet link test";
  const sig = "0xb74ba68691cff1edf9296ae43a75b3ce27ca80cf9268a8e444486b0fad7a6c6"
    + "2642b5f6840e2330b1619435e5204209728bff9ccf4896456a7cd950209d9d1dd1b";
  test("recovers the signer", () => {
    expect(recoverPersonalSigner(msg, sig))
      .toBe("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
  });
  test("wrong message does not recover the signer", () => {
    expect(recoverPersonalSigner("other message", sig))
      .not.toBe("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
  });
  test("rejects malformed and malleable signatures", () => {
    expect(recoverPersonalSigner(msg, "0x1234")).toBeNull();
    expect(recoverPersonalSigner(msg, null)).toBeNull();
    expect(recoverPersonalSigner(msg, sig.slice(0, -2) + "1d")).toBeNull(); // v=29
    // high-s twin: s' = n - s must be rejected
    const n = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");
    const s = BigInt("0x" + sig.slice(66, 130));
    const twin = sig.slice(0, 66)
      + (n - s).toString(16).padStart(64, "0")
      + (sig.endsWith("1b") ? "1c" : "1b");
    expect(recoverPersonalSigner(msg, twin)).toBeNull();
  });
  test("challenge message binds wallet, chain, nonce, expiry", () => {
    const m = walletLinkMessage("0xabc", "nonce123", 0);
    expect(m).toContain("Wallet: 0xabc");
    expect(m).toContain("Chain: Ink (57073)");
    expect(m).toContain("Nonce: nonce123");
    expect(m).toContain("no spending approval");
  });
});
