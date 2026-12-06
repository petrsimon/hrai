import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {credentialKey, EncryptedCredentialStore} from "../src/credential-store.ts";

const KEY = Buffer.alloc(32, 7);
let directory: string;
let path: string;

beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "hrai-credentials-"));
    path = join(directory, "users", "u1", "auth.enc");
});

afterEach(() => {
    rmSync(directory, {recursive: true, force: true});
    delete process.env.HRAI_CREDENTIAL_KEY;
});

describe("encrypted credential store", () => {
    it("round-trips a credential without the secret appearing on disk", async () => {
        const store = new EncryptedCredentialStore(path, KEY);
        await store.modify("openrouter", () => Promise.resolve({type: "api_key", key: "sk-or-v1-secret"}));
        expect(readFileSync(path, "utf8")).not.toContain("sk-or-v1-secret");
        expect(readFileSync(path, "utf8")).not.toContain("openrouter");

        const reopened = new EncryptedCredentialStore(path, KEY);
        expect(await reopened.read("openrouter")).toEqual({type: "api_key", key: "sk-or-v1-secret"});
        expect(await reopened.list()).toEqual([{providerId: "openrouter", type: "api_key"}]);
    });

    it("refuses to read with the wrong key rather than returning nothing", async () => {
        await new EncryptedCredentialStore(path, KEY).modify("openai", () => Promise.resolve({type: "api_key", key: "sk-x"}));
        const wrong = new EncryptedCredentialStore(path, Buffer.alloc(32, 8));
        await expect(wrong.read("openai")).rejects.toThrow(/decrypt/);
    });

    it("refuses a file someone edited", async () => {
        await new EncryptedCredentialStore(path, KEY).modify("openai", () => Promise.resolve({type: "api_key", key: "sk-x"}));
        const envelope = JSON.parse(readFileSync(path, "utf8")) as {data: string};
        const bytes = Buffer.from(envelope.data, "base64");
        bytes[0] = (bytes[0] ?? 0) ^ 1;
        writeFileSync(path, JSON.stringify({...envelope, data: bytes.toString("base64")}));
        await expect(new EncryptedCredentialStore(path, KEY).read("openai")).rejects.toThrow(/decrypt/);
    });

    it("serializes concurrent writes so none is lost", async () => {
        const store = new EncryptedCredentialStore(path, KEY);
        await Promise.all(["a", "b", "c", "d"].map((id) => store.modify(id, async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return {type: "api_key", key: id};
        })));
        expect((await store.list()).map((entry) => entry.providerId).sort()).toEqual(["a", "b", "c", "d"]);
    });

    it("leaves the entry unchanged when the writer returns nothing, and deletes on logout", async () => {
        const store = new EncryptedCredentialStore(path, KEY);
        await store.modify("openai", () => Promise.resolve({type: "api_key", key: "sk-x"}));
        expect(await store.modify("openai", () => Promise.resolve(undefined))).toEqual({type: "api_key", key: "sk-x"});
        await store.delete("openai");
        expect(await store.read("openai")).toBeUndefined();
    });
});

describe("credential key", () => {
    it("is absent when not configured", () => {
        expect(credentialKey()).toBeNull();
    });

    it("decodes a base64 32-byte key", () => {
        process.env.HRAI_CREDENTIAL_KEY = KEY.toString("base64");
        expect(credentialKey()?.equals(KEY)).toBe(true);
    });

    it("rejects a key of the wrong length", () => {
        process.env.HRAI_CREDENTIAL_KEY = Buffer.alloc(16).toString("base64");
        expect(() => credentialKey()).toThrow(/32 bytes/);
    });
});
