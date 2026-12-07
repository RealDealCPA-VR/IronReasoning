// npm-pack consumer smoke: builds nothing here; expects `npm run package:check`
// (clean + build via prepack) to have produced dist/ first. Packs the package,
// installs the tarball into a throwaway consumer project, and exercises the
// public surface from there.
//   npm run package:check
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "iron-reasoning-pack-"));
const consumerDir = mkdtempSync(join(tmpdir(), "iron-reasoning-consumer-"));
let failed = false;

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    ...opts,
  });
  if (r.status !== 0) {
    console.error(`FAILED: ${cmd} ${args.join(" ")}`);
    failed = true;
  }
  return r;
}

try {
  run("npm", ["pack", "--pack-destination", outDir], { cwd: root });
  const tarball = readdirSync(outDir)[0];
  if (!tarball) throw new Error("npm pack produced no tarball");

  // The packed tarball must contain the aggregate schema bundle as well as
  // the individual schemas and bundled graphs.
  // Run tar from inside outDir with a relative filename: GNU tar (unlike
  // bsdtar) interprets "C:\..." as a remote host spec and fails on Windows.
  const listing = spawnSync("tar", ["-tzf", tarball], {
    shell: process.platform === "win32",
    encoding: "utf8",
    cwd: outDir,
  });
  if (listing.status !== 0 || typeof listing.stdout !== "string") {
    throw new Error("could not list tarball contents: " + (listing.stderr ?? ""));
  }
  for (const required of [
    "package/schemas/schema.json",
    "package/schemas/graph.schema.json",
    "package/graphs/library/accounting-reconciliation/graph.json",
  ]) {
    if (!listing.stdout.includes(required)) {
      throw new Error("tarball is missing required file: " + required);
    }
  }
  // Stale build or dependency state must never leak into the pack: nothing in
  // the tarball may come from a node_modules directory.
  if (listing.stdout.split("\n").some((line) => line.includes("node_modules/"))) {
    throw new Error("tarball contains node_modules entries");
  }

  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify({ name: "iron-reasoning-consumer", private: true, type: "module" }, null, 2),
  );
  run("npm", ["install", join(outDir, tarball), "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: consumerDir,
  });
  const probe = `
import { fileURLToPath as f2p } from "node:url";
import { dirname as d } from "node:path";
import * as ir from "iron-reasoning";
import { createSchemaValidator } from "iron-reasoning/schema";
import { compileGraph } from "iron-reasoning/compiler";
import aggregateSchema from "iron-reasoning/schemas/schema.json" with { type: "json" };
import graphSchema from "iron-reasoning/schemas/graph.schema.json" with { type: "json" };
import graphJson from "iron-reasoning/graphs/library/accounting-reconciliation/graph.json" with { type: "json" };

for (const name of [
  "createSchemaValidator",
  "validateArtifacts",
  "loadGraphDirectory",
  "compileGraph",
  "Scheduler",
  "ModelRouter",
  "Ledger",
  "Registry",
  "CAPABILITY_NAMES",
  "canonicalJson",
  "artifactContentHash",
  "verifyArtifactContentHash",
  "money",
  "subtractMoney",
  "GLOBAL_LIMIT_BOUNDS",
]) {
  if (ir[name] === undefined) throw new Error("missing root export: " + name);
}

// Every declared JavaScript export subpath must resolve and load. This only
// proves the mapping works; deeper behavior is covered elsewhere.
for (const sub of [
  ".",
  "./schema",
  "./compiler",
  "./runtime",
  "./registry",
  "./routing",
  "./verifier",
  "./optimizer",
  "./policy",
  "./domain",
  "./eval",
  "./ledger",
  "./distill",
  "./retrieval",
]) {
  const mod = await import("iron-reasoning" + sub.slice(1));
  if (!mod || Object.keys(mod).length === 0) {
    throw new Error("export subpath loaded but exposed no bindings: " + sub);
  }
}
if (ir.canonicalJson({ b: 2, a: 1 }) !== '{"a":1,"b":2}') throw new Error("canonicalJson broken");
if (typeof ir.artifactContentHash({ a: 1 }) !== "string") throw new Error("artifactContentHash broken");
if (ir.verifyArtifactContentHash({ contentHash: "sha256:" + "0".repeat(64) }).ok) {
  throw new Error("verifyArtifactContentHash accepted a wrong hash");
}
if (ir.subtractMoney(ir.money("2.00"), ir.money("0.50")).amount !== "1.50") {
  throw new Error("money helpers broken");
}
if (ir.GLOBAL_LIMIT_BOUNDS.maxLoopIterations !== 1000) throw new Error("bounds broken");

// Bundled JSON must be consumable through the package's export subpaths.
if (!aggregateSchema || typeof aggregateSchema !== "object" || Array.isArray(aggregateSchema)) {
  throw new Error("aggregate schemas/schema.json export is not a schema bundle");
}
if (!aggregateSchema.$id || !aggregateSchema.$schema) {
  throw new Error("aggregate schemas/schema.json export has no schema structure");
}
if (!graphSchema || typeof graphSchema !== "object") throw new Error("graph.schema.json export broken");

const v = createSchemaValidator();
const graph = graphJson;
if (!v.validate("graph", graph).ok) throw new Error("shipped schema failed to validate shipped graph");
if (typeof compileGraph !== "function") throw new Error("compileGraph is not a function");
if (!Array.isArray(ir.CAPABILITY_NAMES) || ir.CAPABILITY_NAMES.length === 0) throw new Error("CAPABILITY_NAMES empty");
  // Full semantic validation of a shipped bundle from the consumer side. The
  // directory is resolved through the package's "./graphs/*" export, never a
  // hardcoded node_modules path.
  const graphDir = d(f2p(import.meta.resolve("iron-reasoning/graphs/library/accounting-reconciliation/graph.json")));
  const bundle = ir.loadGraphDirectory(graphDir);
  const issues = await ir.validateArtifacts(bundle);
  if (issues.length > 0) throw new Error("validateArtifacts issues: " + JSON.stringify(issues));
  console.log("consumer smoke ok");
  `;
  writeFileSync(join(consumerDir, "probe.mjs"), probe);
  run(process.execPath, ["probe.mjs"], { cwd: consumerDir });
  if (!failed) console.log("pack smoke passed");
} finally {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(consumerDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
