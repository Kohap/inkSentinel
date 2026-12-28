// Domain-build shims for the two Muse shell helpers the client
// uses. On inksentinel.xyz there is no Muse shell: the safe-area
// scrim is a plain inset spacer, and the "viewer" is whoever holds
// the Supabase session token in this browser (identity itself is
// always verified server-side by the Pages Function).

export function SafeAreaTopScrim({ backgroundColor }: { backgroundColor?: string }) {
  return (
    <div
      aria-hidden
      style={{
        height: "env(safe-area-inset-top, 0px)",
        backgroundColor: backgroundColor ?? "var(--bg)",
      }}
    />
  );
}

export function useSpaceViewer(): { you: { id: string } } | null {
  try {
    const token = window.sessionStorage.getItem("inksentinel-session");
    if (!token) return null;
    // Change-detection fingerprint only: the raw session token must
    // not ride around as a viewer id in props/refs/devtools.
    let h = 0x811c9dc5;
    for (let i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return { you: { id: `session-${h.toString(16)}` } };
  } catch {
    return null;
  }
}
