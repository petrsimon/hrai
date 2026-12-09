/**
 * Large, well-bounded work the tutor hands to an external command and then reviews.
 *
 * The command is configured by the operator and may run any agent it likes; hrai only sees JSON
 * in and JSON out. Its output is untrusted: each task kind has a validator, and the tutor's
 * review comes on top of that check, not instead of it.
 */
import {spawn} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {isAbsolute, join} from "node:path";
import type {GamePlan} from "./game-plan.ts";

/** What the tutor may delegate. Each kind has a fixed brief on the command's side. */
export const DELEGATE_KINDS = ["game_starter"] as const;
export type DelegateKind = typeof DELEGATE_KINDS[number];

export interface DelegateRequest {
    kind: DelegateKind;
    /** The tutor's instructions: what to build, or what to change in the previous result. */
    brief: string;
    /** The accepted plan the work is for. */
    plan: GamePlan;
    /** Opaque handle from the previous reply, so the command can continue the same job. */
    continuation?: string;
}

export interface DelegateReply {
    /** The work product, validated by the caller for the request's kind. */
    result: unknown;
    continuation?: string;
}

export type Delegator = (request: DelegateRequest, signal?: AbortSignal) => Promise<DelegateReply>;

const DEFAULT_TIMEOUT_MS = 240_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_CONTINUATION = 200;

function parseReply(stdout: string): DelegateReply {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout);
    } catch (error) {
        throw new Error("Delegate command did not print JSON", {cause: error});
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !("result" in parsed)) {
        throw new Error("Delegate command must print an object with a result");
    }
    const {result, continuation} = parsed as {result: unknown; continuation?: unknown};
    const handle = typeof continuation === "string" && continuation.length > 0 && continuation.length <= MAX_CONTINUATION ?
        continuation :
        undefined;
    return handle === undefined ? {result} : {result, continuation: handle};
}

/**
 * Runs an executable as the delegate. It reads the request as JSON on stdin, may use the empty
 * directory in `HRAI_DELEGATE_WORKDIR`, and prints `{"result": …, "continuation"?: "…"}` on
 * stdout. It gets no part of the server's environment beyond PATH, HOME and LANG, so secrets stay
 * behind.
 * @param command Absolute path of the executable; no shell, no arguments.
 * @param timeoutMs How long one request may take before the process group is killed.
 * @returns Delegator whose results still need the kind's validator.
 */
export function commandDelegator(command: string, timeoutMs: number): Delegator {
    return (request, signal) => new Promise((resolve, reject) => {
        const workdir = mkdtempSync(join(tmpdir(), "hrai-delegate-"));
        const child = spawn(command, [], {
            cwd: workdir,
            detached: true,
            stdio: ["pipe", "pipe", "pipe"],
            env: {
                PATH: process.env.PATH ?? "/usr/bin:/bin",
                HOME: process.env.HOME ?? workdir,
                LANG: process.env.LANG ?? "C.UTF-8",
                HRAI_DELEGATE_WORKDIR: workdir,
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
        const onAbort = (): void => kill(new Error("Delegate command was aborted"));
        if (signal?.aborted) onAbort();
        signal?.addEventListener("abort", onAbort, {once: true});
        const timer = setTimeout(() => kill(new Error(`Delegate command timed out after ${timeoutMs} ms`)), timeoutMs);
        child.stdout.on("data", (chunk: Buffer) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_OUTPUT_BYTES) kill(new Error("Delegate command printed more than 2 MiB"));
            else stdout.push(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
            stderr = (stderr + chunk.toString()).slice(-2000);
        });
        child.stdin.on("error", () => undefined);
        child.on("error", (error) => kill(error));
        child.on("close", (code, exitSignal) => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            rmSync(workdir, {recursive: true, force: true});
            if (failure) return reject(failure);
            if (code !== 0) {
                return reject(new Error(`Delegate command exited with code ${code ?? exitSignal}: ${stderr.trim().slice(-500)}`));
            }
            try {
                resolve(parseReply(Buffer.concat(stdout).toString("utf8")));
            } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
        child.stdin.end(JSON.stringify(request));
    });
}

/**
 * Reads the delegate configuration: `HRAI_DELEGATE_COMMAND` (absolute path) turns it on,
 * `HRAI_DELEGATE_TIMEOUT_MS` bounds each request.
 * @param env Environment to read.
 * @returns Delegator, or null when none is configured.
 * @throws {Error} When the command path is relative or the timeout is not a positive integer.
 */
export function delegatorFromEnv(env: NodeJS.ProcessEnv = process.env): Delegator | null {
    const command = env.HRAI_DELEGATE_COMMAND?.trim();
    if (!command) return null;
    if (!isAbsolute(command)) throw new Error("HRAI_DELEGATE_COMMAND must be an absolute path");
    const rawTimeout = env.HRAI_DELEGATE_TIMEOUT_MS?.trim();
    const timeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new Error("HRAI_DELEGATE_TIMEOUT_MS must be a positive whole number of milliseconds");
    }
    return commandDelegator(command, timeoutMs);
}
