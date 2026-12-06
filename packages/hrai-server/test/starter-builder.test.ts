import {chmodSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import type {GamePlan} from "../src/game-plan.ts";
import {createGameStarter, type GameStarter} from "../src/game-starter.ts";
import {
    commandStarterBuilder,
    StarterCache,
    starterBuilderFromEnv,
    validateGameStarter,
} from "../src/starter-builder.ts";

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
    }],
};

// A structurally valid starter built by hand, unlike the template's, so tests can mutate it.
function builtStarter(): GameStarter {
    return {
        targets: [
            {isStage: true, name: "Stage", blocks: {}, variables: {score: ["Skóre", 0]}},
            {
                isStage: false,
                name: "Drak",
                x: 0,
                y: 0,
                blocks: {
                    flag: {
                        id: "flag", opcode: "event_whenflagclicked", next: "say", parent: null,
                        inputs: {}, fields: {}, topLevel: true, shadow: false, x: 20, y: 20,
                    },
                    say: {
                        id: "say", opcode: "looks_say", next: "loop", parent: "flag",
                        inputs: {MESSAGE: [1, [10, "Ahoj"]]}, fields: {}, topLevel: false, shadow: false,
                    },
                    loop: {
                        id: "loop", opcode: "control_forever", next: null, parent: "say",
                        inputs: {SUBSTACK: [2, "if"]}, fields: {}, topLevel: false, shadow: false,
                    },
                    if: {
                        id: "if", opcode: "control_if", next: null, parent: "loop",
                        inputs: {CONDITION: [2, "key"], SUBSTACK: [2, "move"]}, fields: {},
                        topLevel: false, shadow: false,
                    },
                    key: {
                        id: "key", opcode: "sensing_keypressed", next: null, parent: "if",
                        inputs: {KEY_OPTION: [1, "menu"]}, fields: {}, topLevel: false, shadow: false,
                    },
                    menu: {
                        id: "menu", opcode: "sensing_keyoptions", next: null, parent: "key",
                        inputs: {}, fields: {KEY_OPTION: ["space", null]}, topLevel: false, shadow: true,
                    },
                    move: {
                        id: "move", opcode: "motion_changeyby", next: null, parent: "if",
                        inputs: {DY: [1, [4, "10"]]}, fields: {}, topLevel: false, shadow: false,
                    },
                },
            },
        ],
        monitors: [],
    };
}

function sprite(starter: GameStarter) {
    const target = starter.targets.find(candidate => !candidate.isStage);
    if (!target) throw new Error("fixture must have a sprite");
    return target;
}

describe("validateGameStarter", () => {
    it("accepts the trusted template", () => {
        const template = createGameStarter({...PLAN, milestones: []});
        expect(validateGameStarter(template, {...PLAN, milestones: []})).toEqual(template);
    });

    it("accepts a well-formed built starter", () => {
        expect(validateGameStarter(builtStarter(), PLAN).targets).toHaveLength(2);
    });

    it("rejects opcodes outside the palette, such as an extension block", () => {
        const starter = builtStarter();
        const say = sprite(starter).blocks.say;
        if (!say) throw new Error("fixture block missing");
        say.opcode = "text2speech_speakAndWait";
        expect(() => validateGameStarter(starter, PLAN)).toThrow(/opcode/);
    });

    it("rejects a non-shadow block using a menu opcode", () => {
        const starter = builtStarter();
        const menu = sprite(starter).blocks.menu;
        if (!menu) throw new Error("fixture block missing");
        menu.shadow = false;
        expect(() => validateGameStarter(starter, PLAN)).toThrow(/opcode/);
    });

    it("rejects references to blocks that do not exist", () => {
        const starter = builtStarter();
        const loop = sprite(starter).blocks.loop;
        if (!loop) throw new Error("fixture block missing");
        loop.inputs.SUBSTACK = [2, "missing"];
        expect(() => validateGameStarter(starter, PLAN)).toThrow(/missing/);
    });

    it("rejects a parent link the child block does not agree with", () => {
        const starter = builtStarter();
        const move = sprite(starter).blocks.move;
        if (!move) throw new Error("fixture block missing");
        move.parent = "flag";
        expect(() => validateGameStarter(starter, PLAN)).toThrow(/parent/);
    });

    it("rejects a next chain that loops", () => {
        const starter = builtStarter();
        const loop = sprite(starter).blocks.loop;
        if (!loop) throw new Error("fixture block missing");
        loop.next = "flag";
        expect(() => validateGameStarter(starter, PLAN)).toThrow();
    });

    it("rejects a starter without a green-flag script", () => {
        const starter = builtStarter();
        const flag = sprite(starter).blocks.flag;
        if (!flag) throw new Error("fixture block missing");
        flag.opcode = "event_whenthisspriteclicked";
        expect(() => validateGameStarter(starter, PLAN)).toThrow(/green flag/);
    });

    it("rejects a starter without a stage or without a sprite", () => {
        const noSprite = builtStarter();
        noSprite.targets = noSprite.targets.filter(target => target.isStage);
        expect(() => validateGameStarter(noSprite, PLAN)).toThrow(/sprite/);
        const noStage = builtStarter();
        noStage.targets = noStage.targets.filter(target => !target.isStage);
        expect(() => validateGameStarter(noStage, PLAN)).toThrow(/stage/);
    });

    it("rejects a starter that already completes a milestone, so the child keeps the learning", () => {
        const starter = builtStarter();
        const move = sprite(starter).blocks.move;
        if (!move) throw new Error("fixture block missing");
        move.opcode = "sensing_touchingcolor";
        move.inputs = {};
        expect(() => validateGameStarter(starter, PLAN)).toThrow(/milestone 1/i);
    });

    it("drops fields the editor would not use and keeps only known ones", () => {
        const starter = builtStarter() as GameStarter & {extra?: string};
        starter.extra = "<script>";
        const validated = validateGameStarter(starter, PLAN) as GameStarter & {extra?: string};
        expect(validated.extra).toBeUndefined();
    });

    it("rejects malformed monitors", () => {
        const starter = builtStarter();
        starter.monitors = [{opcode: "text2speech_speakAndWait"} as never];
        expect(() => validateGameStarter(starter, PLAN)).toThrow(/monitor/);
    });
});

