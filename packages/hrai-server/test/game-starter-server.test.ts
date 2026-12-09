import type {Server as HttpServer} from "node:http";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {io, type Socket} from "socket.io-client";
import {afterAll, beforeAll, describe, expect, it, vi} from "vitest";
import type {DelegateReply, DelegateRequest} from "../src/delegate.ts";
import type {GamePlan} from "../src/game-plan.ts";
import {createGameStarter, type GameStarter} from "../src/game-starter.ts";
import {deploymentPolicy} from "../src/public-mode.ts";
import {startServer} from "../src/server.ts";
import {HraiStore} from "../src/store.ts";
import {startStubProvider, type StubProvider, type StubReply} from "./helpers/stub-provider.ts";

const PORT = 8704;
const PLAN: GamePlan = {
    title: "Dračí hra",
    originalGoal: "Drak hledá poklad.",
    coreLoop: "Pohybuj drakem k pokladu.",
    milestones: [{
        id: "milestone-1",
        title: "Stěny",
        outcome: "Stěny zastaví draka.",
        why: "Stěny tvoří bludiště.",
        concept: "podmínky",
        doneWhen: "Drak neprojde stěnou.",
        assessment: {allOf: [{kind: "projectContains", opcodes: ["sensing_touchingcolor"]}]},
    }, {
        id: "milestone-2",
        title: "Ovládání",
        outcome: "Drak reaguje na klávesy.",
        why: "Hráč musí draka řídit.",
        concept: "události",
        doneWhen: "Klávesa posune drakem.",
        assessment: {allOf: [{kind: "scriptContains", opcodes: ["event_whenkeypressed", "motion_changexby"], minimum: 1}]},
    }, {
        id: "milestone-3",
        title: "Zvuk",
        outcome: "Hra zahraje zvuk.",
        why: "Zvuk oznámí úspěch.",
        concept: "zvuk",
        doneWhen: "Zazní zvuk.",
        assessment: {allOf: [{kind: "projectContains", opcodes: ["sound_playuntildone"]}]},
    }],
};

const BUILT: GameStarter = {
    targets: [
        {isStage: true, name: "Stage", blocks: {}},
        {
            isStage: false,
            name: "Postavený drak",
            blocks: {
                flag: {
                    id: "flag", opcode: "event_whenflagclicked", next: "say", parent: null,
                    inputs: {}, fields: {}, topLevel: true, shadow: false, x: 20, y: 20,
                },
                say: {
                    id: "say", opcode: "looks_say", next: null, parent: "flag",
                    inputs: {MESSAGE: [1, [10, "Ahoj"]]}, fields: {}, topLevel: false, shadow: false,
                },
            },
        },
    ],
    monitors: [],
};

let nextDelegate: (request: DelegateRequest) => Promise<DelegateReply> = () => Promise.resolve({result: BUILT});
const delegator = vi.fn((request: DelegateRequest) => nextDelegate(request));
const gamePlanner = vi.fn().mockResolvedValue(PLAN);
let server: HttpServer | undefined;
let dataDir: string;
let cookie: string;
let stub: StubProvider;

async function connect(): Promise<Socket> {
    const socket = io(`http://localhost:${PORT}/hrai`, {transports: ["websocket"], extraHeaders: {Cookie: cookie}});
    await new Promise<void>((resolve, reject) => {
        socket.on("connect", resolve);
        socket.on("connect_error", reject);
    });
    return socket;
}

async function acceptPlan(socket: Socket): Promise<{plan: GamePlan; starter: GameStarter}> {
    const proposed = new Promise((resolve) => socket.once("gamePlanProposed", resolve));
    socket.emit("gamePlan", {text: "Drak hledá poklad."});
    await proposed;
    const playtest = new Promise<{plan: GamePlan; starter: GameStarter}>((resolve) => socket.once("gamePlaytest", resolve));
    socket.emit("gamePlanAccept");
    return playtest;
}

beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "hrai-game-starter-server-"));
    process.env.HRAI_DATA_DIR = dataDir;
    stub = await startStubProvider();
    process.env.HRAI_OLLAMA_HOST = stub.baseUrl;
    process.env.HRAI_OLLAMA_MODELS = "stub";
    process.env.HRAI_PI_MODEL = "ollama/stub";
    const store = new HraiStore(dataDir);
    await store.load();
    const child = await store.createUser("kid", "correct horse", "Kid");
    cookie = `${deploymentPolicy().sessionCookie}=${child.sessionToken}`;
    server = startServer(PORT, {
        gamePlanner,
        delegator,
        store,
        speechToText: {
            isAvailable: () => Promise.resolve(false),
            transcribe: () => Promise.resolve({text: ""}),
        },
    });
});

afterAll(async () => {
    server?.close();
    await stub.close();
    for (const key of ["HRAI_DATA_DIR", "HRAI_OLLAMA_HOST", "HRAI_OLLAMA_MODELS", "HRAI_PI_MODEL"]) delete process.env[key];
    rmSync(dataDir, {recursive: true, force: true});
});

