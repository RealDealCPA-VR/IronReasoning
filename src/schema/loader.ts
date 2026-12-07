/**
 * Schema loader: the single home of the repository AJV validator.
 *
 * `schemas/index.ts` is a thin re-export shim of this module so existing
 * imports keep working, and so the loader is compiled into `dist/` and
 * shipped with the package (the JSON schema files ride along under
 * `schemas/`, resolved relative to this module's own location).
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Ajv } from "ajv";
import { Ajv2020 as AjvClass, type AnySchemaObject } from "ajv/dist/2020.js";
import { createRequire } from "node:module";

// ajv-formats ships a CommonJS module whose ESM default-import interop is
// unreliable under NodeNext; load it through require and type it explicitly.
const require_ = createRequire(import.meta.url);
// The plugin is called with the compiled Ajv instance to enable format keywords.
const addFormats = require_("ajv-formats") as (ajv: Ajv) => Ajv;

export const SCHEMA_NAMES = [
  "reasoning-unit",
  "graph",
  "evidence-reference",
  "ledger-record",
  "eval-case",
] as const;

export type SchemaName = (typeof SCHEMA_NAMES)[number];

const REGISTRY_BASE = "https://iron-reasoning.local/schemas/";

export function schemaPath(name: SchemaName): string {
  return join(schemaDir(), `${name}.schema.json`);
}

/** Directory holding the JSON schema files, relative to this module. */
export function schemaDir(): string {
  // dist/schema/loader.js -> ../../schemas ; src/schema/loader.ts -> ../../schemas
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas");
}

export function loadSchemaJson(name: SchemaName): unknown {
  return JSON.parse(readFileSync(schemaPath(name), "utf8"));
}

export type ValidateResult = { ok: boolean; errors: string[] };

export function createSchemaValidator(): {
  validate: (name: SchemaName, value: unknown) => ValidateResult;
  ajv: Ajv;
} {
  const ajv = addFormats(new AjvClass({ allErrors: true, strict: false }));
  for (const name of SCHEMA_NAMES) {
    ajv.addSchema(loadSchemaJson(name) as AnySchemaObject);
  }
  return {
    ajv,
    validate(name, value): ValidateResult {
      const v = ajv.getSchema(`${REGISTRY_BASE}${name}.schema.json`);
      if (!v) return { ok: false, errors: [`unknown schema: ${name}`] };
      const ok = v(value) as boolean;
      return {
        ok,
        errors: ok ? [] : (v.errors ?? []).map((e) => `${e.instancePath} ${e.message ?? ""}`),
      };
    },
  };
}
