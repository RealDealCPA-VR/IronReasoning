/**
 * Hybrid retrieval: lexical + metadata filtering over an in-memory
 * document store. This is the basic deterministic implementation; the
 * embedding/semantic half of the hybrid is an explicit interface for a
 * later provider, never a silent fallback.
 */

export interface RetrievedDocument {
  readonly id: string;
  readonly text: string;
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
}

export interface RetrievalQuery {
  readonly text: string;
  /** Exact-match metadata filters (AND semantics). */
  readonly filters?: Readonly<Record<string, string | number | boolean>>;
  readonly topK?: number;
}

export interface ScoredDocument {
  readonly document: RetrievedDocument;
  readonly score: number;
}

export interface Retriever {
  readonly name: string;
  retrieve(query: RetrievalQuery): Promise<readonly ScoredDocument[]>;
}

/** In-memory store with deterministic tokenization and scoring. */
export class LexicalRetriever implements Retriever {
  readonly name = "lexical-retriever";
  private readonly documents: RetrievedDocument[] = [];

  add(doc: RetrievedDocument): void {
    assertValidDocument(doc);
    if (this.documents.some((d) => d.id === doc.id)) {
      throw new Error(`Retrieval document with id '${doc.id}' already exists.`);
    }
    // Store a defensive copy so later mutation of the caller's object (or its
    // metadata) cannot change indexed documents.
    const metadata: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(doc.metadata)) {
      metadata[key] = value;
    }
    // Freeze the stored copy (and its metadata) so callers cannot mutate
    // indexed documents through results returned from retrieve(). Metadata
    // values are primitives, so a shallow freeze is sufficient.
    this.documents.push(
      Object.freeze({ id: doc.id, text: doc.text, metadata: Object.freeze(metadata) }),
    );
  }

  async retrieve(query: RetrievalQuery): Promise<readonly ScoredDocument[]> {
    const queryTokens = tokenize(query.text);
    const topK = resolveTopK(query.topK);

    const candidates = this.documents.filter((doc) =>
      matchesFilters(doc.metadata, query.filters ?? {}),
    );

    return candidates
      .map((doc): ScoredDocument => ({ document: doc, score: score(doc.text, queryTokens) }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || (a.document.id < b.document.id ? -1 : 1))
      .slice(0, topK);
  }
}

/**
 * Semantic retriever contract. Implementations must be explicitly
 * registered; nothing defaults to a remote embedding call.
 */
export interface SemanticRetriever extends Retriever {
  readonly name: string & `${string}-semantic`;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

/** Simple overlap scoring: matched query tokens, normalized by query length. */
function score(text: string, queryTokens: string[]): number {
  if (queryTokens.length === 0) return 0;
  const docTokens = new Set(tokenize(text));
  let hits = 0;
  for (const q of queryTokens) {
    if (docTokens.has(q)) hits += 1;
  }
  return hits / queryTokens.length;
}

function matchesFilters(
  metadata: Readonly<Record<string, string | number | boolean>>,
  filters: Readonly<Record<string, string | number | boolean>>,
): boolean {
  return Object.entries(filters).every(([key, value]) => {
    const mv = metadata[key];
    // Exact value AND type match: no string coercion. "1" !== 1, true !== "true".
    return mv !== undefined && typeof mv === typeof value && mv === value;
  });
}

function resolveTopK(topK: number | undefined): number {
  const resolved = topK ?? 5;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new Error(`topK must be a positive integer, received ${String(topK)}.`);
  }
  return resolved;
}

function assertValidDocument(doc: RetrievedDocument): void {
  if (typeof doc.id !== "string" || doc.id.length === 0) {
    throw new Error("Retrieval document requires a non-empty string id.");
  }
  if (typeof doc.text !== "string") {
    throw new Error("Retrieval document requires string text.");
  }
  if (doc.metadata === null || typeof doc.metadata !== "object") {
    throw new Error("Retrieval document requires a metadata object.");
  }
  for (const [key, value] of Object.entries(doc.metadata)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new Error(
        `Retrieval document '${doc.id}' metadata key '${key}' must be string, number or boolean.`,
      );
    }
  }
}
