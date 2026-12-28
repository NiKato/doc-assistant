import { HttpError } from "./http";

/** Caps concurrent model work and the queue in front of it. Overflow fails fast instead of piling up timeouts. */
export class Limiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(
    private readonly concurrency: number,
    private readonly maxQueue: number,
  ) {}

  get stats() {
    return { active: this.active, queued: this.waiting.length, concurrency: this.concurrency, maxQueue: this.maxQueue };
  }

  /** `onQueued` hears how many requests are ahead, if this one has to wait. */
  async run<T>(fn: () => Promise<T>, onQueued?: (ahead: number) => void): Promise<T> {
    if (this.active >= this.concurrency) {
      if (this.waiting.length >= this.maxQueue) {
        throw new HttpError(503, "BUSY", "The model is busy; try again shortly.", { "retry-after": "10" });
      }
      onQueued?.(this.active + this.waiting.length);
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // hand the slot over directly
      else this.active -= 1;
    }
  }
}
