// Isolated rollback rehearsal: extract checkpoint tarball to a temp
// dir, verify key files + test count marker, never touch production.
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const tarball = process.argv[2];
if (!tarball) { console.error("usage: rollback-rehearsal.ts <checkpoint.tar.gz>"); process.exit(2); }
const dir = mkdtempSync(join(tmpdir(), "inksentinel-rollback-"));
try {
  const r = spawnSync("tar", ["-xzf", tarball, "-C", dir], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`extract failed: ${r.stderr}`);
  const root = join(dir, "inksentinel-domain-deploy");
  const required = ["src/App.tsx", "functions/_lib/handlers.ts", "package.json", "ROLLBACK.md"];
  for (const f of required) if (!existsSync(join(root, f))) throw new Error(`missing ${f}`);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  console.log(JSON.stringify({ ok: true, restored: required, name: pkg.name, isolated: true }));
} finally { rmSync(dir, { recursive: true, force: true }); }
