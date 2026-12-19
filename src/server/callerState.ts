/**
 * State a server keeps for one caller across requests, for clients on the 2026-07-28 protocol revision.
 *
 * A 2025-era client opens a session and the server built for it keeps its state (the task the knowledge
 * filter was told about, the write previews waiting for apply) until the session ends. A 2026-era client
 * has no session: every request is served by a fresh server. Those servers find the caller's state here,
 * keyed by the digest of the API key the caller presented, so it lasts as long as the caller keeps
 * using it. Two agents that share one key share one state.
 *
 * Bounded on both sides: an entry unused for `idleMs` is dropped, and past `maxEntries` the least
 * recently used one goes. Nothing is written anywhere; a restart forgets every entry.
 */
export class CallerStateStore<T> {
  private readonly entries = new Map<string, { state: T; lastUsed: number }>();

  constructor(
    private readonly create: () => T,
    private readonly idleMs = 30 * 60 * 1000,
    private readonly maxEntries = 1_000
  ) {}

  /** The state of `callerKey`, created on first use; each call counts as a use. */
  get(callerKey: string): T {
    const now = Date.now();
    this.dropIdle(now);
    const existing = this.entries.get(callerKey);
    if (existing) {
      // Re-inserted, so the map stays in least recently used order.
      this.entries.delete(callerKey);
      existing.lastUsed = now;
      this.entries.set(callerKey, existing);
      return existing.state;
    }
    const state = this.create();
    this.entries.set(callerKey, { state, lastUsed: now });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
    return state;
  }

  /** How many callers have state; for tests and status. */
  get size(): number {
    this.dropIdle(Date.now());
    return this.entries.size;
  }

  private dropIdle(now: number): void {
    // Oldest first: stop at the first entry that is still in use.
    for (const [key, entry] of this.entries) {
      if (now - entry.lastUsed <= this.idleMs) break;
      this.entries.delete(key);
    }
  }
}
