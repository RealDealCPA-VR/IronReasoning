import { describe, it, expect } from "vitest";
import { LexicalRetriever } from "../src/retrieval/index.js";

describe("LexicalRetriever metadata filters (exact value/type semantics)", () => {
  const doc = {
    id: "a",
    text: "reconciliation of cash accounts",
    metadata: { count: 1, flag: true, kind: "journal" },
  };

  it("matches when the key exists and value and type are identical", async () => {
    const r = new LexicalRetriever();
    r.add(doc);
    await expect(r.retrieve({ text: "cash", filters: { count: 1 } })).resolves.toHaveLength(1);
    await expect(r.retrieve({ text: "cash", filters: { flag: true } })).resolves.toHaveLength(1);
    await expect(r.retrieve({ text: "cash", filters: { kind: "journal" } })).resolves.toHaveLength(
      1,
    );
  });

  it("does not coerce types or loosely compare values", async () => {
    const r = new LexicalRetriever();
    r.add(doc);
    await expect(r.retrieve({ text: "cash", filters: { count: "1" } })).resolves.toHaveLength(0);
    await expect(r.retrieve({ text: "cash", filters: { flag: "true" } })).resolves.toHaveLength(0);
    await expect(r.retrieve({ text: "cash", filters: { kind: "Journal" } })).resolves.toHaveLength(
      0,
    );
  });

  it("fails filters for missing keys and combines conjunctively", async () => {
    const r = new LexicalRetriever();
    r.add(doc);
    await expect(r.retrieve({ text: "cash", filters: { missing: 1 } })).resolves.toHaveLength(0);
    await expect(
      r.retrieve({ text: "cash", filters: { kind: "journal", count: 2 } }),
    ).resolves.toHaveLength(0);
  });
});

describe("LexicalRetriever input immutability", () => {
  it("does not retain caller-owned document or metadata references", async () => {
    const metadata = { kind: "journal" };
    const docs = [{ id: "a", text: "cash entries", metadata }];
    const r = new LexicalRetriever();
    for (const d of [...docs]) r.add(d);
    docs.length = 0;
    metadata.kind = "mutated";
    const hits = await r.retrieve({ text: "cash" });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.document.metadata).toEqual({ kind: "journal" });
  });

  it("is not affected by later mutation of documents passed to add()", async () => {
    const r = new LexicalRetriever();
    const metadata = { count: 1 };
    const doc = { id: "b", text: "ledger posting", metadata };
    r.add(doc);
    doc.text = "changed";
    metadata.count = 99;
    const hits = await r.retrieve({ text: "ledger" });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.document.text).toBe("ledger posting");
    expect(hits[0]!.document.metadata).toEqual({ count: 1 });
  });
});

describe("LexicalRetriever result immutability", () => {
  it("does not expose stored documents to mutation through retrieval results", async () => {
    const r = new LexicalRetriever();
    const doc = { id: "c", text: "frozen ledger entries", metadata: { count: 3 } };
    r.add(doc);

    const first = await r.retrieve({ text: "ledger" });
    expect(first).toHaveLength(1);
    const scored = first[0] as { document: { text: string; metadata: Record<string, unknown> } };
    expect(() => {
      scored.document.text = "tampered";
    }).toThrow();
    expect(() => {
      scored.document.metadata["count"] = 999;
    }).toThrow();
    expect(Object.isFrozen(first[0]!.document)).toBe(true);
    expect(Object.isFrozen(first[0]!.document.metadata)).toBe(true);

    const second = await r.retrieve({ text: "ledger" });
    expect(second).toHaveLength(1);
    expect(second[0]!.document.text).toBe("frozen ledger entries");
    expect(second[0]!.document.metadata).toEqual({ count: 3 });
  });
});

describe("LexicalRetriever topK validation", () => {
  it("rejects invalid topK predictably", async () => {
    const r = new LexicalRetriever();
    r.add({ id: "a", text: "cash", metadata: {} });
    await expect(r.retrieve({ text: "cash", topK: 0 })).rejects.toThrow();
    await expect(r.retrieve({ text: "cash", topK: -2 })).rejects.toThrow();
    await expect(r.retrieve({ text: "cash", topK: NaN as unknown as number })).rejects.toThrow();
    await expect(r.retrieve({ text: "cash", topK: 1.5 as unknown as number })).rejects.toThrow();
  });
});

describe("LexicalRetriever normal retrieval", () => {
  const docs = [
    { id: "d1", text: "bank reconciliation statement", metadata: { kind: "recon" } },
    { id: "d2", text: "payroll journal entries", metadata: { kind: "payroll" } },
    { id: "d3", text: "depreciation schedule and reconciliation", metadata: { kind: "recon" } },
  ];

  it("returns matching documents ranked by lexical relevance", async () => {
    const r = new LexicalRetriever();
    for (const d of docs) r.add(d);
    const hits = await r.retrieve({ text: "reconciliation", topK: 3 });
    expect(hits.map((h) => h.document.id)).toContain("d1");
    expect(hits.map((h) => h.document.id)).toContain("d3");
    expect(hits[0]!.document.id).toBe("d1");
  });

  it("honors topK limits and metadata filters", async () => {
    const r = new LexicalRetriever();
    for (const d of docs) r.add(d);
    await expect(r.retrieve({ text: "reconciliation", topK: 1 })).resolves.toHaveLength(1);
    const filtered = await r.retrieve({ text: "reconciliation", filters: { kind: "payroll" } });
    expect(filtered).toHaveLength(0);
  });

  it("returns no hits for terms absent from the corpus", async () => {
    const r = new LexicalRetriever();
    for (const d of docs) r.add(d);
    await expect(r.retrieve({ text: "zzzunmatched" })).resolves.toHaveLength(0);
  });
});
