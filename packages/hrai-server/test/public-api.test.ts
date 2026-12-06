/**
 * The API as a public instance serves it: invite-only registration, a `__Host-` cookie, origin
 * checks on every mutating request, and rate-limited sign-in.
 */
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleApiRequest } from "../src/api.ts";
import { HraiStore } from "../src/store.ts";

vi.mock("../src/model-catalog.ts", () => ({
    listProviders: vi.fn(() => Promise.resolve({ default: null, providers: [] })),
}));

vi.mock("../src/pi-runtime.ts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/pi-runtime.ts")>()),
    runtimeFor: vi.fn(() => Promise.resolve({})),
}));

const ORIGIN = "https://hrai.example.cz";
const PREVIOUS_ENV = { ...process.env };

let directory: string;
let server: Server;
let baseUrl: string;
let store: HraiStore;

async function api(path: string, init: { method?: string; body?: unknown; cookie?: string; origin?: string | null } = {}): Promise<Response> {
    const origin = init.origin === undefined ? ORIGIN : init.origin;
    return fetch(`${baseUrl}${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: {
            "Content-Type": "application/json",
            ...(origin ? { Origin: origin } : {}),
            ...(init.cookie ? { Cookie: init.cookie } : {}),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
}

function sessionCookie(response: Response): string {
    return response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
}

beforeAll(async () => {
    process.env.HRAI_PUBLIC = "1";
    process.env.HRAI_PASSWORD_LOGIN = "on";
    process.env.HRAI_ALLOWED_ORIGINS = ORIGIN;
    directory = await mkdtemp(join(tmpdir(), "hrai-public-api-"));
    store = new HraiStore(directory);
    await store.load();
    server = createServer((request, response) => void handleApiRequest(request, response, store));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
    process.env = PREVIOUS_ENV;
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
});

describe("registration on a public instance", () => {
    it("refuses a stranger without an invite", async () => {
        const response = await api("/api/auth/register", { body: { username: "stranger", password: "dlouhéheslo" } });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "invite_required" });
    });

    it("refuses a made-up invite", async () => {
        const response = await api("/api/auth/register", {
            body: { username: "stranger", password: "dlouhéheslo", invite: "made-up" },
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "invalid_invite" });
    });

    it("accepts an invite once, with a __Host- cookie that is always Secure", async () => {
        const invite = await store.createInvite({ role: "child" });
        const response = await api("/api/auth/register", {
            body: { username: "ema", password: "dlouhéheslo", invite },
        });
        expect(response.status).toBe(201);
        const header = response.headers.get("set-cookie") ?? "";
        expect(header).toMatch(/^__Host-hrai_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
        expect(header).not.toMatch(/Domain=/i);
        expect(await response.json()).toMatchObject({ username: "ema", role: "child" });

        const me = await api("/api/auth/me", { cookie: sessionCookie(response) });
        expect(await me.json()).toMatchObject({ username: "ema" });

        const again = await api("/api/auth/register", {
            body: { username: "ema2", password: "dlouhéheslo", invite },
        });
        expect(again.status).toBe(403);
        expect(await again.json()).toEqual({ error: "invalid_invite" });
    });

    it("gives the invited profile the role the invite carries", async () => {
        const invite = await store.createInvite({ role: "parent" });
        const response = await api("/api/auth/register", {
            body: { username: "maminka", password: "dlouhéheslo", invite },
        });
        expect(await response.json()).toMatchObject({ username: "maminka", role: "parent" });
    });

    it("does not accept the local cookie name", async () => {
        const login = await api("/api/auth/login", { body: { username: "ema", password: "dlouhéheslo" } });
        const token = sessionCookie(login).split("=")[1] ?? "";
        const me = await api("/api/auth/me", { cookie: `hrai_session=${token}` });
        expect(await me.json()).toBeNull();
    });

    it("refuses every registration when registration is closed", async () => {
        process.env.HRAI_REGISTRATION = "closed";
        try {
            const invite = await store.createInvite({ role: "child" });
            const response = await api("/api/auth/register", {
                body: { username: "closed", password: "dlouhéheslo", invite },
            });
            expect(response.status).toBe(403);
            expect(await response.json()).toEqual({ error: "registration_closed" });
        } finally {
            delete process.env.HRAI_REGISTRATION;
        }
    });
});

describe("password sign-in turned off", () => {
    it("refuses every password route and says so in the options", async () => {
        process.env.HRAI_PASSWORD_LOGIN = "off";
        try {
            for (const path of ["/api/auth/register", "/api/auth/login", "/api/auth/forgot", "/api/auth/reset"]) {
                const response = await api(path, { body: { username: "ema", password: "dlouhéheslo", identifier: "ema", token: "x" } });
                expect(response.status).toBe(403);
                expect(await response.json()).toEqual({ error: "password_login_disabled" });
            }
            expect(await (await api("/api/auth/options")).json()).toMatchObject({ passwordLogin: false });
        } finally {
            process.env.HRAI_PASSWORD_LOGIN = "on";
        }
    });
});

describe("origins on a public instance", () => {
    it("refuses a mutating request without an Origin", async () => {
        const response = await api("/api/auth/login", { body: { username: "ema", password: "dlouhéheslo" }, origin: null });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "origin_not_allowed" });
    });

    it("refuses a mutating request from a sibling subdomain", async () => {
        const login = await api("/api/auth/login", { body: { username: "ema", password: "dlouhéheslo" } });
        const response = await api("/api/projects", {
            body: { state: "{}" },
            cookie: sessionCookie(login),
            origin: "https://hry.example.cz",
        });
        expect(response.status).toBe(403);
    });

    it("still answers a plain read without an Origin", async () => {
        const response = await api("/api/auth/me", { origin: null });
        expect(response.status).toBe(200);
    });
});

describe("rate limiting on a public instance", () => {
    it("stops guessing one profile's password, even with the right one", async () => {
        const invite = await store.createInvite({ role: "child" });
        await api("/api/auth/register", { body: { username: "honza", password: "spravneheslo", invite } });
        let last: Response | undefined;
        for (let attempt = 0; attempt < 10; attempt += 1) {
            last = await api("/api/auth/login", { body: { username: "honza", password: "spatneheslo" } });
            expect(last.status).toBe(401);
        }
        const blocked = await api("/api/auth/login", { body: { username: "honza", password: "spravneheslo" } });
        expect(blocked.status).toBe(429);
        expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
        expect(await blocked.json()).toEqual({ error: "too_many_attempts" });
    });

    it("does not let one profile's lockout block another", async () => {
        const response = await api("/api/auth/login", { body: { username: "ema", password: "dlouhéheslo" } });
        expect(response.status).toBe(200);
    });
});

describe("anonymous endpoints on a public instance", () => {
    it("requires a profile to import a Scratch project", async () => {
        const response = await api("/api/scratch/projects/65347738");
        expect(response.status).toBe(401);
    });
});

describe("models on a public instance", () => {
    it("refuses a model whose provider the instance does not allow", async () => {
        const login = await api("/api/auth/login", { body: { username: "ema", password: "dlouhéheslo" } });
        const response = await api("/api/profile/assistant", {
            method: "PUT",
            cookie: sessionCookie(login),
            body: {
                assistantName: "Sova", persona: "socratic", verbosity: "balanced", language: "cs",
                encouragement: false, model: "openai-codex/gpt-5.6-luna",
            },
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "provider_not_allowed" });
    });
});
