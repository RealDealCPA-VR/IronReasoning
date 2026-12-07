// Removes build, test and tooling artifacts. Never touches source files.
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targets = ["dist", "coverage", "node_modules/.cache", "*.tsbuildinfo"];

let removed = false;
for (const target of targets) {
  if (target.includes("*")) {
    const { readdirSync } = await import("node:fs");
    const matches = readdirSync(root).filter((f) => f.endsWith(".tsbuildinfo"));
    for (const match of matches) {
      await rm(join(root, match), { recursive: true, force: true });
      console.log(`removed ${match}`);
      removed = true;
    }
  } else {
    try {
      await rm(join(root, target), { recursive: true, force: false });
      console.log(`removed ${target}/`);
      removed = true;
    } catch {
      // absent: nothing to clean
    }
  }
}
if (!removed) console.log("nothing to clean");
