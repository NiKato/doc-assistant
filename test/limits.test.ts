import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Limiter } from "../server/limiter";
import { ModelQueue } from "../server/modelQueue";
import { RegisterRun } from "../server/registerRun";
import { workspacesConfig } from "../server/workspaces";
import { AppError } from "../src/errors";
import type { KnowledgeService } from "../src/service";
import { type Counted, countSpending, limitDefaults, type Quota } from "../src/tenancy/limits";
import { emptyUsage } from "../src/types";
import { FakeLlm } from "./helpers";

/** As the database does it, in memory. */
class Counter implements Quota {
  used = { questions: 0, extractions: 0, spend_micro_usd: 0 } as Record<Counted, number>;
  constructor(readonly most: Partial<Record<Counted, number>> = {}) {}
  async reserve(what: Counted, amount: number) {
    if (this.used[what] + amount > (this.most[what] ?? Infinity)) throw new AppError("LIMIT_REACHED", `limit of ${what}`);
    this.used[what] += amount;
    return { giveBack: async (n: number) => void (this.used[what] -= n) };
  }
  async add(what: Counted, amount: number) {
    this.used[what] += amount;
  }
}

describe("the queue for the model", () => {
  /** One at a time; writes down who had a turn. */
  function queue(perOrg = 100) {
    const limiter = new Limiter(1, perOrg);
    const turns: string[] = [];
    const ask = (org: string, onQueued?: (n: number) => void) => limiter.run(async () => { turns.push(org); await sleep(1); }, onQueued, org);
    return { limiter, turns, ask };
  }

  it("lets organisations take turns, however much one of them sends", async () => {
    const { turns, ask } = queue();
    await Promise.all([...Array.from({ length: 50 }, () => ask("A")), ask("B"), ask("C"), ask("B")]);
    expect(turns.slice(0, 7).join("")).toBe("AABCABA");
    expect(turns).toHaveLength(53);
  });
  it("keeps the order inside one organisation", async () => {
    const limiter = new Limiter(2, 100);
    const order: number[] = [];
    await Promise.all(Array.from({ length: 20 }, (_, i) => limiter.run(async () => { order.push(i); await sleep(1); }, undefined, "A")));
    expect(order).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(limiter.stats).toMatchObject({ active: 0, queued: 0 });
  });
  it("lets nobody fill another one's queue, or hear how long it is", async () => {
    const { ask, turns } = queue(3);
    const ahead: Record<string, number[]> = { A: [], B: [] };
    const a = Array.from({ length: 6 }, () => ask("A", (n) => ahead["A"]!.push(n)));
    const settled = Promise.allSettled(a);
    const b = [ask("B", (n) => ahead["B"]!.push(n)), ask("B", (n) => ahead["B"]!.push(n))];
    await Promise.all(b);
    expect((await settled).map((r) => (r.status === "rejected" ? (r.reason as { code: string }).code : "ok"))).toEqual(["ok", "ok", "ok", "ok", "BUSY", "BUSY"]);
    expect(ahead).toEqual({ A: [1, 2, 3], B: [0, 1] });
    expect(turns).toHaveLength(6);
  });
  it("goes on after work that failed", async () => {
    const limiter = new Limiter(1, 5);
    const bad = limiter.run(async () => { throw new Error("no"); }, undefined, "A");
    const good = limiter.run(async () => "yes", undefined, "B");
    await expect(bad).rejects.toThrow("no");
    expect(await good).toBe("yes");
    expect(limiter.stats).toMatchObject({ active: 0, queued: 0 });
  });
});

describe("counting work", () => {
  const setup = (most: number) => {
    const quota = new Counter({ questions: most, extractions: most });
    return { quota, queue: new ModelQueue(new Limiter(1, 100), { id: "A", quota }) };
  };

  it("lets exactly as many through as the limit says, also all at once", async () => {
    const { quota, queue } = setup(5);
    const all = await Promise.allSettled(Array.from({ length: 12 }, () => queue.run("questions", async () => ({ status: "answered" }))));
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    expect(quota.used.questions).toBe(5);
  });
  it("doesn't count what came to nothing", async () => {
    const { quota, queue } = setup(5);
    await expect(queue.run("questions", async () => { throw new Error("x"); })).rejects.toThrow("x");
    for (const nothing of [{ status: "error" }, { error: { code: "X" } }, null, undefined]) await queue.run("questions", async () => nothing);
    expect(quota.used.questions).toBe(0);
    for (const something of [{ status: "insufficient_context" }, { error: null }]) await queue.run("questions", async () => something);
    expect(quota.used.questions).toBe(2);
  });
  it("takes a batch whole or not at all, and gives back what failed or wasn't started", async () => {
    const { quota, queue } = setup(5);
    await expect(queue.several("extractions", 6)).rejects.toMatchObject({ code: "LIMIT_REACHED" });
    const work = await queue.several("extractions", 4);
    expect(quota.used.extractions).toBe(4);
    await work.run(async () => ({ status: "ok" }));
    await work.run(async () => ({ status: "error" }));
    await work.end();
    expect(quota.used.extractions).toBe(1);
  });
  it("counts nothing in a server for one organisation", async () => {
    expect(await new ModelQueue(new Limiter(1, 1)).run("questions", async () => ({ n: 1 }))).toEqual({ n: 1 });
  });

  it("ends a register run at the limit, instead of failing every document that is left", async () => {
    const { queue } = setup(2);
    const read: string[] = [];
    const service = {
      obligations: async () => ["a", "b", "c", "d", "e"].map((source) => ({ source })),
      readObligations: async (source: string) => (read.push(source), { source, error: null }),
    };
    const run = new RegisterRun(service as unknown as KnowledgeService, (fn) => queue.run("extractions", fn));
    await run.start(["a", "b", "c", "d", "e"], { userId: "u", role: "admin" });
    while (run.active) await sleep(2);
    expect(read).toEqual(["a", "b"]);
    expect(run.state).toMatchObject({ status: "stopped", done: 2, failures: [{ source: "c", message: "limit of extractions" }] });
  });
});