/**
 * Scripts the tutor's build turn: one `delegate_task` call per brief, then the end of the review.
 * @param briefs What the tutor asks the delegate for, in order.
 */
function tutorDelegates(...briefs: string[]): void {
    const replies: StubReply[] = [
        ...briefs.map((brief) => ({toolCall: {name: "delegate_task", arguments: {kind: "game_starter", brief}}})),
        {text: "Prototyp odpovídá plánu."},
    ];
    stub.replies.splice(0, stub.replies.length, ...replies);
}

describe("tutor-delegated game starter", () => {
    it("installs the prototype the tutor delegated and reviewed", async () => {
        tutorDelegates("Drak v bludišti");
        nextDelegate = () => Promise.resolve({result: BUILT, continuation: "job-1"});
        const socket = await connect();
        try {
            const requests = stub.requests.length;
            const playtest = await acceptPlan(socket);
            expect(delegator).toHaveBeenLastCalledWith({kind: "game_starter", brief: "Drak v bludišti", plan: PLAN}, expect.anything());
            expect(playtest.plan).toEqual(PLAN);
            expect(playtest.starter).toEqual(BUILT);
            const review = JSON.stringify(stub.requests.at(-1));
            expect(stub.requests.length).toBeGreaterThan(requests);
            expect(review).toContain("prošel kontrolou");
            expect(review).toContain("Postavený drak");
        } finally {
            socket.close();
        }
    });

    it("restores the built starter after a reload instead of rebuilding", async () => {
        const socket = await connect();
        try {
            const calls = delegator.mock.calls.length;
            const playtest = new Promise<{starter: GameStarter}>((resolve) => socket.once("gamePlaytest", resolve));
            socket.emit("gameRestore", {plan: PLAN, milestoneIndex: 0, phase: "playtest"});
            expect((await playtest).starter).toEqual(BUILT);
            expect(delegator.mock.calls).toHaveLength(calls);
        } finally {
            socket.close();
        }
    });

    it("lets the tutor ask for a revision of the same job after hrai rejects a result", async () => {
        tutorDelegates("Drak", "Přidej scénu");
        const replies: DelegateReply[] = [{result: {targets: []}, continuation: "job-2"}, {result: BUILT}];
        nextDelegate = () => Promise.resolve(replies.shift() ?? {result: null});
        const socket = await connect();
        try {
            const calls = delegator.mock.calls.length;
            const playtest = await acceptPlan(socket);
            expect(delegator.mock.calls).toHaveLength(calls + 2);
            expect(delegator.mock.calls.at(-1)?.[0]).toEqual({kind: "game_starter", brief: "Přidej scénu", plan: PLAN, continuation: "job-2"});
            expect(playtest.starter).toEqual(BUILT);
        } finally {
            socket.close();
        }
    });

    it("falls back to the template when the delegate fails", async () => {
        tutorDelegates("Drak");
        nextDelegate = () => Promise.reject(new Error("agent down"));
        const socket = await connect();
        try {
            const playtest = await acceptPlan(socket);
            expect(playtest.starter).toEqual(createGameStarter(PLAN));
        } finally {
            socket.close();
        }
    });

    it("falls back to the template when the tutor never delegates", async () => {
        stub.replies.splice(0, stub.replies.length, {text: "Hotovo."});
        const socket = await connect();
        try {
            const calls = delegator.mock.calls.length;
            const playtest = await acceptPlan(socket);
            expect(delegator.mock.calls).toHaveLength(calls);
            expect(playtest.starter).toEqual(createGameStarter(PLAN));
        } finally {
            socket.close();
        }
    });

    it("tells a child who asks during the build to wait, and builds once when accepted twice", async () => {
        tutorDelegates("Drak");
        let release: (reply: DelegateReply) => void = () => undefined;
        nextDelegate = () => new Promise((resolve) => {
            release = resolve;
        });
        const socket = await connect();
        try {
            const proposed = new Promise((resolve) => socket.once("gamePlanProposed", resolve));
            socket.emit("gamePlan", {text: "Drak hledá poklad."});
            await proposed;
            const calls = delegator.mock.calls.length;
            const playtests: unknown[] = [];
            socket.on("gamePlaytest", (playtest) => playtests.push(playtest));
            socket.emit("gamePlanAccept");
            socket.emit("gamePlanAccept");
            await vi.waitFor(() => expect(delegator.mock.calls).toHaveLength(calls + 1));
            const reply = new Promise<{delta: string}>((resolve) => socket.once("token", resolve));
            socket.emit("ask", {text: "Kdy to bude?"});
            expect((await reply).delta).toMatch(/stavím základ/);
            release({result: BUILT});
            await vi.waitFor(() => expect(playtests).toHaveLength(1));
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(playtests).toHaveLength(1);
            expect(delegator.mock.calls).toHaveLength(calls + 1);
        } finally {
            socket.close();
        }
    });
});
