import {describe, expect, it, vi} from "vitest";
import type {ToolDefinition} from "@earendil-works/pi-coding-agent";
import type {DelegateRequest} from "../src/delegate.ts";
import type {GamePlan} from "../src/game-plan.ts";
import {createGameStarter} from "../src/game-starter.ts";
import {Session} from "../src/session.ts";
import {createTutorTools, MAX_DELEGATE_CALLS, tutorToolNames, type DelegationTurn, type ToolTurn} from "../src/tutor-tools.ts";

/** A sprite with one script, so the render has aliases b1 and b2. */
const WORKSPACE = [{
    id: "cat",
    name: "Kočka",
    isStage: false,
    blocks: {
        h: {id: "h", opcode: "event_whenflagclicked", next: "m", parent: null, inputs: {}, fields: {}, topLevel: true},
        m: {id: "m", opcode: "motion_movesteps", next: null, parent: "h", inputs: {}, fields: {}},
    },
}];

function setup(rung: number): {turn: ToolTurn; tool: (name: string) => ToolDefinition} {
    const session = new Session();
    session.setWorkspace(WORKSPACE, "cat");
    session.render();
    const turn: ToolTurn = {session, rung, delivered: null};
    const tools = createTutorTools(() => turn, {delegate: true});
    return {
        turn,
        tool: (name) => {
            const found = tools.find((candidate) => candidate.name === name);
            if (!found) throw new Error(`no tool ${name}`);
            return found;
        },
    };
}

async function run(tool: ToolDefinition, params: object): Promise<string> {
    const result = await tool.execute("call", params, undefined, undefined, {} as never);
    return result.content.map((part) => ("text" in part ? part.text : "")).join("");
}

describe("tell_child", () => {
    it("delivers a policed message and records it for the turn", async () => {
        const {turn, tool} = setup(4);
        await expect(run(tool("tell_child"), {
            text: "Podívej se na b1. Přidej pod něj motion_movesteps z kategorie Pohyb. A ještě něco třetího.",
            blocks: ["motion_movesteps", "motion_movesteps"],
        })).resolves.toBe("Doručeno.");
        expect(turn.delivered).toEqual({
            text: "Podívej se na b1. Přidej pod něj motion_movesteps z kategorie Pohyb.",
            blocks: ["motion_movesteps"],
        });
    });

    it("adds the Socratic question at rung 1 without a goal", async () => {
        const {turn, tool} = setup(1);
        await run(tool("tell_child"), {text: "Kočka se hýbe jen jednou."});
        expect(turn.delivered?.text).toMatch(/^Kočka se hýbe jen jednou\. .+\?$/);
    });

    it.each([
        ["an empty text", 1, {text: "  "}, /prázdný/],
        ["a second delivery", 1, {text: "Znovu."}, /jen jednou/],
        ["an opcode the palette lacks", 4, {text: "Použij blok.", blocks: ["motion_fly"]}, /motion_fly/],
        ["a block named below rung 3", 2, {text: "Použij blok.", blocks: ["motion_movesteps"]}, /úrovni nápovědy 2/],
        ["an alias the project lacks", 3, {text: "Podívej se na b9."}, /b9/],
    ])("refuses %s so the model tries again", async (_name, rung, params, reason) => {
        const {turn, tool} = setup(rung);
        if (_name === "a second delivery") turn.delivered = {text: "První.", blocks: []};
        await expect(run(tool("tell_child"), params)).rejects.toThrow(reason);
        if (_name !== "a second delivery") expect(turn.delivered).toBeNull();
    });
});

describe("read_project and step_status", () => {
    it("render the project and report a free-play session", async () => {
        const {tool} = setup(1);
        await expect(run(tool("read_project"), {})).resolves.toContain("b1");
        await expect(run(tool("step_status"), {})).resolves.toMatch(/Žádný krok/);
    });

    it("describes the active lesson step at the current rung", async () => {
        const {turn, tool} = setup(1);
        expect(turn.session.startLesson("11-soldier-battle")).not.toBeNull();
        const gentle = await run(tool("step_status"), {});
        expect(gentle).toContain("KROK:");
        expect(gentle).not.toContain("TEĎ MÁ UDĚLAT");
        turn.rung = 4;
        expect(await run(tool("step_status"), {})).toContain("TEĎ MÁ UDĚLAT");
    });
});

describe("palette", () => {
    it("is gated by rung", async () => {
        const {turn, tool} = setup(2);
        await expect(run(tool("palette"), {})).rejects.toThrow(/úrovni nápovědy 2/);
        turn.rung = 3;
        const categories = await run(tool("palette"), {});
        expect(categories).toContain("BARVY KATEGORIÍ");
        expect(categories).not.toContain("motion_movesteps");
        turn.rung = 4;
        expect(await run(tool("palette"), {query: "movesteps"})).toContain("motion_movesteps");
        expect(await run(tool("palette"), {category: "Pohyb"})).toContain("motion_movesteps");
        expect(await run(tool("palette"), {category: "Pohyb"})).not.toContain("event_whenflagclicked");
        expect(await run(tool("palette"), {query: "nothing-like-this"})).toMatch(/Nic neodpovídá/);
    });
});

