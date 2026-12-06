/**
 * An optional external builder for the playable prototype a child gets after accepting a
 * game plan. The built-in template (`createGameStarter`) is always the fallback.
 *
 * Whatever the builder returns is untrusted: it is loaded straight into the child's
 * Scratch project. So it is checked here against the palette and the block-graph rules
 * the editor relies on, and it must leave every milestone for the child to complete.
 */
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {isAbsolute, join} from "node:path";
import {evaluateGameAssessment} from "./game-assessor.ts";
import type {GamePlan} from "./game-plan.ts";
import {
    gameStarterToRenderTargets,
    type GameStarter,
    type GameStarterBlock,
    type GameStarterMonitor,
    type GameStarterTarget,
} from "./game-starter.ts";
import {PALETTE} from "./palette.ts";

/** Builds a starter for an accepted plan. The result is validated by the caller. */
export type StarterBuilder = (plan: GamePlan) => Promise<unknown>;

const DEFAULT_TIMEOUT_MS = 240_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_TARGETS = 10;
const MAX_BLOCKS = 800;
const MAX_TEXT = 200;
const MAX_NAME = 50;

const PALETTE_OPCODES = new Set(PALETTE.map((entry) => entry.opcode));

/**
 * Menu and literal blocks that Scratch nests as shadows inside palette blocks. They never
 * appear in the palette themselves, and only as shadows here.
 */
const SHADOW_OPCODES = new Set([
    "math_number", "math_positive_number", "math_whole_number", "math_integer", "math_angle",
    "text", "colour_picker",
    "motion_goto_menu", "motion_glideto_menu", "motion_pointtowards_menu",
    "looks_costume", "looks_backdrops",
    "sound_sounds_menu",
    "event_broadcast_menu",
    "control_create_clone_of_menu",
    "sensing_touchingobjectmenu", "sensing_distancetomenu", "sensing_keyoptions", "sensing_of_object_menu",
]);

const isRecord = (value: unknown): value is Record<string, unknown> => (
    typeof value === "object" && value !== null && !Array.isArray(value)
);

function text(value: unknown, field: string, max = MAX_TEXT): string {
    if (typeof value !== "string" || value.length > max) {
        throw new Error(`Game starter ${field} must be a string of at most ${max} characters`);
    }
    return value;
}

function finiteNumber(value: unknown, field: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`Game starter ${field} must be a finite number`);
    }
    return value;
}

// A literal such as `[4, "10"]`, or a variable/list reference `[12, name, id]`.
function primitive(value: unknown, field: string): unknown[] {
    if (!Array.isArray(value) || typeof value[0] !== "number" || value[0] < 4 || value[0] > 13) {
        throw new Error(`Game starter ${field} has an invalid literal`);
    }
    if (value[0] >= 12) {
        if (value.length !== 3) throw new Error(`Game starter ${field} has an invalid reference`);
        return [value[0], text(value[1], field, MAX_NAME), text(value[2], field, MAX_NAME)];
    }
    if (value.length !== 2) throw new Error(`Game starter ${field} has an invalid literal`);
    const literal = typeof value[1] === "number" ? finiteNumber(value[1], field) : text(value[1], field);
    return [value[0], literal];
}

// Collects block ids an input points to, checking the shape Scratch serialises.
function input(value: unknown, field: string, references: string[]): unknown[] {
    if (!Array.isArray(value) || ![1, 2, 3].includes(value[0] as number) || value.length < 2 || value.length > 3) {
        throw new Error(`Game starter ${field} has an invalid input`);
    }
    return [value[0], ...value.slice(1).map((slot, index) => {
        if (slot === null) return null;
        if (typeof slot === "string") {
            references.push(slot);
            return text(slot, field, MAX_NAME);
        }
        return primitive(slot, `${field}[${index + 1}]`);
    })];
}

function field(value: unknown, name: string): unknown[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > 2) {
        throw new Error(`Game starter field ${name} is invalid`);
    }
    const [shown, id] = value as unknown[];
    return [
        typeof shown === "number" ? finiteNumber(shown, name) : text(shown, name),
        id === undefined || id === null ? null : text(id, name, MAX_NAME),
    ];
}