describe("counting what the model costs", () => {
  const pricing = { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: undefined, cacheWritePerMTok: 5, embeddingPerMTok: 1 };
  const schema = z.object({ a: z.string() });
  const embedder = { id: "e", defaultMinScore: 0, embed: async (t: string[]) => ({ vectors: t.map(() => [1]), tokens: 1000 }) };
  const request = { system: "s", messages: [{ role: "user" as const, content: "x".repeat(400) }], schema, purpose: "qa.answer" };
  const setup = (outputs: unknown[], most?: number) => {
    const quota = new Counter(most === undefined ? {} : { spend_micro_usd: most });
    const fake = new FakeLlm(outputs);
    return { quota, fake, ...countSpending({ llm: fake, embedder: embedder as never }, quota, pricing, 1000) };
  };

  it("adds what a call cost, no more", async () => {
    const { llm, quota, embedder: e } = setup([{ a: "b" }]);
    await llm.generate(request as never);
    expect(quota.used.spend_micro_usd).toBe(100 * 4 + 20 * 20);
    await e.embed(["x"], "document" as never);
    expect(quota.used.spend_micro_usd).toBe(100 * 4 + 20 * 20 + 1000);
  });
  it("doesn't start a call that could go over the limit, also when several come at once", async () => {
    const one = 1000 * 20 + 5 * 400; // at most, with the whole length for the answer
    const { llm, fake, quota } = setup(Array(10).fill({ a: "b" }), one * 2);
    const all = await Promise.allSettled(Array.from({ length: 6 }, () => llm.generate(request as never)));
    expect(all.filter((r) => r.status === "rejected").length).toBeGreaterThanOrEqual(4);
    expect(fake.requests.length).toBeLessThanOrEqual(2);
    expect(quota.used.spend_micro_usd).toBe(fake.requests.length * 800);
  });
  it("counts an answer that was cut off, and nothing for a call that didn't get through", async () => {
    const { llm, quota } = setup([new AppError("TRUNCATED" as never, "cut", { details: { usage: { ...emptyUsage(), outputTokens: 50 } } } as never), new Error("no connection")]);
    await expect(llm.generate(request as never)).rejects.toThrow("cut");
    expect(quota.used.spend_micro_usd).toBe(1000);
    await expect(llm.generate(request as never)).rejects.toThrow("no connection");
    expect(quota.used.spend_micro_usd).toBe(1000);
  });
});

describe("the settings", () => {
  it("have limits without being set, and can be changed or left out", () => {
    expect(limitDefaults({})).toEqual({ documents: 1000, stored_bytes: 5000 * 1024 * 1024, questions: 5000, extractions: 2000 });
    expect(limitDefaults({ ORG_MAX_DOCUMENTS: "none", ORG_MAX_QUESTIONS_PER_MONTH: "0", ORG_MAX_SPEND_USD_PER_MONTH: "12.5" })).toMatchObject({ questions: 0, spend_micro_usd: 12_500_000 });
    expect(limitDefaults({ ORG_MAX_DOCUMENTS: "none" })).not.toHaveProperty("documents");
    for (const bad of ["-1", "many", "1e12"]) expect(() => limitDefaults({ ORG_MAX_DOCUMENTS: bad }), bad).toThrow(/ORG_MAX_DOCUMENTS/);
  });
  it("don't take a limit for spending that nothing would be counted for", () => {
    expect(() => workspacesConfig({ LLM_PROVIDER: "ollama", OLLAMA_MODEL: "m", EMBEDDING_PROVIDER: "local", MASTER_KEY_FILE: "/nowhere/master.key", ORG_MAX_SPEND_USD_PER_MONTH: "5" })).toThrow(/PRICE_INPUT_PER_MTOK/);
  });
});
