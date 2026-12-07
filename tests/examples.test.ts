import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { CAPABILITY_NAMES } from "../src/domain/capability.js";
import { createValidator } from "../schemas/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIBRARY = join(ROOT, "graphs", "library");
const v = createValidator();

interface Port {
  name: string;
  type: string;
}
interface UnitFile {
  id: string;
  version: string;
  inputs: Port[];
  outputs: Port[];
  requiredCapabilities?: string[];
}

function graphDirs(): string[] {
  return readdirSync(LIBRARY).filter((d) => existsSync(join(LIBRARY, d, "graph.json")));
}

function loadUnits(graphDir: string): Map<string, UnitFile> {
  const files = readdirSync(join(LIBRARY, graphDir)).filter((f) => f.startsWith("unit-"));
  const byId = new Map<string, UnitFile>();
  for (const f of files) {
    const unit = JSON.parse(readFileSync(join(LIBRARY, graphDir, f), "utf8")) as UnitFile;
    byId.set(unit.id, unit);
  }
  return byId;
}

describe("graph library examples", () => {
  it("covers both shipped example graphs", () => {
    expect(graphDirs().sort()).toEqual(["accounting-reconciliation", "memory-leak-diagnosis"]);
  });

  for (const dir of graphDirs()) {
    describe(dir, () => {
      const units = loadUnits(dir);
      const graph = JSON.parse(readFileSync(join(LIBRARY, dir, "graph.json"), "utf8")) as {
        id: string;
        version: string;
        units: Array<{ nodeId: string; unitId: string; unitVersion?: string }>;
        edges: Array<{ from: string; to: string; fromPort?: string; toPort?: string }>;
      };

      it("validates against the graph schema with the repository AJV validator", () => {
        const result = v.validate("graph", graph);
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
      });

      it("resolves every referenced unit id and exact unit version", () => {
        const seen = new Set<string>();
        for (const node of graph.units) {
          const unit = units.get(node.unitId);
          expect(unit).toBeDefined();
          expect(unit!.id).toBe(node.unitId);
          expect(unit!.version).toBe(node.unitVersion);
          const unitResult = v.validate("reasoning-unit", unit!);
          expect(unitResult.errors).toEqual([]);
          expect(unitResult.ok).toBe(true);
          seen.add(node.unitId);
        }
        expect(seen.size).toBe(graph.units.length);
      });

      it("references only known capabilities", () => {
        for (const node of graph.units) {
          const unit = units.get(node.unitId)!;
          for (const cap of unit.requiredCapabilities ?? []) {
            expect(CAPABILITY_NAMES).toContain(cap);
          }
        }
      });

      it("resolves all referenced ports on every edge", () => {
        const byNode = new Map(graph.units.map((u) => [u.nodeId, u]));
        for (const edge of graph.edges) {
          const fromNode = byNode.get(edge.from);
          const toNode = byNode.get(edge.to);
          expect(fromNode).toBeDefined();
          expect(toNode).toBeDefined();
          if (!fromNode || !toNode) continue;
          const from = units.get(fromNode.unitId)!;
          const to = units.get(toNode.unitId)!;
          if (edge.fromPort) {
            expect(from.outputs.map((p) => p.name)).toContain(edge.fromPort);
          }
          if (edge.toPort) {
            expect(to.inputs.map((p) => p.name)).toContain(edge.toPort);
          }
        }
      });

      it("declares resource limits and verification requirements", () => {
        const raw = graph as unknown as Record<string, unknown>;
        expect(raw["limits"]).toBeTruthy();
        expect(raw["verification"]).toBeTruthy();
      });
    });
  }
});
