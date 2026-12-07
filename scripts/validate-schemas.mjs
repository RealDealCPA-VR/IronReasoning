// Validates that every schema file parses as JSON and is a valid JSON Schema
// object with the expected $id. Uses ajv's meta-schema validation.
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "schemas");
const files = [...readdirSync(dir).filter((f) => f.endsWith(".schema.json")), "schema.json"];

// Draft-07 (port.schema.json) uses the default Ajv; 2020-12 schemas need Ajv2020.
const ajv7 = addFormats(new Ajv({ allErrors: true, strict: false }));
const ajv2020 = addFormats(new Ajv2020({ allErrors: true, strict: false }));
for (const f of files) {
  let schema;
  try {
    schema = JSON.parse(readFileSync(join(dir, f), "utf8"));
  } catch (e) {
    console.error(`NOT JSON: ${f}: ${e.message}`);
    process.exit(1);
  }
  const ajv = schema.$schema === "https://json-schema.org/draft/2020-12/schema" ? ajv2020 : ajv7;
  const ok = ajv.validateSchema(schema);
  if (!ok) {
    console.error(`INVALID schema ${f}:`, ajv.errors);
    process.exit(1);
  }
  const expectedId = `https://iron-reasoning.local/schemas/${f}`;
  if (schema.$id !== expectedId) {
    console.error(`BAD $id in ${f}: ${schema.$id}`);
    process.exit(1);
  }
  console.log(`ok: ${f} (${schema.$id})`);
}
