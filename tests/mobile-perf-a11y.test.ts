// Mobile / performance / accessibility scrutiny 2026-12-27.
// Source assertions pin the fixes; they do not replace a live-browser
// pass at real widths or a signed-in save/watch run.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const app = read("src/App.tsx");
const main = read("src/main.tsx");
const account = read("src/account.tsx");
const monitor = read("src/monitor.tsx");
const motion = read("src/motion.tsx");
const shell = read("src/InkShell.tsx");
const shellCss = read("src/InkShell.css");
const preview = read("src/Preview.css");
const theme = read("src/theme.css");

describe("bundle: heavy code is off the entry path", () => {
  test("Privy only loads via the lazy bridge", () => {
    expect(main).not.toContain("@privy-io");
    expect(app).not.toContain("@privy-io");
    expect(account).not.toContain("@privy-io/react-auth\";\nimport");
    expect(account).toContain('import("./privyBridge")');
    expect(app).toContain('import("./privyBridge")');
    // Sign-in chunk mounts on request and stays mounted for the modal.
    expect(app).toContain("signInLoaded");
    expect(read("src/privyBridge.tsx")).toContain("PrivyProvider");
  });

  test("monitor, chart and token panels are lazy", () => {
    expect(app).not.toContain('from "./monitor"');
    expect(app).not.toContain('from "./pro"');
    expect(app).not.toContain('from "recharts"');
    for (const chunk of ["./monitor", "./chart", "./tokenPage"]) {
      expect(app).toContain(`import("${chunk}")`);
    }
    // Closed scanner details must not mount chart/monitor chunks.
    expect(app).toContain("statsOpen");
    expect(app).toContain("onToggle=");
  });
});

describe("touch targets and overflow", () => {
  test("no 32/36px interactive utilities remain in app/monitor", () => {
    expect(app).not.toMatch(/\bmin-h-(8|9)\b/);
    expect(monitor).not.toMatch(/\bmin-h-(8|9)\b/);
    expect(app).toContain("h-11 w-11 shrink-0"); // toast dismiss
    expect(shellCss).not.toContain("height:38px");
    expect(shellCss).toContain(".is-brand{display:inline-flex;align-items:center;gap:5px;min-height:44px");
  });

  test("watch star cannot overflow the row; page cannot scroll sideways", () => {
    expect(preview).not.toContain("right:-7px");
    expect(preview).toContain(".pv-save{top:11px;right:0}");
    expect(theme).toContain("overflow-x: clip");
  });

  test("radar dots are 44px-class targets with Space activation", () => {
    expect(monitor).toContain('r="22" fill="transparent"');
    expect(monitor).toContain('e.key === "Enter" || e.key === " "');
    // Focusable dots must not hide inside role=img.
    expect(monitor).not.toContain('role="img" aria-label={`${plotted.length} plotted signals`}');
  });
});

describe("keyboard, focus and motion", () => {
  test("sign-in dialog traps focus and restores it", () => {
    expect(account).toContain("closeRef.current?.focus()");
    expect(account).toContain('e.key !== "Tab"');
    expect(account).toContain("opener.focus()");
    expect(account).toContain('document.body.style.overflow = "hidden"');
  });

  test("disclosure buttons do not promise menu semantics", () => {
    expect(account).not.toContain('role="menu"');
    expect(account).not.toContain('role="menuitem"');
    expect(app).not.toContain('role="menu"');
    expect(monitor).not.toContain('"menuitem"');
  });

  test("no pause/resume motion controls; motion kept, reduced-motion honoured", () => {
    expect(motion).not.toContain("mk-pause");
    expect(motion).not.toContain("Pause motion");
    expect(shell).not.toContain("toggleWaves");
    expect(shell).not.toContain("Pause footer motion");
    expect(monitor).not.toContain("Pause motion");
    expect(motion).toContain("prefers-reduced-motion");
  });
});

describe("save / watch flows", () => {
  test("watch double-tap cannot fire two stale toggles", () => {
    expect(app).toContain("watchPending");
    expect(app).toContain("if (watchPending.has(address)) return;");
    expect(app).toContain("watchBusy={watchPending.has(launch.address)}");
  });

  test("save buttons keep focus while pending and after saving", () => {
    // disabled={busy} drops keyboard focus to <body> mid-save.
    expect(monitor).not.toContain("disabled={busy}");
    expect(monitor).toContain("aria-disabled={busy || undefined}");
    expect(app).toContain('"Note saved"');
    expect(app).not.toContain("disabled={saveNote.isPending}");
  });
});