function blockOf(id: string, value: unknown, referencesById: Map<string, string[]>): GameStarterBlock {
    const where = `block ${id.slice(0, MAX_NAME)}`;
    if (!isRecord(value) || value.id !== id) throw new Error(`Game starter ${where} must carry its own id`);
    const opcode = text(value.opcode, `${where} opcode`, MAX_NAME);
    const shadow = value.shadow === true;
    if (!(shadow ? SHADOW_OPCODES.has(opcode) || PALETTE_OPCODES.has(opcode) : PALETTE_OPCODES.has(opcode))) {
        throw new Error(`Game starter ${where} uses opcode ${opcode}, which is not in the palette`);
    }
    if (!isRecord(value.inputs) || !isRecord(value.fields)) {
        throw new Error(`Game starter ${where} needs inputs and fields objects`);
    }
    const references: string[] = [];
    const inputs = Object.fromEntries(Object.entries(value.inputs).map(([name, slot]) => (
        [text(name, `${where} input name`, MAX_NAME), input(slot, `${where} input ${name}`, references)]
    )));
    const fields = Object.fromEntries(Object.entries(value.fields).map(([name, slot]) => (
        [text(name, `${where} field name`, MAX_NAME), field(slot, `${where} ${name}`)]
    )));
    referencesById.set(id, references);
    const parent = value.parent === null || value.parent === undefined ? null : text(value.parent, `${where} parent`, MAX_NAME);
    const next = value.next === null || value.next === undefined ? null : text(value.next, `${where} next`, MAX_NAME);
    return {
        id,
        opcode,
        next,
        parent,
        inputs,
        fields,
        topLevel: parent === null && !shadow,
        shadow,
        ...(value.x === undefined ? {} : {x: finiteNumber(value.x, `${where} x`)}),
        ...(value.y === undefined ? {} : {y: finiteNumber(value.y, `${where} y`)}),
    };
}

// Checks that every link the editor follows points at a block that agrees about it.
function checkGraph(blocks: Record<string, GameStarterBlock>, referencesById: Map<string, string[]>, target: string): void {
    for (const block of Object.values(blocks)) {
        const children = [...(referencesById.get(block.id) ?? []), ...(block.next ? [block.next] : [])];
        for (const child of children) {
            const linked = blocks[child];
            if (!linked) throw new Error(`Game starter ${target}: block ${block.id} points at missing block ${child}`);
            if (linked.parent !== block.id) {
                throw new Error(`Game starter ${target}: block ${child} has parent ${linked.parent}, expected ${block.id}`);
            }
        }
        if (block.parent !== null && !blocks[block.parent]) {
            throw new Error(`Game starter ${target}: block ${block.id} has missing parent ${block.parent}`);
        }
    }
    for (const block of Object.values(blocks)) {
        if (block.parent === null) continue;
        const parent = blocks[block.parent];
        const claimed = parent && (parent.next === block.id || (referencesById.get(parent.id) ?? []).includes(block.id));
        if (!claimed) throw new Error(`Game starter ${target}: parent ${block.parent} does not link to block ${block.id}`);
    }
    // Every block must lead back to a top-level script without revisiting itself.
    for (const block of Object.values(blocks)) {
        const seen = new Set<string>();
        let current: GameStarterBlock | undefined = block;
        while (current && current.parent !== null) {
            if (seen.has(current.id)) throw new Error(`Game starter ${target}: blocks form a cycle at ${current.id}`);
            seen.add(current.id);
            current = blocks[current.parent];
        }
    }
}

function variablesOf(value: unknown, where: string): Record<string, [string, unknown]> | undefined {
    if (value === undefined) return undefined;
    if (!isRecord(value)) throw new Error(`Game starter ${where} variables must be an object`);
    return Object.fromEntries(Object.entries(value).map(([id, variable]) => {
        if (!Array.isArray(variable) || variable.length !== 2) throw new Error(`Game starter ${where} variable ${id} is invalid`);
        const initial = typeof variable[1] === "number" ? finiteNumber(variable[1], `${where} variable ${id}`) :
            text(variable[1], `${where} variable ${id}`);
        return [text(id, `${where} variable id`, MAX_NAME), [text(variable[0], `${where} variable name`, MAX_NAME), initial]];
    }));
}

