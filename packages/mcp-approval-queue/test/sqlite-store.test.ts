import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStore } from "../src/store/sqlite.js";
import { computePriority } from "../src/priority.js";

describe("SqliteStore — approval queue behavior", () => {
  let tmpDir: string;
  let store: SqliteStore;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "cliwant-approvals-test-"));
    store = new SqliteStore({ filePath: join(tmpDir, "approvals.db") });
    await store.initialize();
  });

  afterEach(async () => {
    await store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("queue + getPending round-trips an item with metadata + priority", async () => {
    const item = await store.queue({
      topic: "user/jenny",
      kind: "email_send",
      title: "Send the March close summary to Acme",
      content: { to: "ops@acme.test", subject: "March close", body: "..." },
      metadata: { severity: "medium", caller_weight: 70 },
    });

    expect(item.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(item.status).toBe("pending");
    expect(item.priority).toBeGreaterThan(0);

    const pending = await store.getPending({ topic: "user/jenny" });
    expect(pending.length).toBe(1);
    expect(pending[0].id).toBe(item.id);
    expect(pending[0].kind).toBe("email_send");
    expect(pending[0].metadata).toEqual({ severity: "medium", caller_weight: 70 });
  });

  test("approve + reject are state transitions and idempotent", async () => {
    const a = await store.queue({
      topic: "t1",
      kind: "x",
      title: "approve me",
      content: {},
    });
    const b = await store.queue({
      topic: "t1",
      kind: "x",
      title: "reject me",
      content: {},
    });

    const approved = await store.approve("t1", a.id, "looks good");
    expect(approved?.status).toBe("approved");
    expect(approved?.reviewerNote).toBe("looks good");
    expect(approved?.reviewedAt).not.toBeNull();

    // Idempotent — second call returns the row unchanged.
    const approved2 = await store.approve("t1", a.id, "ignored note");
    expect(approved2?.status).toBe("approved");
    expect(approved2?.reviewerNote).toBe("looks good");

    const rejected = await store.reject("t1", b.id, "wrong recipient");
    expect(rejected?.status).toBe("rejected");
    expect(rejected?.reviewerNote).toBe("wrong recipient");

    // Pending list now empty.
    const pending = await store.getPending({ topic: "t1" });
    expect(pending.length).toBe(0);
  });

  test("modify merges patch into content and sets was_modified", async () => {
    const item = await store.queue({
      topic: "t2",
      kind: "email_send",
      title: "draft",
      content: { subject: "Original", body: "Hi.", priority: "normal" },
    });
    const modified = await store.modify(
      "t2",
      item.id,
      { subject: "Reviewed: Original", priority: "high" },
      "tone tweak",
    );
    expect(modified?.status).toBe("approved");
    expect(modified?.wasModified).toBe(true);
    expect(modified?.content).toEqual({
      subject: "Reviewed: Original",
      body: "Hi.",
      priority: "high",
    });
    // The patch is recorded on the audit event.
    const events = await store.listEvents("t2", item.id);
    const modifyEvent = events.find((e) => e.type === "modified");
    expect(modifyEvent).toBeDefined();
    expect(modifyEvent?.patch).toEqual({
      subject: "Reviewed: Original",
      priority: "high",
    });
    expect(modifyEvent?.reviewerNote).toBe("tone tweak");
  });

  test("priority sort — closer deadlines and higher severity come first", async () => {
    const topic = "t3";
    const farFuture = new Date(Date.now() + 12 * 24 * 3600 * 1000).toISOString();
    const dayAway = new Date(Date.now() + 1 * 24 * 3600 * 1000).toISOString();
    const a = await store.queue({
      topic,
      kind: "x",
      title: "low priority + far deadline",
      content: {},
      metadata: { severity: "low", caller_weight: 30 },
      deadline: farFuture,
    });
    const b = await store.queue({
      topic,
      kind: "x",
      title: "high severity + close deadline",
      content: {},
      metadata: { severity: "high", caller_weight: 90 },
      deadline: dayAway,
    });
    const pending = await store.getPending({ topic });
    expect(pending.map((p) => p.id)).toEqual([b.id, a.id]);
    expect(pending[0].priority).toBeGreaterThan(pending[1].priority);
  });

  test("topic isolation — queries scoped to A never return B's items", async () => {
    const aItem = await store.queue({
      topic: "client/a",
      kind: "x",
      title: "A's draft",
      content: {},
    });
    await store.queue({
      topic: "client/b",
      kind: "x",
      title: "B's draft",
      content: {},
    });

    const aPending = await store.getPending({ topic: "client/a" });
    expect(aPending.length).toBe(1);
    expect(aPending[0].topic).toBe("client/a");

    // getById refuses cross-topic reads.
    const wrong = await store.getById("client/b", aItem.id);
    expect(wrong).toBeNull();

    // Mutations through the wrong topic also no-op.
    const noop = await store.approve("client/b", aItem.id);
    expect(noop).toBeNull();
    const stillPending = await store.getById("client/a", aItem.id);
    expect(stillPending?.status).toBe("pending");
  });

  test("wait_for_decision returns immediately when item is already settled", async () => {
    const item = await store.queue({
      topic: "t4",
      kind: "x",
      title: "x",
      content: {},
    });
    await store.approve("t4", item.id);
    const start = Date.now();
    const { item: got, timedOut } = await store.waitForDecision("t4", item.id, 5000);
    expect(timedOut).toBe(false);
    expect(got?.status).toBe("approved");
    expect(Date.now() - start).toBeLessThan(500);
  });

  test("wait_for_decision wakes up when a decision is recorded mid-wait", async () => {
    const item = await store.queue({
      topic: "t5",
      kind: "x",
      title: "x",
      content: {},
    });
    const waitPromise = store.waitForDecision("t5", item.id, 5000);
    // Record a decision after 300ms — well inside the 5s window.
    setTimeout(() => {
      store.approve("t5", item.id, "ok");
    }, 300);
    const { item: got, timedOut } = await waitPromise;
    expect(timedOut).toBe(false);
    expect(got?.status).toBe("approved");
    expect(got?.reviewerNote).toBe("ok");
  });

  test("wait_for_decision times out gracefully", async () => {
    const item = await store.queue({
      topic: "t6",
      kind: "x",
      title: "x",
      content: {},
    });
    const start = Date.now();
    const { item: got, timedOut } = await store.waitForDecision("t6", item.id, 600);
    const elapsed = Date.now() - start;
    expect(timedOut).toBe(true);
    expect(got?.status).toBe("pending");
    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(elapsed).toBeLessThan(2000);
  });

  test("list_history paginates and respects status filter", async () => {
    const topic = "t7";
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const it = await store.queue({
        topic,
        kind: "x",
        title: `item ${i}`,
        content: { i },
      });
      ids.push(it.id);
      // Tiny delay so updated_at differentiates.
      await new Promise((r) => setTimeout(r, 5));
    }
    // Approve 3, reject 2.
    for (let i = 0; i < 3; i++) await store.approve(topic, ids[i]);
    for (let i = 3; i < 5; i++) await store.reject(topic, ids[i]);

    const all = await store.listHistory({ topic, limit: 10 });
    expect(all.total).toBe(5);
    expect(all.items.length).toBe(5);

    const onlyApproved = await store.listHistory({
      topic,
      statusFilter: ["approved"],
    });
    expect(onlyApproved.total).toBe(3);
    expect(onlyApproved.items.every((it) => it.status === "approved")).toBe(true);

    const page1 = await store.listHistory({ topic, limit: 2, offset: 0 });
    const page2 = await store.listHistory({ topic, limit: 2, offset: 2 });
    expect(page1.items.length).toBe(2);
    expect(page2.items.length).toBe(2);
    // No overlap between pages.
    const overlap = page1.items
      .map((i) => i.id)
      .filter((id) => page2.items.some((j) => j.id === id));
    expect(overlap.length).toBe(0);
  });

  test("audit trail captures every transition with timestamps", async () => {
    const item = await store.queue({
      topic: "audit",
      kind: "x",
      title: "for the regulator",
      content: { important: true },
    });
    await store.modify("audit", item.id, { important: false }, "fixed flag");

    const events = await store.listEvents("audit", item.id);
    expect(events.length).toBe(2);
    expect(events[0].type).toBe("queued");
    expect(events[1].type).toBe("modified");
    expect(events[0].at <= events[1].at).toBe(true);
    expect(events[1].patch).toEqual({ important: false });
  });

  test("kind_filter narrows pending to selected kinds", async () => {
    const topic = "t8";
    await store.queue({ topic, kind: "email_send", title: "a", content: {} });
    await store.queue({ topic, kind: "commit_push", title: "b", content: {} });
    await store.queue({ topic, kind: "tax_filing", title: "c", content: {} });

    const onlyEmails = await store.getPending({
      topic,
      kindFilter: ["email_send"],
    });
    expect(onlyEmails.length).toBe(1);
    expect(onlyEmails[0].kind).toBe("email_send");

    const twoKinds = await store.getPending({
      topic,
      kindFilter: ["email_send", "tax_filing"],
    });
    expect(twoKinds.length).toBe(2);
    expect(twoKinds.map((p) => p.kind).sort()).toEqual([
      "email_send",
      "tax_filing",
    ]);
  });

  test("explicit priority override skips metadata-derived computation", async () => {
    const auto = computePriority({
      metadata: { severity: "low", caller_weight: 10 },
    });
    expect(auto).toBeLessThan(50);
    const item = await store.queue({
      topic: "override",
      kind: "x",
      title: "explicit",
      content: {},
      metadata: { severity: "low", caller_weight: 10 },
      priority: 95,
    });
    expect(item.priority).toBe(95);
  });
});
