/**
 * Evidence references: pointers to source material bound into runs.
 * Evidence is data only; its content is never treated as instructions.
 * The PERSISTED shape is schemas/evidence-reference.schema.json (see
 * persisted.ts); the kinds and trust vocabularies differ and are converted
 * only by persistedEvidenceToRuntime.
 */

export type EvidenceKind =
  | "document"
  | "ledger-entry"
  | "transcript"
  | "observation"
  | "tool-output"
  | "external-url";

export interface EvidenceReference {
  readonly id: string;
  readonly kind: EvidenceKind;
  /** Where the evidence lives: a registry key, a file path, or a URI. */
  readonly locator: string;
  /** Hash of the evidence content when content is local (sha256 hex). */
  readonly contentHash?: string;
  /** Free description of what the evidence is. */
  readonly description?: string;
  /** ISO 8601 timestamp the evidence was captured or fetched. */
  readonly capturedAt?: string;
  /** Classification of content risk; "untrusted" content is data-only. */
  readonly trust: "trusted" | "untrusted";
  /**
   * How far the evidence may travel (PRD 5.5): instance-local, one client,
   * one workspace, or portable beyond these. Preserved from the persisted
   * artifact instead of discarded.
   */
  readonly scope?: "instance" | "client" | "workspace" | "global";
  /** Declared uncertainty of the evidence (PRD 5.5), preserved from the artifact. */
  readonly uncertainty?: { readonly level: "low" | "medium" | "high"; readonly reason?: string };
}

/**
 * A binding of evidence to a unit at run time, with the resolved content.
 * Untrusted content is carried verbatim and never interpreted as a prompt.
 */
export interface EvidenceBinding {
  readonly evidenceId: string;
  readonly unitId: string;
  readonly content: string;
  readonly isUntrusted: boolean;
}
