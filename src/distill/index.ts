/**
 * Distillation: reducing transcripts/evidence into reusable artifacts.
 * Sanitization is a hard precondition: nothing leaves the sanitizing
 * boundary unsanitized.
 */

/** Categories of content that must be removed before distillation output is stored. */
export type SensitiveCategory =
  | "ssn"
  | "ein"
  | "bank-account"
  | "card-number"
  | "password"
  | "token";

export interface SanitizationRule {
  readonly category: SensitiveCategory;
  /** Global regex; every match is replaced with a fixed placeholder. */
  readonly pattern: RegExp;
  readonly placeholder: string;
}

export const defaultSanitizationRules: readonly SanitizationRule[] = [
  { category: "ssn", pattern: /\b\d{3}-\d{2}-\d{4}\b/g, placeholder: "[REDACTED:SSN]" },
  { category: "ein", pattern: /\b\d{2}-\d{7}\b/g, placeholder: "[REDACTED:EIN]" },
  { category: "bank-account", pattern: /\b\d{9,17}\b/g, placeholder: "[REDACTED:BANK-ACCOUNT]" },
  {
    category: "card-number",
    pattern: /\b(?:\d[ -]?){13,19}\b/g,
    placeholder: "[REDACTED:CARD-NUMBER]",
  },
  {
    category: "password",
    pattern: /(?:password|passphrase)\s*[:=]\s*\S+/gi,
    placeholder: "[REDACTED:PASSWORD]",
  },
  {
    category: "token",
    pattern: /\b(?:sk|pk|tok|ghp|github_pat)_[A-Za-z0-9_-]{8,}\b/g,
    placeholder: "[REDACTED:TOKEN]",
  },
];

export interface SanitizedText {
  readonly text: string;
  readonly redactions: ReadonlyArray<{ category: SensitiveCategory; count: number }>;
}

export function sanitize(
  text: string,
  rules: readonly SanitizationRule[] = defaultSanitizationRules,
): SanitizedText {
  let out = text;
  const redactions: { category: SensitiveCategory; count: number }[] = [];
  for (const rule of rules) {
    const matches = out.match(rule.pattern);
    const count = matches ? matches.length : 0;
    if (count > 0) {
      out = out.replace(new RegExp(rule.pattern.source, rule.pattern.flags), rule.placeholder);
      redactions.push({ category: rule.category, count });
    }
  }
  return { text: out, redactions };
}

export interface DistillationInput {
  readonly sourceId: string;
  readonly rawText: string;
  /** Optional summary directive; the scaffold produces extractive output only. */
  readonly goal?: string;
}

export interface DistillationOutput {
  readonly sourceId: string;
  readonly distilled: SanitizedText;
}

export interface Distiller {
  readonly name: string;
  distill(input: DistillationInput): Promise<DistillationOutput>;
}

/**
 * Extractive distiller: truncates to the first `maxChars` characters at a
 * sentence boundary and always sanitizes. No model is involved; a model
 * distiller would be a separate implementation that MUST sanitize both its
 * input and output.
 */
export class ExtractiveDistiller implements Distiller {
  readonly name = "extractive-distiller";

  constructor(private readonly maxChars = 2000) {}

  async distill(input: DistillationInput): Promise<DistillationOutput> {
    const truncated = truncateAtSentenceBoundary(input.rawText, this.maxChars);
    return { sourceId: input.sourceId, distilled: sanitize(truncated) };
  }
}

function truncateAtSentenceBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastStop = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("? "),
    slice.lastIndexOf("! "),
  );
  return lastStop > 0 ? slice.slice(0, lastStop + 1) : slice;
}