describe("commandStarterBuilder", () => {
    let dir: string;

    function script(name: string, body: string): string {
        const path = join(dir, name);
        writeFileSync(path, `#!/bin/sh\n${body}\n`);
        chmodSync(path, 0o755);
        return path;
    }

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), "hrai-starter-builder-"));
    });

    afterAll(() => {
        rmSync(dir, {recursive: true, force: true});
    });

    it("passes the plan on stdin and parses the starter from stdout", async () => {
        const output = JSON.stringify(builtStarter());
        const path = script("ok.sh", `plan=$(cat)\ncase "$plan" in *"Drak hledá poklad."*) ;; *) exit 3 ;; esac\ncat <<'EOF'\n${output}\nEOF`);
        const starter = await commandStarterBuilder(path, 5000)(PLAN);
        expect(validateGameStarter(starter, PLAN)).toEqual(builtStarter());
    });

    it("gives the command an empty work directory and none of the server's environment", async () => {
        process.env.HRAI_TEST_SECRET = "leaked";
        try {
            // eslint-disable-next-line no-template-curly-in-string -- shell text the script expands
            const output = JSON.stringify(builtStarter()).replace('"Drak"', '"${HRAI_TEST_SECRET:-clean}-$(ls -A "$HRAI_STARTER_WORKDIR" | wc -l | tr -d " ")"');
            const path = script("env.sh", `cat > /dev/null\ncat <<EOF\n${output}\nEOF`);
            const starter = await commandStarterBuilder(path, 5000)(PLAN);
            expect(sprite(starter as GameStarter).name).toBe("clean-0");
        } finally {
            delete process.env.HRAI_TEST_SECRET;
        }
    });

    it("rejects when the command fails", async () => {
        const path = script("fail.sh", "cat > /dev/null\necho broken >&2\nexit 1");
        await expect(commandStarterBuilder(path, 5000)(PLAN)).rejects.toThrow(/exit/);
    });

    it("rejects output that is not JSON", async () => {
        const path = script("garbage.sh", "cat > /dev/null\necho not json");
        await expect(commandStarterBuilder(path, 5000)(PLAN)).rejects.toThrow();
    });

    it("kills a command that runs past its timeout", async () => {
        const path = script("slow.sh", "cat > /dev/null\nsleep 30");
        const started = Date.now();
        await expect(commandStarterBuilder(path, 300)(PLAN)).rejects.toThrow(/timed out/);
        expect(Date.now() - started).toBeLessThan(5000);
    });
});

describe("starterBuilderFromEnv", () => {
    it("is off unless a command is configured", () => {
        expect(starterBuilderFromEnv({})).toBeNull();
        expect(starterBuilderFromEnv({HRAI_STARTER_COMMAND: "/usr/local/bin/build"})).toEqual(expect.any(Function));
    });

    it("rejects a relative command path and an invalid timeout", () => {
        expect(() => starterBuilderFromEnv({HRAI_STARTER_COMMAND: "build.sh"})).toThrow(/absolute/);
        expect(() => starterBuilderFromEnv({
            HRAI_STARTER_COMMAND: "/usr/local/bin/build",
            HRAI_STARTER_TIMEOUT_MS: "soon",
        })).toThrow(/HRAI_STARTER_TIMEOUT_MS/);
    });
});

describe("StarterCache", () => {
    let dir: string;

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), "hrai-starter-cache-"));
    });

    afterAll(() => {
        rmSync(dir, {recursive: true, force: true});
    });

    it("returns a stored starter for the same profile and plan only", () => {
        const cache = new StarterCache(dir);
        cache.write("kid", PLAN, builtStarter());
        expect(cache.read("kid", PLAN)).toEqual(builtStarter());
        expect(cache.read("other-kid", PLAN)).toBeNull();
        expect(cache.read("kid", {...PLAN, title: "Jiná hra"})).toBeNull();
    });

    it("finds the starter whatever order the plan's keys arrive in", () => {
        const cache = new StarterCache(dir);
        cache.write("kid", PLAN, builtStarter());
        const {originalGoal, ...rest} = PLAN;
        expect(cache.read("kid", {...rest, originalGoal})).toEqual(builtStarter());
    });

    it("ignores a stored starter that no longer validates", () => {
        const cache = new StarterCache(dir);
        const broken = builtStarter();
        const say = sprite(broken).blocks.say;
        if (!say) throw new Error("fixture block missing");
        say.opcode = "text2speech_speakAndWait";
        cache.write("kid", PLAN, broken);
        expect(cache.read("kid", PLAN)).toBeNull();
    });
});