function targetOf(value: unknown, index: number, counter: {blocks: number}): GameStarterTarget {
    const where = `target ${index}`;
    if (!isRecord(value) || typeof value.isStage !== "boolean" || !isRecord(value.blocks)) {
        throw new Error(`Game starter ${where} needs isStage and blocks`);
    }
    const referencesById = new Map<string, string[]>();
    const entries = Object.entries(value.blocks);
    counter.blocks += entries.length;
    if (counter.blocks > MAX_BLOCKS) throw new Error(`Game starter has more than ${MAX_BLOCKS} blocks`);
    const blocks = Object.fromEntries(entries.map(([id, block]) => [id, blockOf(id, block, referencesById)]));
    checkGraph(blocks, referencesById, where);
    const variables = variablesOf(value.variables, where);
    return {
        isStage: value.isStage,
        name: text(value.name, `${where} name`, MAX_NAME),
        blocks,
        ...(variables ? {variables} : {}),
        ...(value.x === undefined ? {} : {x: finiteNumber(value.x, `${where} x`)}),
        ...(value.y === undefined ? {} : {y: finiteNumber(value.y, `${where} y`)}),
    };
}

function monitorOf(value: unknown, index: number): GameStarterMonitor {
    const where = `monitor ${index}`;
    if (!isRecord(value) || value.opcode !== "data_variable" || value.mode !== "default" ||
        !isRecord(value.params) || value.spriteName !== null) {
        throw new Error(`Game starter ${where} must be a stage variable monitor`);
    }
    return {
        id: text(value.id, `${where} id`, MAX_NAME),
        mode: "default",
        opcode: "data_variable",
        params: {VARIABLE: text(value.params.VARIABLE, `${where} variable`, MAX_NAME)},
        spriteName: null,
        value: finiteNumber(value.value, `${where} value`),
        width: finiteNumber(value.width, `${where} width`),
        height: finiteNumber(value.height, `${where} height`),
        x: finiteNumber(value.x, `${where} x`),
        y: finiteNumber(value.y, `${where} y`),
        visible: value.visible === true,
        sliderMin: finiteNumber(value.sliderMin, `${where} sliderMin`),
        sliderMax: finiteNumber(value.sliderMax, `${where} sliderMax`),
        isDiscrete: value.isDiscrete === true,
    };
}

/**
 * Checks an untrusted starter and returns a copy holding only what the editor uses.
 * @param value Starter as received from a builder or the cache.
 * @param plan The accepted plan it was built for.
 * @returns Normalised starter.
 * @throws {Error} naming the first rule the starter breaks.
 */
export function validateGameStarter(value: unknown, plan: GamePlan): GameStarter {
    if (!isRecord(value) || !Array.isArray(value.targets)) throw new Error("Game starter needs a targets array");
    if (value.targets.length > MAX_TARGETS) throw new Error(`Game starter has more than ${MAX_TARGETS} targets`);
    const counter = {blocks: 0};
    const targets = value.targets.map((target, index) => targetOf(target, index, counter));
    if (targets.filter((target) => target.isStage).length !== 1) throw new Error("Game starter needs exactly one stage");
    if (!targets.some((target) => !target.isStage)) throw new Error("Game starter needs at least one sprite");
    const hasGreenFlag = targets.some((target) => Object.values(target.blocks).some((block) => (
        block.opcode === "event_whenflagclicked" && block.topLevel
    )));
    if (!hasGreenFlag) throw new Error("Game starter needs a green flag script to be playable");
    const monitors = value.monitors === undefined ? [] : Array.isArray(value.monitors) ?
        value.monitors.slice(0, 20).map(monitorOf) : (() => {
            throw new Error("Game starter monitors must be an array");
        })();
    const starter: GameStarter = {targets, monitors};
    const rendered = gameStarterToRenderTargets(starter);
    plan.milestones.forEach((milestone, index) => {
        if (evaluateGameAssessment(milestone.assessment, rendered)) {
            throw new Error(`Game starter already completes milestone ${index + 1}, leaving nothing for the child`);
        }
    });
    return starter;
}

/**
 * Runs an executable as the builder. It reads the plan as JSON on stdin, may use the empty
 * directory in `HRAI_STARTER_WORKDIR`, and prints the starter as JSON on stdout. It gets
 * no part of the server's environment beyond PATH, HOME and LANG, so secrets stay behind.
 * @param command Absolute path of the executable; no shell, no arguments.
 * @param timeoutMs How long a build may take before the process group is killed.
 * @returns Builder whose result still needs `validateGameStarter`.
 */
