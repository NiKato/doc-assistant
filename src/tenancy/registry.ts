/**
 * The workspaces that are open. Each is opened once, on its first request, and shared by the requests after it. Over
 * the limit, the one unused for longest is closed, but never one with a request or a job in progress: a second copy
 * opened meanwhile would write over the first one's files.
 */
import type { WorkspaceRef } from "./context";

interface Slot<T> {
  opening: Promise<T>;
  workspace?: T;
  users: number;
}

export class WorkspaceRegistry<T> {
  /** Least recently used first: a Map keeps insertion order. */
  private readonly slots = new Map<string, Slot<T>>();

  constructor(
    private readonly open: (ref: WorkspaceRef) => T | Promise<T>,
    private readonly opts: { max: number; busy?: (workspace: T) => boolean },
  ) {}

  get size(): number {
    return this.slots.size;
  }

  async use<R>(ref: WorkspaceRef, work: (workspace: T) => R | Promise<R>): Promise<R> {
    const key = JSON.stringify([ref.orgId, ref.workspaceId]);
    const slot: Slot<T> = this.slots.get(key) ?? { opening: Promise.resolve().then(() => this.open(ref)), users: 0 };
    this.slots.delete(key);
    this.slots.set(key, slot);
    slot.users += 1;
    try {
      try {
        slot.workspace = await slot.opening;
      } catch (err) {
        if (this.slots.get(key) === slot) this.slots.delete(key); // the next request tries again
        throw err;
      }
      return await work(slot.workspace);
    } finally {
      slot.users -= 1;
      this.closeUnused();
    }
  }

  private closeUnused() {
    for (const [key, slot] of this.slots) {
      if (this.slots.size <= this.opts.max) return;
      if (slot.users === 0 && !(slot.workspace && this.opts.busy?.(slot.workspace))) this.slots.delete(key);
    }
  }
}
