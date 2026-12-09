import {chmodSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {commandDelegator, delegatorFromEnv, type DelegateRequest} from "../src/delegate.ts";

const REQUEST: DelegateRequest = {
    kind: "game_starter",
    brief: "Drak v bludišti",
    plan: {
        title: "Dračí hra",
        originalGoal: "Drak hledá poklad.",
        coreLoop: "Pohybuj drakem k pokladu.",
        milestones: [],
    },
};

describe("commandDelegator", () => {
    let dir: string;

    function script(name: string, body: string): string {
        const path = join(dir, name);
        writeFileSync(path, `#!/bin/sh\n${body}\n`);
        chmodSync(path, 0o755);
        return path;
    }

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), "hrai-delegate-"));
    });

    afterAll(() => {
        rmSync(dir, {recursive: true, force: true});
    });

    it("passes the request on stdin and returns the result and continuation", async () => {
        const path = script("ok.sh", [
            "request=$(cat)",
            'case "$request" in *\'"kind":"game_starter"\'*\'"brief":"Drak v bludišti"\'*) ;; *) exit 3 ;; esac',
            'echo \'{"result":{"ok":true},"continuation":"job-1"}\'',
        ].join("\n"));
        await expect(commandDelegator(path, 5000)(REQUEST)).resolves.toEqual({result: {ok: true}, continuation: "job-1"});
    });

    it("passes the continuation of a revision through", async () => {
        const path = script("resume.sh", 'case "$(cat)" in *\'"continuation":"job-1"\'*) echo \'{"result":1}\' ;; *) exit 3 ;; esac');
        await expect(commandDelegator(path, 5000)({...REQUEST, continuation: "job-1"})).resolves.toEqual({result: 1});
    });

    it("gives the command an empty work directory and none of the server's environment", async () => {
        process.env.HRAI_TEST_SECRET = "leaked";
        try {
            const path = script("env.sh", [
                "cat > /dev/null",
                // eslint-disable-next-line no-template-curly-in-string -- shell text the script expands
                'printf \'{"result":"%s-%s"}\' "${HRAI_TEST_SECRET:-clean}" "$(ls -A "$HRAI_DELEGATE_WORKDIR" | wc -l | tr -d " ")"',
            ].join("\n"));
            await expect(commandDelegator(path, 5000)(REQUEST)).resolves.toEqual({result: "clean-0"});
        } finally {
            delete process.env.HRAI_TEST_SECRET;
        }
    });

    it("drops a continuation that is not a short string", async () => {
        const path = script("handle.sh", `cat > /dev/null\necho '{"result":1,"continuation":"${"x".repeat(300)}"}'`);
        await expect(commandDelegator(path, 5000)(REQUEST)).resolves.toEqual({result: 1});
    });

    it("rejects when the command fails", async () => {
        const path = script("fail.sh", "cat > /dev/null\necho broken >&2\nexit 1");
        await expect(commandDelegator(path, 5000)(REQUEST)).rejects.toThrow(/exited with code 1: broken/);
    });

    it("rejects output that is not JSON or has no result", async () => {
        const garbage = script("garbage.sh", "cat > /dev/null\necho not json");
        await expect(commandDelegator(garbage, 5000)(REQUEST)).rejects.toThrow(/did not print JSON/);
        const bare = script("bare.sh", "cat > /dev/null\necho '{\"targets\":[]}'");
        await expect(commandDelegator(bare, 5000)(REQUEST)).rejects.toThrow(/object with a result/);
    });

    it("kills a command that runs past its timeout", async () => {
        const path = script("slow.sh", "cat > /dev/null\nsleep 30");
        const started = Date.now();
        await expect(commandDelegator(path, 300)(REQUEST)).rejects.toThrow(/timed out/);
        expect(Date.now() - started).toBeLessThan(5000);
    });

    it("kills the command when the tutor's turn is aborted", async () => {
        const path = script("abortable.sh", "cat > /dev/null\nsleep 30");
        const controller = new AbortController();
        const started = Date.now();
        const pending = commandDelegator(path, 10_000)(REQUEST, controller.signal);
        setTimeout(() => controller.abort(), 100);
        await expect(pending).rejects.toThrow(/aborted/);
        expect(Date.now() - started).toBeLessThan(5000);
    });
});

describe("delegatorFromEnv", () => {
    it("is off unless a command is configured", () => {
        expect(delegatorFromEnv({})).toBeNull();
        expect(delegatorFromEnv({HRAI_DELEGATE_COMMAND: "/usr/local/bin/delegate"})).toEqual(expect.any(Function));
    });

    it("rejects a relative command path and an invalid timeout", () => {
        expect(() => delegatorFromEnv({HRAI_DELEGATE_COMMAND: "delegate.sh"})).toThrow(/absolute/);
        expect(() => delegatorFromEnv({
            HRAI_DELEGATE_COMMAND: "/usr/local/bin/delegate",
            HRAI_DELEGATE_TIMEOUT_MS: "soon",
        })).toThrow(/HRAI_DELEGATE_TIMEOUT_MS/);
    });
});
