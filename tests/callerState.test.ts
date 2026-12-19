import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallerStateStore } from '../src/server/callerState.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('caller state for 2026-era requests', () => {
  it('gives every request of one caller the same state and other callers their own', () => {
    const store = new CallerStateStore(() => ({ calls: 0 }));
    store.get('a').calls++;
    store.get('a').calls++;
    store.get('b').calls++;
    expect(store.get('a').calls).toBe(2);
    expect(store.get('b').calls).toBe(1);
    expect(store.size).toBe(2);
  });

  it('forgets a caller once it has been idle too long, but not while it keeps calling', () => {
    vi.useFakeTimers();
    const store = new CallerStateStore(() => ({ calls: 0 }), 1_000);
    store.get('busy').calls++;
    store.get('idle').calls++;
    vi.advanceTimersByTime(800);
    store.get('busy').calls++;
    vi.advanceTimersByTime(800);
    expect(store.get('busy').calls).toBe(2);
    expect(store.get('idle').calls).toBe(0);
  });

  it('drops the least recently used caller past the cap', () => {
    const store = new CallerStateStore(() => ({ calls: 0 }), 60_000, 2);
    store.get('first').calls++;
    store.get('second').calls++;
    store.get('first').calls++;
    store.get('third').calls++;
    expect(store.size).toBe(2);
    expect(store.get('first').calls).toBe(2);
    expect(store.get('second').calls).toBe(0);
  });
});
