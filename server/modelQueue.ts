/** Where everything in a workspace that needs the model goes through: within the organisation's limits, and in its turn. */
import type { Counted, Quota } from "../src/tenancy/limits";
import type { Limiter } from "./limiter";

type Work = Exclude<Counted, "spend_micro_usd">;

/** Nothing came of it: an error in the result, or no result. It doesn't count. */
const failed = (result: unknown) => {
  const r = result as { status?: unknown; error?: unknown } | null | undefined;
  return !r || r.status === "error" || Boolean(r.error);
};

export class ModelQueue {
  constructor(
    private readonly limiter: Limiter,
    /** Only in a server for several organisations. */
    private readonly org?: { id: string; quota: Quota },
  ) {}

  /** Counted before it waits, so a limit that is reached is said at once and not at the end of the queue. */
  async run<T>(what: Work, fn: () => Promise<T>, onQueued?: (ahead: number) => void): Promise<T> {
    const work = await this.several(what, 1);
    try {
      return await work.run(fn, onQueued);
    } finally {
      await work.end();
    }
  }

  /** `count` pieces of work, all within the limit or none. They still wait their turn one by one. Always `end()` it. */
  async several(what: Work, count: number) {
    const held = await this.org?.quota.reserve(what, count);
    let left = count;
    return {
      run: async <T>(fn: () => Promise<T>, onQueued?: (ahead: number) => void): Promise<T> => {
        const result = await this.limiter.run(fn, onQueued, this.org?.id);
        if (!failed(result)) left -= 1;
        return result;
      },
      end: async () => held?.giveBack(left),
    };
  }
}