export function commandStarterBuilder(command: string, timeoutMs: number): StarterBuilder {
    return (plan) => new Promise((resolve, reject) => {
        const workdir = mkdtempSync(join(tmpdir(), "hrai-starter-"));
        const child = spawn(command, [], {
            cwd: workdir,
            detached: true,
            stdio: ["pipe", "pipe", "pipe"],
            env: {
                PATH: process.env.PATH ?? "/usr/bin:/bin",
                HOME: process.env.HOME ?? workdir,
                LANG: process.env.LANG ?? "C.UTF-8",
                HRAI_STARTER_WORKDIR: workdir,
            },
        });
        const stdout: Buffer[] = [];
        let stdoutBytes = 0;
        let stderr = "";
        let failure: Error | null = null;
        const kill = (reason: Error): void => {
            failure ??= reason;
            try {
                if (child.pid) process.kill(-child.pid, "SIGKILL");
            } catch {
                // The process group is already gone.
            }
        };
        const timer = setTimeout(() => kill(new Error(`Starter builder timed out after ${timeoutMs} ms`)), timeoutMs);
        child.stdout.on("data", (chunk: Buffer) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_OUTPUT_BYTES) kill(new Error("Starter builder printed more than 2 MiB"));
            else stdout.push(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
            stderr = (stderr + chunk.toString()).slice(-2000);
        });
        child.stdin.on("error", () => undefined);
        child.on("error", (error) => kill(error));
        child.on("close", (code, signal) => {
            clearTimeout(timer);
            rmSync(workdir, {recursive: true, force: true});
            if (failure) return reject(failure);
            if (code !== 0) {
                return reject(new Error(`Starter builder exited with code ${code ?? signal}: ${stderr.trim().slice(-500)}`));
            }
            try {
                resolve(JSON.parse(Buffer.concat(stdout).toString("utf8")) as unknown);
            } catch (error) {
                reject(new Error("Starter builder did not print JSON", {cause: error}));
            }
        });
        child.stdin.end(JSON.stringify(plan));
    });
}

/**
 * Reads the builder configuration: `HRAI_STARTER_COMMAND` (absolute path) turns it on,
 * `HRAI_STARTER_TIMEOUT_MS` bounds each build.
 * @param env Environment to read.
 * @returns Builder, or null when none is configured.
 */
export function starterBuilderFromEnv(env: NodeJS.ProcessEnv = process.env): StarterBuilder | null {
    const command = env.HRAI_STARTER_COMMAND?.trim();
    if (!command) return null;
    if (!isAbsolute(command)) throw new Error("HRAI_STARTER_COMMAND must be an absolute path");
    const rawTimeout = env.HRAI_STARTER_TIMEOUT_MS?.trim();
    const timeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new Error("HRAI_STARTER_TIMEOUT_MS must be a positive whole number of milliseconds");
    }
    return commandStarterBuilder(command, timeoutMs);
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (isRecord(value)) {
        const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
        return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
    }
    return value === undefined ? "null" : JSON.stringify(value);
}

/**
 * Keeps built starters per profile and plan, so a reload restores the prototype the child
 * actually got rather than the template.
 */
export class StarterCache {
    private readonly directory: string;

    constructor(directory: string) {
        this.directory = directory;
    }

    private path(owner: string, plan: GamePlan): string {
        // Key order differs between a freshly planned and a restored plan, so sort it away.
        const key = createHash("sha256").update(owner).update("\0").update(canonicalJson(plan)).digest("hex");
        return join(this.directory, `${key}.json`);
    }

    read(owner: string, plan: GamePlan): GameStarter | null {
        try {
            return validateGameStarter(JSON.parse(readFileSync(this.path(owner, plan), "utf8")) as unknown, plan);
        } catch {
            return null;
        }
    }

    write(owner: string, plan: GamePlan, starter: GameStarter): void {
        mkdirSync(this.directory, {recursive: true, mode: 0o700});
        writeFileSync(this.path(owner, plan), JSON.stringify(starter), {mode: 0o600});
    }

    delete(owner: string, plan: GamePlan): void {
        rmSync(this.path(owner, plan), {force: true});
    }
}
