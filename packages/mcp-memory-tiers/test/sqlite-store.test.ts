import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStore } from "../src/store/sqlite.js";

describe("SqliteStore — three-tier behavior", () => {
  let tmpDir: string;
  let store: SqliteStore;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "cliwant-memory-test-"));
    store = new SqliteStore({ filePath: join(tmpDir, "memory.db") });
    await store.initialize();
  });

  afterEach(async () => {
    await store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("insert + get round-trips an entry with tags + pinned flag", async () => {
    const e = await store.insert({
      topic: "client/acme",
      tier: "long_term",
      title: "Owner prefers data-driven updates",
      content:
        "Sarah Chen, the owner of Acme Coffee Co, prefers numeric updates with concrete metrics over narrative summaries.",
      tags: ["preference", "communication"],
      pinned: true,
      embedding: null,
    });
    expect(e.id).toMatch(/^[a-f0-9-]{36}$/);
    const fetched = await store.get(e.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.tags).toEqual(["preference", "communication"]);
    expect(fetched!.pinned).toBe(true);
    expect(fetched!.tier).toBe("long_term");
  });

  test("retrieve_relevant returns pinned entries first, then keyword matches", async () => {
    const topic = "client/test";
    await store.insert({
      topic,
      tier: "long_term",
      content: "Owner pinned preference: always include YoY variance.",
      tags: ["preference"],
      pinned: true,
      embedding: null,
    });
    await store.insert({
      topic,
      tier: "long_term",
      content: "Last quarter food cost spiked by twelve percent.",
      tags: ["financial"],
      pinned: false,
      embedding: null,
    });
    await store.insert({
      topic,
      tier: "long_term",
      content: "Q1 lease renewal deadline coming up.",
      tags: ["operations"],
      pinned: false,
      embedding: null,
    });

    const hits = await store.retrieve({
      topic,
      query: "food cost",
      limit: 5,
    });
    // First hit must be the pinned one regardless of FTS rank.
    expect(hits[0].source).toBe("pinned");
    // The food-cost row should appear via keyword match.
    const keywordHit = hits.find((h) => h.entry.content.includes("food cost"));
    expect(keywordHit).toBeDefined();
    expect(keywordHit!.source).toBe("keyword");
  });

  test("setActiveDigest archives previous digest atomically", async () => {
    const topic = "user/alice";
    await store.setActiveDigest({
      topic,
      title: "v1 digest",
      content: "Alice asked about Q1 reports last week.",
    });
    let snap = await store.getDigest(topic);
    expect(snap.digest?.title).toBe("v1 digest");

    await store.setActiveDigest({
      topic,
      title: "v2 digest",
      content: "Alice approved the Q1 report. Now working on Q2 plan.",
    });
    snap = await store.getDigest(topic);
    expect(snap.digest?.title).toBe("v2 digest");
    expect(snap.archivedCount).toBe(1);
  });

  test("getWorkingSet returns chronological recent entries", async () => {
    const topic = "session/123";
    for (let i = 0; i < 5; i++) {
      await store.insert({
        topic,
        tier: "working_set",
        content: `Turn ${i}: hello`,
        tags: [],
        pinned: false,
        embedding: null,
      });
      // Tiny delay so SQLite's millisecond timestamps differentiate.
      await new Promise((r) => setTimeout(r, 5));
    }
    const snap = await store.getWorkingSet({ topic, limit: 10 });
    expect(snap.entries.length).toBe(5);
    // Chronological order.
    expect(snap.entries[0].content).toBe("Turn 0: hello");
    expect(snap.entries[4].content).toBe("Turn 4: hello");
    expect(snap.approxTokens).toBeGreaterThan(0);
  });

  test("topic isolation — a query for topic A never returns topic B rows", async () => {
    await store.insert({
      topic: "client/a",
      tier: "long_term",
      content: "supplier negotiation outcome",
      tags: [],
      pinned: false,
      embedding: null,
    });
    await store.insert({
      topic: "client/b",
      tier: "long_term",
      content: "supplier negotiation outcome",
      tags: [],
      pinned: false,
      embedding: null,
    });
    const hits = await store.retrieve({
      topic: "client/a",
      query: "supplier",
      limit: 10,
    });
    expect(hits.length).toBe(1);
    expect(hits[0].entry.topic).toBe("client/a");
  });

  test("tag filter — anyTags narrows to matching entries", async () => {
    const topic = "tagged";
    await store.insert({
      topic,
      tier: "long_term",
      content: "decision row",
      tags: ["decision"],
      pinned: false,
      embedding: null,
    });
    await store.insert({
      topic,
      tier: "long_term",
      content: "metric row",
      tags: ["metric"],
      pinned: false,
      embedding: null,
    });
    const hits = await store.retrieve({
      topic,
      query: "row",
      anyTags: ["decision"],
      limit: 10,
    });
    expect(hits.length).toBe(1);
    expect(hits[0].entry.tags).toContain("decision");
  });

  test("update — patching tags + pinned persists", async () => {
    const e = await store.insert({
      topic: "patch",
      tier: "long_term",
      content: "initial content",
      tags: [],
      pinned: false,
      embedding: null,
    });
    const patched = await store.update(e.id, {
      pinned: true,
      tags: ["urgent"],
    });
    expect(patched).not.toBeNull();
    expect(patched!.pinned).toBe(true);
    expect(patched!.tags).toEqual(["urgent"]);
    const fresh = await store.get(e.id);
    expect(fresh!.pinned).toBe(true);
  });

  test("retrieveByVector — cosine ranks the closest embedding first", async () => {
    const topic = "vec/test";
    // Hand-crafted embeddings, pre-normalized.
    // queryVec ≈ docA (closest), then docB, then docC (orthogonal).
    const queryVec = [1, 0, 0, 0];
    const docA = [0.99, 0.1, 0.05, 0];
    const docB = [0.6, 0.6, 0.5, 0];
    const docC = [0, 1, 0, 0];

    await store.insert({
      topic, tier: "long_term", content: "doc A — most relevant",
      tags: [], pinned: false, embedding: docA,
    });
    await store.insert({
      topic, tier: "long_term", content: "doc B — middling",
      tags: [], pinned: false, embedding: docB,
    });
    await store.insert({
      topic, tier: "long_term", content: "doc C — orthogonal",
      tags: [], pinned: false, embedding: docC,
    });

    const hits = await store.retrieveByVector({
      topic, embedding: queryVec, limit: 3,
    });

    expect(hits.length).toBe(3);
    expect(hits[0].entry.content).toContain("doc A");
    expect(hits[1].entry.content).toContain("doc B");
    expect(hits[2].entry.content).toContain("doc C");
    expect(hits.every((h) => h.source === "vector")).toBe(true);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    expect(hits[1].score).toBeGreaterThan(hits[2].score);
    expect(hits[2].score).toBeLessThan(0.1); // orthogonal → near-zero
  });

  test("retrieveByVector — skips dim-mismatched rows defensively", async () => {
    const topic = "vec/dim-mismatch";
    await store.insert({
      topic, tier: "long_term", content: "5-dim wrong size",
      tags: [], pinned: false, embedding: [1, 0, 0, 0, 0],
    });
    await store.insert({
      topic, tier: "long_term", content: "4-dim correct",
      tags: [], pinned: false, embedding: [1, 0, 0, 0],
    });
    const hits = await store.retrieveByVector({
      topic, embedding: [1, 0, 0, 0], limit: 5,
    });
    expect(hits.length).toBe(1);
    expect(hits[0].entry.content).toContain("4-dim correct");
  });

  test("retrieveByVector — empty corpus returns []", async () => {
    const hits = await store.retrieveByVector({
      topic: "vec/empty", embedding: [1, 0, 0, 0], limit: 5,
    });
    expect(hits).toEqual([]);
  });

  test("delete — removes the row and search no longer returns it", async () => {
    const e = await store.insert({
      topic: "del",
      tier: "long_term",
      content: "soon to be deleted",
      tags: [],
      pinned: false,
      embedding: null,
    });
    expect(await store.delete(e.id)).toBe(true);
    expect(await store.get(e.id)).toBeNull();
    const hits = await store.retrieve({ topic: "del", query: "deleted", limit: 5 });
    expect(hits.length).toBe(0);
  });
});
