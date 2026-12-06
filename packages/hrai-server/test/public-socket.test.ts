/**
 * The socket as a public instance serves it: a trusted origin only, no model unless the
 * operator allows its provider, and only a parent manages provider credentials.
 */
import {mkdtempSync, rmSync} from "node:fs";
import type {Server} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {io, type Socket} from "socket.io-client";
import {afterAll, afterEach, beforeAll, describe, expect, it} from "vitest";
import {resetRuntimes} from "../src/pi-runtime.ts";
import {startServer} from "../src/server.ts";
import {HraiStore} from "../src/store.ts";
import {startStubProvider, type StubProvider} from "./helpers/stub-provider.ts";

const PORT = 8711;
const ORIGIN = "https://hrai.example.cz";
const PREVIOUS_ENV = {...process.env};

let server: Server | undefined;
let dataDir: string;
let stub: StubProvider;
let childCookie: string;
let parentCookie: string;
const sockets: Socket[] = [];

function connect(cookie: string, origin: string | null = ORIGIN): Socket {
    const socket = io(`http://localhost:${PORT}/hrai`, {
        transports: ["websocket"],
        reconnection: false,
        extraHeaders: {Cookie: cookie, ...(origin ? {Origin: origin} : {})},
    });
    sockets.push(socket);
    return socket;
}

function connected(socket: Socket): Promise<void> {
    return new Promise((resolve, reject) => {
        socket.on("connect", resolve);
        socket.on("connect_error", reject);
    });
}

function nextEvent<T>(socket: Socket, event: string): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${event} within 5s`)), 5_000);
        socket.once(event, (payload: T) => {
            clearTimeout(timer);
            resolve(payload);
        });
    });
}

beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "hrai-public-socket-"));
    stub = await startStubProvider();
    Object.assign(process.env, {
        HRAI_DATA_DIR: dataDir,
        HRAI_PUBLIC: "1",
        HRAI_ALLOWED_ORIGINS: ORIGIN,
        HRAI_CREDENTIAL_KEY: Buffer.alloc(32, 7).toString("base64"),
        HRAI_OLLAMA_HOST: stub.baseUrl,
        HRAI_OLLAMA_MODELS: "stub",
        HRAI_PI_MODEL: "ollama/stub",
    });
    resetRuntimes();
    const store = new HraiStore(dataDir);
    await store.load();
    const child = await store.createUser("kid", "correct horse", "Kid", undefined, await store.createInvite({role: "child"}));
    const parent = await store.createUser("mum", "correct horse", "Mum", undefined, await store.createInvite({role: "parent"}));
    childCookie = `__Host-hrai_session=${child.sessionToken}`;
    parentCookie = `__Host-hrai_session=${parent.sessionToken}`;
    server = startServer(PORT, {
        store,
        speechToText: {isAvailable: () => Promise.resolve(false), transcribe: () => Promise.resolve({text: ""})},
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
});

afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
    delete process.env.HRAI_AI_PROVIDERS;
});

afterAll(async () => {
    server?.close();
    await stub.close();
    process.env = PREVIOUS_ENV;
    resetRuntimes();
    rmSync(dataDir, {recursive: true, force: true});
});

describe("public socket", () => {
    it("refuses a socket from an untrusted origin", async () => {
        await expect(connected(connect(childCookie, "https://hry.example.cz"))).rejects.toThrow();
    });

    it("refuses a socket with no origin at all", async () => {
        await expect(connected(connect(childCookie, null))).rejects.toThrow();
    });

    it("tells the child the assistant is off instead of calling a model", async () => {
        const socket = connect(childCookie);
        await connected(socket);
        const requestsBefore = stub.requests.length;
        const token = nextEvent<{delta: string}>(socket, "token");
        socket.emit("ask", {text: "Jak udělám, aby kočka skákala?"});
        expect((await token).delta).toMatch(/vypnut/);
        expect(stub.requests.length).toBe(requestsBefore);
    });

    it("does not let a child log in to a provider", async () => {
        process.env.HRAI_AI_PROVIDERS = "openrouter";
        const socket = connect(childCookie);
        await connected(socket);
        const done = nextEvent<{ok: boolean; error: string}>(socket, "provider:login:done");
        socket.emit("provider:login", {providerId: "openrouter", type: "api_key"});
        expect(await done).toMatchObject({ok: false, error: "parent required"});
    });

    it("does not let a parent log in to a provider the instance does not allow", async () => {
        process.env.HRAI_AI_PROVIDERS = "openrouter";
        const socket = connect(parentCookie);
        await connected(socket);
        const done = nextEvent<{ok: boolean; error: string}>(socket, "provider:login:done");
        socket.emit("provider:login", {providerId: "openai", type: "api_key"});
        expect(await done).toMatchObject({ok: false, error: "provider not allowed"});
    });

    it("does not let a parent use a subscription login on a public instance", async () => {
        process.env.HRAI_AI_PROVIDERS = "openai-codex";
        const socket = connect(parentCookie);
        await connected(socket);
        const done = nextEvent<{ok: boolean; error: string}>(socket, "provider:login:done");
        socket.emit("provider:login", {providerId: "openai-codex", type: "oauth"});
        expect(await done).toMatchObject({ok: false, error: "provider not allowed"});
    });

    it("lets a parent start a key login for an allowed provider", async () => {
        process.env.HRAI_AI_PROVIDERS = "openrouter";
        const socket = connect(parentCookie);
        await connected(socket);
        const prompt = nextEvent<{providerId: string}>(socket, "provider:login:prompt");
        socket.emit("provider:login", {providerId: "openrouter", type: "api_key"});
        expect((await prompt).providerId).toBe("openrouter");
        socket.emit("provider:login:cancel");
    });

    it("answers through an allowed local provider", async () => {
        process.env.HRAI_AI_PROVIDERS = "ollama";
        stub.replies.splice(0, stub.replies.length, {
            toolCall: {name: "tell_child", arguments: {text: "Co by mělo kočku spustit?", blocks: []}},
        }, {text: ""});
        const socket = connect(childCookie);
        await connected(socket);
        const token = nextEvent<{delta: string}>(socket, "token");
        socket.emit("ask", {text: "Jak udělám, aby kočka skákala?"});
        expect((await token).delta).not.toMatch(/vypnut/);
        expect(stub.requests.length).toBeGreaterThan(0);
    });
});
