import { describe, expect, it } from "vitest";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { validateArtifacts, loadGraphDirectory } from "../src/artifacts/semantic-validator.js";
import type { PersistedGraph } from "../src/domain/persisted.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIBRARY = join(ROOT, "graphs", "library");
const NAMES = ["accounting-reconciliation", "memory-leak-diagnosis"] as const;

function lib(name: (typeof NAMES)[number]) {
  return loadGraphDirectory(join(LIBRARY, name));
}

function fixtureRefs(graph: PersistedGraph): Array<{ evidenceId: string; source: string }> {
  const evidence = (graph as unknown as { evidence?: Array<Record<string, unknown>> }).evidence;
  if (!Array.isArray(evidence)) return [];
  return evidence
    .filter((e) => typeof e["source"] === "string" && !(e["source"] as string).includes("://"))
    .map((e) => ({ evidenceId: String(e["evidenceId"]), source: e["source"] as string }));
}

describe("shipped fixture evidence hashes match file bytes", () => {
  for (const name of NAMES) {
    it(`${name}: every fixture-referencing evidence entry hashes its file`, () => {
      const bundle = lib(name);
      const refs = fixtureRefs(bundle.graph);
      // The libraries ship fixture-backed evidence; the check must not be
      // vacuous.
      expect(refs.length).toBeGreaterThan(0);
      for (const ref of refs) {
        const bytes = readFileSync(join(LIBRARY, name, ref.source));
        const actual = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        const entry = (
          bundle.graph as unknown as { evidence: Array<Record<string, unknown>> }
        ).evidence.find((e) => e["evidenceId"] === ref.evidenceId)!;
        expect(actual).toBe(entry["contentHash"]);
      }
    });

    it(`${name}: semantic validation verifies fixture bytes and passes`, async () => {
      const issues = await validateArtifacts(lib(name));
      expect(issues.filter((i) => i.code === "EVIDENCE_FIXTURE")).toEqual([]);
    });

    it(`${name}: a tampered fixture hash fails EVIDENCE_FIXTURE`, async () => {
      const bundle = lib(name);
      const tampered = structuredClone(bundle.graph) as PersistedGraph;
      const evidence = (tampered as unknown as { evidence: Array<Record<string, unknown>> })
        .evidence;
      const target = evidence.find((e) => typeof e["source"] === "string")!;
      target["contentHash"] = `sha256:${"0".repeat(64)}`;
      const issues = await validateArtifacts({ ...bundle, graph: tampered });
      expect(issues.some((i) => i.code === "EVIDENCE_FIXTURE")).toBe(true);
    });
  }

  it("a fixture path escaping the bundle directory is refused", async () => {
    const bundle = lib("accounting-reconciliation");
    const tampered = structuredClone(bundle.graph) as PersistedGraph;
    const evidence = (tampered as unknown as { evidence: Array<Record<string, unknown>> }).evidence;
    evidence[0]!["source"] = "../memory-leak-diagnosis/fixtures/metrics-export.ndjson";
    evidence[0]!["contentHash"] = `sha256:${"0".repeat(64)}`;
    const issues = await validateArtifacts({ ...bundle, graph: tampered });
    const hit = issues.find((i) => i.code === "EVIDENCE_FIXTURE");
    expect(hit).toBeDefined();
    expect(hit!.message).toContain("not a safe bundle-relative fixture path");
  });

  it("registry keys, URNs and URLs are valid non-file sources, never read from disk", async () => {
    const bundle = lib("accounting-reconciliation");
    const tampered = structuredClone(bundle.graph) as PersistedGraph;
    const evidence = (tampered as unknown as { evidence: Array<Record<string, unknown>> }).evidence;
    const nonFileSources = [
      "registry:acme/reconciliation:2",
      "acme:ledger:2026-09",
      "urn:isbn:0451450523",
      "https://example.com/ledger.ndjson",
    ];
    let i = 0;
    for (const entry of evidence) {
      entry["source"] = nonFileSources[i++ % nonFileSources.length]!;
      entry["contentHash"] = `sha256:${"0".repeat(64)}`; // file check must not run at all
    }
    const issues = await validateArtifacts({ ...bundle, graph: tampered });
    expect(issues.filter((issue) => issue.code === "EVIDENCE_FIXTURE")).toEqual([]);
  });

  it("Windows drive-absolute paths are unsafe paths in either slash style", async () => {
    const bundle = lib("accounting-reconciliation");
    const tampered = structuredClone(bundle.graph) as PersistedGraph;
    const evidence = (tampered as unknown as { evidence: Array<Record<string, unknown>> }).evidence;
    // Both slash styles must be refused, not just the backslash one: a
    // forward-slash drive path ("C:/outside/file.json") has no backslash and
    // could otherwise slip past the absolute/".." checks as a "relative"
    // file reference. The single-letter drive prefix is not an RFC scheme.
    const driveSources = ["C:/outside/file.json", "C:\\outside\\file.json"];
    let i = 0;
    for (const source of driveSources) {
      for (const entry of evidence) {
        entry["source"] = source;
        entry["contentHash"] = `sha256:${"0".repeat(64)}`;
      }
      const issues = await validateArtifacts({ ...bundle, graph: tampered });
      const hit = issues.find((issue) => issue.code === "EVIDENCE_FIXTURE");
      expect(hit, `drive path refused: ${source} (case ${i++})`).toBeDefined();
      expect(hit!.message).toContain("not a safe bundle-relative fixture path");
    }
  });

  it("a symlinked fixture whose target escapes the bundle directory is refused", async (ctx) => {
    const tmp = mkdtempSync(join(tmpdir(), "ir-fixture-escape-"));
    try {
      const outside = join(tmp, "outside");
      mkdirSync(outside, { recursive: true });
      const bytes = Buffer.from("escaped evidence bytes\n", "utf8");
      const outsideFile = join(outside, "escape.ndjson");
      writeFileSync(outsideFile, bytes);
      const escapedHash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

      const bundleDir = join(tmp, "bundle");
      const fixturesDir = join(bundleDir, "fixtures");
      mkdirSync(fixturesDir, { recursive: true });
      // Cross-platform: a junction to the outside dir works unprivileged on
      // Windows; a dir symlink covers POSIX. A plain file symlink is the
      // last resort. The test skips only when none can be created.
      const escapeSource = "fixtures/escape-dir/escape.ndjson";
      let linked = false;
      try {
        symlinkSync(outside, join(fixturesDir, "escape-dir"), "junction");
        linked = true;
      } catch {
        try {
          symlinkSync(outsideFile, join(fixturesDir, "escape.ndjson"), "file");
          linked = true;
        } catch {
          ctx.skip(); // symlink creation unavailable on this platform
        }
      }
      if (!linked) {
        ctx.skip();
        return;
      }
      if (!linked) {
        return; // skip: symlink creation unavailable on this platform
      }

      const base = lib("accounting-reconciliation");
      const tampered = structuredClone(base.graph) as PersistedGraph;
      const evidence = (tampered as unknown as { evidence: Array<Record<string, unknown>> })
        .evidence;
      evidence.length = 0;
      evidence.push({
        evidenceId: "ev-escape",
        kind: "document",
        source: escapeSource,
        contentHash: escapedHash, // hash MATCHES the outside file: only the escape check can catch it
        retrievedAt: "2026-12-06T00:00:00Z",
        trust: "verified",
        scope: "workspace",
        uncertainty: { level: "low" },
      });
      const issues = await validateArtifacts({ ...base, graph: tampered, baseDir: bundleDir });
      const hit = issues.find((issue) => issue.code === "EVIDENCE_FIXTURE");
      expect(hit).toBeDefined();
      expect(hit!.message).toContain("resolves outside the bundle directory");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("embedded eval-case fixture evidence verification", () => {
  it("embedded eval-case evidence with a mismatched fixture hash fails EVIDENCE_FIXTURE", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ir-embedded-fixture-"));
    try {
      const bundleDir = join(tmp, "bundle");
      const fixturesDir = join(bundleDir, "fixtures");
      mkdirSync(fixturesDir, { recursive: true });
      const bytes = Buffer.from("embedded fixture bytes\n", "utf8");
      writeFileSync(join(fixturesDir, "evidence.ndjson"), bytes);

      const base = lib("accounting-reconciliation");
      const tampered = structuredClone(base.graph) as PersistedGraph;
      const evalCases = [
        {
          id: "embedded-fixture-case",
          name: "embedded fixture case",
          input: {
            ports: {},
            evidence: [
              {
                evidenceId: "ev-embedded-fixture",
                kind: "document",
                source: "fixtures/evidence.ndjson",
                contentHash: `sha256:${"0".repeat(64)}`,
                retrievedAt: "2026-12-06T00:00:00Z",
                trust: "verified",
                scope: "workspace",
                uncertainty: { level: "low" },
              },
            ],
          },
          expected: { checks: [{ port: "ok", op: "is-nonempty" }] },
        },
      ];
      const bundle = {
        graph: tampered,
        units: base.units,
        evalCases: evalCases as never,
        baseDir: bundleDir,
      };
      // Strip standalone evidence so only the embedded item can trigger the failure.
      (bundle.graph as unknown as { evidence?: unknown[] }).evidence = [];
      const issues = await validateArtifacts(bundle as never);
      const hit = issues.find(
        (i) => i.code === "EVIDENCE_FIXTURE" && i.message.includes("ev-embedded-fixture"),
      );
      expect(
        hit,
        `expected EVIDENCE_FIXTURE for embedded evidence; got: ${JSON.stringify(issues)}`,
      ).toBeDefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
