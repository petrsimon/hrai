import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HraiStore } from "../src/store.ts";

let directory: string;
let server: HraiStore;

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "hrai-invites-"));
    server = new HraiStore(directory);
    await server.load();
});

afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
});

describe("invites", () => {
    it("honours an invite made by another process while the server runs", async () => {
        const command = new HraiStore(directory);
        await command.load();
        const invite = await command.createInvite({ role: "parent" });

        const created = await server.createUser("maminka", "dlouhéheslo", undefined, undefined, invite);
        expect(created.role).toBe("parent");
    });

    it("stores only a hash of the invite", async () => {
        const invite = await server.createInvite({ role: "child" });
        expect(await readFile(join(directory, "invites.json"), "utf8")).not.toContain(invite);
    });

    it("refuses an expired invite", async () => {
        const invite = await server.createInvite({ role: "child", ttlMs: -1 });
        await expect(server.createUser("ema", "dlouhéheslo", undefined, undefined, invite)).rejects.toThrow("invalid_invite");
    });

    it("does not spend an invite on a registration that fails validation", async () => {
        const invite = await server.createInvite({ role: "child" });
        await expect(server.createUser("ema", "short", undefined, undefined, invite)).rejects.toThrow("invalid_password");
        expect((await server.createUser("ema", "dlouhéheslo", undefined, undefined, invite)).role).toBe("child");
    });

    it("makes a profile without an invite a child", async () => {
        expect((await server.createUser("ema", "dlouhéheslo")).role).toBe("child");
    });
});

describe("roles", () => {
    it("promotes an existing profile to parent", async () => {
        const created = await server.createUser("tata", "dlouhéheslo");
        expect(await server.setRole("Tata", "parent")).toBe(true);
        expect((await server.userForSession(created.sessionToken))?.role).toBe("parent");
        expect(await server.setRole("nobody", "parent")).toBe(false);
    });
});
