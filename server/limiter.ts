import { HttpError } from "./http";

/**
 * Caps concurrent model work and the queue in front of it. Overflow fails fast instead of piling up timeouts.
 *
 * With several organisations each has a queue of its own, and they take turns: however much one sends, another one's
 * request is next after at most one of each organisation waiting before it. Nobody fills another one's queue, or hears
 * how long it is. A server for one organisation has one queue, first come, first served.
 */
export class Limiter {
  private active = 0;
  private readonly activeOf = new Map<string, number>();
  /** Whose turn it is: the first one. Who has had a turn and still waits goes to the end. */
  private readonly waiting = new Map<string, (() => void)[]>();

  /** `maxQueue`: how many may wait, for each organisation. */
  constructor(
    private readonly concurrency: number,
    private readonly maxQueue: number,
  ) {}

  get stats() {
    const queued = [...this.waiting.values()].reduce((n, q) => n + q.length, 0);
    return { active: this.active, queued, concurrency: this.concurrency, maxQueue: this.maxQueue };
  }

  /** `onQueued` hears how many requests of the same organisation are ahead, if this one has to wait. */
  async run<T>(fn: () => Promise<T>, onQueued?: (ahead: number) => void, org = ""): Promise<T> {
    if (this.active >= this.concurrency) {
      const queue = this.waiting.get(org) ?? [];
      if (queue.length >= this.maxQueue) {
        throw new HttpError(503, "BUSY", "The model is busy; try again shortly.", { "retry-after": "10" });
      }
      onQueued?.((this.activeOf.get(org) ?? 0) + queue.length);
      await new Promise<void>((resolve) => {
        queue.push(resolve);
        this.waiting.set(org, queue);
      });
    } else {
      this.active += 1;
      this.count(org, 1);
    }
    try {
      return await fn();
    } finally {
      this.count(org, -1);
      this.next();
    }
  }

  private count(org: string, by: 1 | -1) {
    const n = (this.activeOf.get(org) ?? 0) + by;
    if (n) this.activeOf.set(org, n);
    else this.activeOf.delete(org);
  }

  /** Hands the slot over directly, so that nobody who comes at this moment gets in between. */
  private next() {
    const [turn] = this.waiting;
    if (!turn) {
      this.active -= 1;
      return;
    }
    const [org, queue] = turn;
    this.waiting.delete(org);
    const start = queue.shift()!;
    if (queue.length) this.waiting.set(org, queue);
    this.count(org, 1);
    start();
  }
}
