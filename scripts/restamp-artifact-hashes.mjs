// Re-stamps contentHash on graphs/library artifacts to the documented
// convention: sha256 over canonical (key-sorted) JSON of the artifact with
// its top-level contentHash removed. Run after editing any library JSON:
//   node scripts/restamp-artifact-hashes.mjs
// With --check it verifies without writing (non-mutating):
//   node scripts/restamp-artifact-hashes.mjs --check
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const checkOnly = process.argv.includes("--check");
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "graphs", "library");

function canonicalJson(value) {
  return JSON.stringify(value, (_key, v) => {
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      const rec = v;
      return Object.fromEntries(
        Object.keys(rec)
          .sort()
          .map((k) => [k, rec[k]]),
      );
    }
    return v;
  });
}

function stamp(obj) {
  const rest = { ...obj };
  delete rest.contentHash;
  return `sha256:${createHash("sha256").update(canonicalJson(rest)).digest("hex")}`;
}

const stale = [];
for (const dir of readdirSync(root)) {
  for (const f of readdirSync(join(root, dir))) {
    if (f !== "graph.json" && !f.startsWith("unit-")) continue;
    const path = join(root, dir, f);
    const obj = JSON.parse(readFileSync(path, "utf8"));
    const next = stamp(obj);
    if (obj.contentHash !== next) {
      stale.push(`${dir}/${f}`);
      if (!checkOnly) {
        obj.contentHash = next;
        writeFileSync(path, JSON.stringify(obj, null, 2) + "\n");
        console.log(`restamped ${dir}/${f}`);
      }
    }
  }
}
if (stale.length === 0) {
  console.log("all hashes current");
} else if (checkOnly) {
  console.error(`STALE contentHash in ${stale.length} file(s) (run without --check to restamp):`);
  for (const s of stale) console.error(`  ${s}`);
  process.exit(1);
} else {
  console.log(`${stale.length} file(s) restamped`);
}
