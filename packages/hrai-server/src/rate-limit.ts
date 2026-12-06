/**
 * Fixed-window request counting, in memory.
 *
 * One server process serves one instance, so counters need no shared store; a restart forgets
 * them, which costs an attacker nothing they could not get by waiting out a window.
 */

export interface RateLimiterOptions {
    /** Requests allowed per key in one window. */
    limit: number;
    windowMs: number;
    /** Clock, for tests. */
    now?: () => number;
}

export interface RateDecision {
    allowed: boolean;
    /** Seconds until the key's window ends; 0 when allowed. */
    retryAfterSeconds: number;
}

export class RateLimiter {
    private readonly windows = new Map<string, {startedAt: number; count: number}>();
    private readonly limit: number;
    private readonly windowMs: number;
    private readonly now: () => number;
    private lastSweep = 0;

    constructor(options: RateLimiterOptions) {
        this.limit = options.limit;
        this.windowMs = options.windowMs;
        this.now = options.now ?? Date.now;
    }

    /**
     * Keys currently counted.
     * @returns How many keys hold a window.
     */
    get size(): number {
        return this.windows.size;
    }

    /**
     * Counts one request against a key.
     * @param key Who is asking: an address, a username, or both.
     * @returns Whether the request may proceed.
     */
    take(key: string): RateDecision {
        const now = this.now();
        this.sweep(now);
        let window = this.windows.get(key);
        if (!window || now - window.startedAt >= this.windowMs) {
            window = {startedAt: now, count: 0};
            this.windows.set(key, window);
        }
        window.count += 1;
        if (window.count <= this.limit) return {allowed: true, retryAfterSeconds: 0};
        return {allowed: false, retryAfterSeconds: Math.ceil((window.startedAt + this.windowMs - now) / 1000)};
    }

    /**
     * Forgets a key's count.
     * @param key The key to clear.
     */
    reset(key: string): void {
        this.windows.delete(key);
    }

    private sweep(now: number): void {
        if (now - this.lastSweep < this.windowMs) return;
        this.lastSweep = now;
        for (const [key, window] of this.windows) {
            if (now - window.startedAt >= this.windowMs) this.windows.delete(key);
        }
    }
}
