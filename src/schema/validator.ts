import { createRequire } from "node:module";
import { Ajv, type ValidateFunction } from "ajv";

// ajv-formats ships a CommonJS module whose ESM default-import interop is
// unreliable under NodeNext; load it through require and type it explicitly.
const require_ = createRequire(import.meta.url);
// The plugin is called with the compiled Ajv instance to enable format keywords.
const addFormats = require_("ajv-formats") as (ajv: Ajv) => Ajv;

export interface SchemaValidator {
  validate(schemaId: string, data: unknown): { ok: true } | { ok: false; errors: string[] };
}

export function createValidator(schemas: Record<string, object>): SchemaValidator {
  const ajv = new Ajv({ allErrors: true, strict: true });
  addFormats(ajv);
  const compiled = new Map<string, ValidateFunction>();
  for (const [id, schema] of Object.entries(schemas)) {
    compiled.set(id, ajv.compile(schema as Parameters<typeof ajv.compile>[0]));
  }
  return {
    validate(schemaId, data) {
      const fn = compiled.get(schemaId);
      if (!fn) return { ok: false, errors: [`unknown schema: ${schemaId}`] };
      if (fn(data)) return { ok: true };
      return {
        ok: false,
        errors: (fn.errors ?? []).map((e) => `${e.instancePath} ${e.message ?? "invalid"}`),
      };
    },
  };
}
