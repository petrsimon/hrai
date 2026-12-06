import {describe, expect, it} from "vitest";
import {RateLimiter} from "../src/rate-limit.ts";

describe("rate limiter", () => {
    it("allows a burst up to the limit, then refuses until the window has passed", () => {
        let now = 1_000;
        const limiter = new RateLimiter({limit: 3, windowMs: 60_000, now: () => now});
        expect([1, 2, 3].map(() => limiter.take("ip:1").allowed)).toEqual([true, true, true]);
        const refused = limiter.take("ip:1");
        expect(refused.allowed).toBe(false);
        expect(refused.retryAfterSeconds).toBe(60);
        now += 30_000;
        expect(limiter.take("ip:1").retryAfterSeconds).toBe(30);
        now += 30_000;
        expect(limiter.take("ip:1").allowed).toBe(true);
    });

    it("counts each key apart", () => {
        const limiter = new RateLimiter({limit: 1, windowMs: 60_000});
        expect(limiter.take("a").allowed).toBe(true);
        expect(limiter.take("b").allowed).toBe(true);
        expect(limiter.take("a").allowed).toBe(false);
    });

    it("forgets keys whose window has passed, so memory stays bounded", () => {
        let now = 0;
        const limiter = new RateLimiter({limit: 1, windowMs: 1_000, now: () => now});
        for (let index = 0; index < 100; index += 1) limiter.take(`k${index}`);
        expect(limiter.size).toBe(100);
        now = 2_000;
        limiter.take("fresh");
        expect(limiter.size).toBe(1);
    });

    it("clears a key, as after a successful login", () => {
        const limiter = new RateLimiter({limit: 1, windowMs: 60_000});
        limiter.take("user:ema");
        limiter.reset("user:ema");
        expect(limiter.take("user:ema").allowed).toBe(true);
    });
});
