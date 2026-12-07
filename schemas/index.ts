/**
 * Compatibility shim: the loader now lives in src/schema/loader.ts so that it
 * is compiled into dist/ and shipped with the npm package. This file keeps
 * existing repository imports (`../schemas/index.js`) working. The npm
 * package ships only the JSON schema files, not this shim.
 */

export { createSchemaValidator as createValidator } from "../src/schema/loader.js";
export * from "../src/schema/loader.js";
