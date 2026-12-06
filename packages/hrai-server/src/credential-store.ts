/**
 * Provider credentials encrypted at rest.
 *
 * pi keeps credentials in a plain `auth.json`. On a public instance a parent's API key would
 * then sit readable in the data volume and in every backup of it, so profiles' credentials are
 * kept in an AES-256-GCM envelope instead, under a key that lives outside the volume
 * (`HRAI_CREDENTIAL_KEY`). The profile id is bound in as associated data, so a file copied into
 * another profile's directory does not decrypt there.
 *
 * One server process owns the data directory, so writes are serialized in memory.
 */
import {createCipheriv, createDecipheriv, randomBytes} from "node:crypto";
import {mkdirSync, readFileSync, renameSync, writeFileSync} from "node:fs";
import {dirname} from "node:path";
import type {AuthOperationOptions, Credential, CredentialInfo, CredentialStore} from "@earendil-works/pi-ai";

const KEY_BYTES = 32;
const IV_BYTES = 12;

interface Envelope {
    v: 1;
    iv: string;
    tag: string;
    data: string;
}

/**
 * The key credentials are encrypted with.
 * @returns The key, or null when `HRAI_CREDENTIAL_KEY` is unset.
 * @throws {Error} When the variable is set but is not 32 bytes of base64.
 */
export function credentialKey(): Buffer | null {
    const raw = process.env.HRAI_CREDENTIAL_KEY?.trim();
    if (!raw) return null;
    const key = Buffer.from(raw, "base64");
    if (key.length !== KEY_BYTES) {
        throw new Error(`HRAI_CREDENTIAL_KEY must be ${KEY_BYTES} bytes of base64 (openssl rand -base64 32), got ${key.length}`);
    }
    return key;
}

export class EncryptedCredentialStore implements CredentialStore {
    private chain: Promise<unknown> = Promise.resolve();
    private readonly path: string;
    private readonly key: Buffer;
    private readonly context: string;

    /**
     * @param path File holding the envelope.
     * @param key 32-byte AES key.
     * @param context Bound into every envelope; the profile id.
     */
    constructor(path: string, key: Buffer, context = "") {
        if (key.length !== KEY_BYTES) throw new Error(`credential key must be ${KEY_BYTES} bytes`);
        this.path = path;
        this.key = key;
        this.context = context;
    }

    read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
        return this.serialized(() => this.load()[providerId]);
    }

    list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
        return this.serialized(() => Object.entries(this.load()).map(([providerId, credential]) => ({providerId, type: credential.type})));
    }

    modify(
        providerId: string,
        fn: (current: Credential | undefined) => Promise<Credential | undefined>,
        _options?: AuthOperationOptions,
    ): Promise<Credential | undefined> {
        return this.serialized(async () => {
            const data = this.load();
            const next = await fn(data[providerId]);
            if (next === undefined) return data[providerId];
            data[providerId] = next;
            this.save(data);
            return next;
        });
    }

    delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
        return this.serialized(() => {
            const data = this.load();
            if (!(providerId in data)) return;
            delete data[providerId];
            this.save(data);
        });
    }

    private serialized<T>(operation: () => T | Promise<T>): Promise<T> {
        const result = this.chain.then(operation);
        this.chain = result.catch(() => undefined);
        return result;
    }

    private load(): Record<string, Credential> {
        let raw: string;
        try {
            raw = readFileSync(this.path, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
            throw error;
        }
        const envelope = JSON.parse(raw) as Envelope;
        try {
            const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(envelope.iv, "base64"));
            decipher.setAAD(Buffer.from(this.context, "utf8"));
            decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
            const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
            return JSON.parse(plain.toString("utf8")) as Record<string, Credential>;
        } catch (error) {
            throw new Error(`could not decrypt credentials at ${this.path}: wrong HRAI_CREDENTIAL_KEY or a modified file`, {cause: error});
        }
    }

    private save(data: Record<string, Credential>): void {
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv("aes-256-gcm", this.key, iv);
        cipher.setAAD(Buffer.from(this.context, "utf8"));
        const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
        const envelope: Envelope = {
            v: 1,
            iv: iv.toString("base64"),
            tag: cipher.getAuthTag().toString("base64"),
            data: encrypted.toString("base64"),
        };
        mkdirSync(dirname(this.path), {recursive: true, mode: 0o700});
        const temporary = `${this.path}.tmp`;
        writeFileSync(temporary, JSON.stringify(envelope), {mode: 0o600});
        renameSync(temporary, this.path);
    }
}