const PLAN: GamePlan = {
    title: "Dračí hra",
    originalGoal: "Drak hledá poklad.",
    coreLoop: "Pohybuj drakem k pokladu.",
    milestones: [{
        id: "milestone-1",
        title: "Zvuk",
        outcome: "Hra zahraje zvuk.",
        why: "Zvuk oznámí úspěch.",
        concept: "zvuk",
        doneWhen: "Zazní zvuk.",
        assessment: {allOf: [{kind: "projectContains", opcodes: ["sound_playuntildone"]}]},
    }],
};

function building(replies: unknown[]): {turn: ToolTurn; delegation: DelegationTurn; tool: (name: string) => ToolDefinition} {
    const {turn, tool} = setup(4);
    const queue = [...replies];
    const delegation: DelegationTurn = {
        plan: PLAN,
        delegator: vi.fn((_request: DelegateRequest) => {
            const next = queue.shift();
            return next instanceof Error ? Promise.reject(next) : Promise.resolve(next as {result: unknown; continuation?: string});
        }),
        calls: 0,
        starter: null,
    };
    turn.delegation = delegation;
    return {turn, delegation, tool};
}

describe("delegate_task", () => {
    it("is only offered when a delegate is configured", () => {
        expect(tutorToolNames(false)).not.toContain("delegate_task");
        expect(tutorToolNames(true)).toContain("delegate_task");
        expect(createTutorTools(() => {
            throw new Error("unused");
        }).map((tool) => tool.name)).not.toContain("delegate_task");
    });

    it("is refused in a conversation turn, so the child's chat cannot start a build", async () => {
        const {tool} = setup(4);
        await expect(run(tool("delegate_task"), {kind: "game_starter", brief: "Postav celou hru"})).rejects.toThrow(/jen v tahu stavby/);
    });

    it("keeps tell_child closed during a build turn", async () => {
        const {tool} = building([]);
        await expect(run(tool("tell_child"), {text: "Hotovo!"})).rejects.toThrow(/tell_child nevolej/);
    });

    it("returns a validated prototype for review and keeps it for the turn", async () => {
        const starter = createGameStarter(PLAN);
        const {delegation, tool} = building([{result: starter, continuation: "job-1"}]);
        const text = await run(tool("delegate_task"), {kind: "game_starter", brief: "Drak v bludišti"});
        expect(text).toMatch(/prošel kontrolou/);
        expect(text).toMatch(/PROTOTYP:/);
        expect(delegation.starter).toEqual(starter);
        expect(delegation.continuation).toBe("job-1");
        expect(delegation.delegator).toHaveBeenCalledWith({kind: "game_starter", brief: "Drak v bludišti", plan: PLAN}, undefined);
    });

    it("refuses an invalid result with the reason and continues the same job on revision", async () => {
        const solved = createGameStarter(PLAN);
        const sprite = solved.targets.find((target) => !target.isStage);
        if (!sprite) throw new Error("template must have a sprite");
        sprite.blocks.sound = {
            id: "sound", opcode: "sound_playuntildone", next: null, parent: null,
            inputs: {}, fields: {}, topLevel: true, shadow: false,
        };
        const {delegation, tool} = building([{result: solved, continuation: "job-1"}, {result: createGameStarter(PLAN)}]);
        await expect(run(tool("delegate_task"), {kind: "game_starter", brief: "Drak"}))
            .rejects.toThrow(/neprošel kontrolou hrai: .*milestone 1/);
        expect(delegation.starter).toBeNull();
        await run(tool("delegate_task"), {kind: "game_starter", brief: "Vynech zvuk"});
        expect(delegation.delegator).toHaveBeenLastCalledWith(
            {kind: "game_starter", brief: "Vynech zvuk", plan: PLAN, continuation: "job-1"}, undefined);
        expect(delegation.starter).toEqual(createGameStarter(PLAN));
    });

    it("reports a failed delegate and stops after the call limit", async () => {
        const {delegation, tool} = building(Array.from({length: MAX_DELEGATE_CALLS}, () => new Error("agent down")));
        for (let call = 0; call < MAX_DELEGATE_CALLS; call += 1) {
            await expect(run(tool("delegate_task"), {kind: "game_starter", brief: "Drak"})).rejects.toThrow(/Stavitel selhal: agent down/);
        }
        await expect(run(tool("delegate_task"), {kind: "game_starter", brief: "Drak"})).rejects.toThrow(/Limit/);
        expect(delegation.delegator).toHaveBeenCalledTimes(MAX_DELEGATE_CALLS);
    });
});
