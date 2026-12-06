import { createHash, randomBytes, scrypt as nodeScrypt, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { parseModelRef, THINKING_LEVELS, type ThinkingLevel } from "./pi-runtime.ts";

const scrypt = promisify(nodeScrypt);

const PASSWORD_HASH_BYTES = 64;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;
const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{3,32}$/;
// Deliberately loose. The only authority on whether an address works is whether the mail
// arrives, and a stricter pattern here would reject valid addresses a family actually uses.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;

/**
 * What a profile may manage. Only a parent adds or removes model-provider credentials on a
 * public instance; a local instance does not ask.
 */
export type Role = "parent" | "child";
export const ROLES: readonly Role[] = ["parent", "child"];

export type AssistantPersona = "patient" | "socratic" | "coach";
export type AssistantVerbosity = "concise" | "balanced" | "detailed";

const MODEL_NAME_PATTERN = /^[A-Za-z0-9._:/+-]+$/;

export interface AssistantPreferences {
    assistantName: string;
    persona: AssistantPersona;
    verbosity: AssistantVerbosity;
    language: "cs";
    encouragement: boolean;
    /** A `provider/model` reference, or `default` for the server's model. */
    model: string;
    thinkingLevel: ThinkingLevel | "default";
}

export const DEFAULT_ASSISTANT_PREFERENCES: AssistantPreferences = {
    assistantName: "hrai",
    persona: "patient",
    verbosity: "concise",
    language: "cs",
    encouragement: true,
    model: "default",
    thinkingLevel: "default",
};

interface UserRecord {
    id: string;
    username: string;
    displayName: string;
    /** Recovery address, usually a parent's. Absent for profiles created without one. */
    email?: string;
    /** Empty for a profile that signs in through an OpenID provider: no password opens it. */
    passwordHash: string;
    /** Issuer and subject of the OpenID identity this profile belongs to. */
    oidcSubject?: string;
    /** Absent on profiles written before roles existed, which are children. */
    role?: Role;
    assistantPreferences: AssistantPreferences;
    createdAt: string;
}

interface SessionRecord {
    userId: string;
    expiresAt: number;
}

interface ResetRecord {
    userId: string;
    expiresAt: number;
}

interface InviteRecord {
    role: Role;
    expiresAt: number;
}

export interface ProjectRecord {
    id: string;
    ownerId: string;
    title: string;
    state: string;
    createdAt: string;
    updatedAt: string;
}

interface AssetRecord {
    ownerId: string;
    format: string;
    data: string;
}

interface StoreData {
    nextProjectId: number;
    users: UserRecord[];
    sessions: Record<string, SessionRecord>;
    /** Live password-reset tokens, keyed by hash so the store never holds a usable one. */
    resets: Record<string, ResetRecord>;
    projects: ProjectRecord[];
    assets: Record<string, AssetRecord>;
}

export interface PublicUser {
    id: string;
    username: string;
    displayName: string;
    email?: string;
    role: Role;
    assistantPreferences: AssistantPreferences;
}

export interface AuthenticatedUser extends PublicUser {
    sessionToken: string;
}

function emptyData(): StoreData {
    return { nextProjectId: 1, users: [], sessions: {}, resets: {}, projects: [], assets: {} };
}

function now(): string {
    return new Date().toISOString();
}

function sessionKey(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

function isValidModelRef(value: unknown): value is string {
    return value === "default" ||
        (typeof value === "string" &&
            value.length <= 100 &&
            !value.startsWith("-") &&
            MODEL_NAME_PATTERN.test(value) &&
            parseModelRef(value)?.modelId.startsWith("-") === false);
}

function publicUser(user: UserRecord): PublicUser {
    return {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        ...(user.email ? { email: user.email } : {}),
        role: user.role ?? "child",
        assistantPreferences: { ...user.assistantPreferences },
    };
}

function projectSummary(project: ProjectRecord) {
    return {
        id: project.id,
        title: project.title,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
    };
}

export function validateUsername(username: unknown): string | null {
    if (typeof username !== "string" || !USERNAME_PATTERN.test(username)) return null;
    return username.toLowerCase();
}

export function validateEmail(email: unknown): string | null {
    if (typeof email !== "string") return null;
    const normalized = email.trim().toLowerCase();
    if (normalized.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(normalized)) return null;
    return normalized;
}

export function validatePassword(password: unknown): string | null {
    if (typeof password !== "string" || password.length < 8 || password.length > 128) return null;
    return password;
}

export function sanitizeAssistantPreferences(input: unknown): AssistantPreferences | null {
    if (typeof input !== "object" || input === null) return null;
    const value = input as Record<string, unknown>;
    const assistantName = typeof value.assistantName === "string" ? value.assistantName.trim() : "";
    const persona = value.persona;
    const verbosity = value.verbosity;
    const language = value.language;
    const encouragement = value.encouragement;
    const model = value.model === undefined ? DEFAULT_ASSISTANT_PREFERENCES.model : value.model;
    const thinkingLevel = value.thinkingLevel === undefined ? DEFAULT_ASSISTANT_PREFERENCES.thinkingLevel : value.thinkingLevel;
    // The model reference crosses a security boundary into provider selection.
    if (!isValidModelRef(model)) return null;
    if (thinkingLevel !== "default" && !THINKING_LEVELS.includes(thinkingLevel as ThinkingLevel)) return null;
    if (
        assistantName.length < 1 ||
        assistantName.length > 40 ||
        [...assistantName].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
        !["patient", "socratic", "coach"].includes(persona as string) ||
        !["concise", "balanced", "detailed"].includes(verbosity as string) ||
        language !== "cs" ||
        typeof encouragement !== "boolean"
    ) return null;
    return {
        assistantName,
        persona: persona as AssistantPersona,
        verbosity: verbosity as AssistantVerbosity,
        language: "cs",
        encouragement,
        model,
        thinkingLevel: thinkingLevel as ThinkingLevel | "default",
    };
}

export function parseCookies(header: string | undefined): Record<string, string> {
    if (!header) return {};
    return Object.fromEntries(header.split(";").flatMap(part => {
        const separator = part.indexOf("=");
        if (separator < 0) return [];
        return [[part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1).trim())]];
    }));
}

export class HraiStore {
    private data: StoreData = emptyData();
    private loaded = false;
    private writeQueue: Promise<void> = Promise.resolve();
    private readonly filePath: string;
    /**
     * Unspent invites, keyed by hash like resets. A file of their own, read and written on
     * every use rather than held in memory, so an invite made from the command line while the
     * server runs is neither missed by it nor overwritten by its next save.
     */
    private readonly invitesPath: string;
    private inviteQueue: Promise<unknown> = Promise.resolve();

    constructor(dataDirectory = process.env.HRAI_DATA_DIR ?? ".hrai-data") {
        this.filePath = join(dataDirectory, "store.json");
        this.invitesPath = join(dataDirectory, "invites.json");
    }

    private updateInvites<T>(change: (invites: Record<string, InviteRecord>) => T): Promise<T> {
        const result = this.inviteQueue.then(async () => {
            let invites: Record<string, InviteRecord> = {};
            try {
                invites = JSON.parse(await readFile(this.invitesPath, "utf8")) as Record<string, InviteRecord>;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            const before = JSON.stringify(invites);
            const value = change(invites);
            const after = JSON.stringify(invites, null, 2);
            if (JSON.stringify(invites) !== before) {
                await mkdir(dirname(this.invitesPath), { recursive: true });
                await writeFile(`${this.invitesPath}.tmp`, after, { encoding: "utf8", mode: 0o600 });
                await rename(`${this.invitesPath}.tmp`, this.invitesPath);
            }
            return value;
        });
        this.inviteQueue = result.catch(() => undefined);
        return result;
    }

    async load(): Promise<void> {
        if (this.loaded) return;
        try {
            const raw = await readFile(this.filePath, "utf8");
            this.data = JSON.parse(raw) as StoreData;
            // Profiles written before a preference existed lack that key entirely. Filling the
            // defaults here means the rest of the server can read preferences as a whole object
            // instead of every caller guarding for a field that predates it.
            // Stores written before password reset existed have no resets map at all.
            this.data.resets = (this.data as Partial<StoreData>).resets ?? {};
            for (const user of this.data.users) {
                // A profile saved before pi was the only backend carried a backend name and a
                // model per backend; only a model chosen for pi still means anything.
                const legacy = user.assistantPreferences as Partial<AssistantPreferences> & {
                    modelBackend?: string; modelByBackend?: Record<string, string>;
                };
                const { modelBackend, modelByBackend, ...kept } = legacy;
                const piModel = modelByBackend?.pi;
                const carried = modelBackend === "pi" && isValidModelRef(piModel) ? { model: piModel } : {};
                user.assistantPreferences = {
                    ...DEFAULT_ASSISTANT_PREFERENCES,
                    ...carried,
                    ...kept,
                };
            }
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            this.data = emptyData();
        }
        this.loaded = true;
    }

    private async persist(): Promise<void> {
        const snapshot = JSON.stringify(this.data, null, 2);
        const directory = dirname(this.filePath);
        this.writeQueue = this.writeQueue.then(async () => {
            await mkdir(directory, { recursive: true });
            const temporaryPath = `${this.filePath}.tmp`;
            await writeFile(temporaryPath, snapshot, "utf8");
            await rename(temporaryPath, this.filePath);
        });
        return this.writeQueue;
    }

    private requireLoaded(): void {
        if (!this.loaded) throw new Error("HraiStore.load() must complete before use");
    }

    /**
     * Issues a single-use invite to register one profile.
     * @param options What the invite grants.
     * @param options.role The role the new profile gets.
     * @param options.ttlMs How long the invite stays valid; two weeks by default.
     * @returns The invite code. Only its hash is stored.
     */
    async createInvite(options: { role: Role; ttlMs?: number }): Promise<string> {
        if (!ROLES.includes(options.role)) throw new Error(`unknown role ${String(options.role)}`);
        const token = randomBytes(18).toString("base64url");
        await this.updateInvites((invites) => {
            const now = Date.now();
            for (const [key, invite] of Object.entries(invites)) {
                if (invite.expiresAt <= now) delete invites[key];
            }
            invites[sessionKey(token)] = { role: options.role, expiresAt: now + (options.ttlMs ?? INVITE_TTL_MS) };
        });
        return token;
    }

    /**
     * Spends an invite.
     * @param invite The invite code.
     * @returns The role it grants, or null when it is unknown, spent or expired.
     */
    private spendInvite(invite: unknown): Promise<Role | null> {
        return this.updateInvites((invites) => {
            if (typeof invite !== "string" || !invite) return null;
            const key = sessionKey(invite);
            const record = invites[key];
            if (!record) return null;
            delete invites[key];
            return record.expiresAt > Date.now() ? record.role : null;
        });
    }

    /**
     * Registers a profile.
     * @param username Login name.
     * @param password Plain-text password; only its scrypt hash is kept.
     * @param displayName Name shown in the editor.
     * @param email Optional recovery address.
     * @param invite An invite code; when given it must be live, it is spent, and its role is
     *     the profile's. Whether one is required is the caller's policy.
     * @returns The new profile, signed in.
     * @throws {Error} invalid_invite when the invite is unknown, spent or expired.
     */
    async createUser(
        username: string,
        password: string,
        displayName?: string,
        email?: string,
        invite?: unknown,
    ): Promise<AuthenticatedUser> {
        this.requireLoaded();
        const normalizedUsername = validateUsername(username);
        if (!normalizedUsername) throw new Error("invalid_username");
        if (!validatePassword(password)) throw new Error("invalid_password");
        const passwordHash = await this.hashPassword(password);
        if (this.data.users.some(user => user.username === normalizedUsername)) throw new Error("username_taken");
        const normalizedEmail = email === undefined || email === "" ? null : validateEmail(email);
        if (normalizedEmail === null && email !== undefined && email !== "") throw new Error("invalid_email");
        // Spent only once everything else is valid, so a typo in the password does not burn it.
        const role = invite === undefined ? "child" : await this.spendInvite(invite);
        if (role === null) throw new Error("invalid_invite");
        // The invite was awaited; the same username may have been taken meanwhile.
        if (this.data.users.some(user => user.username === normalizedUsername)) throw new Error("username_taken");
        const user: UserRecord = {
            id: `u${randomBytes(12).toString("hex")}`,
            username: normalizedUsername,
            displayName: typeof displayName === "string" && displayName.trim() ? displayName.trim().slice(0, 80) : normalizedUsername,
            ...(normalizedEmail ? { email: normalizedEmail } : {}),
            passwordHash,
            role,
            assistantPreferences: { ...DEFAULT_ASSISTANT_PREFERENCES },
            createdAt: now(),
        };
        this.data.users.push(user);
        const sessionToken = this.createSession(user.id);
        await this.persist();
        return { ...publicUser(user), sessionToken };
    }

    async authenticate(username: string, password: string): Promise<AuthenticatedUser | null> {
        this.requireLoaded();
        const normalizedUsername = validateUsername(username);
        if (!normalizedUsername || !validatePassword(password)) return null;
        const user = this.data.users.find(candidate => candidate.username === normalizedUsername);
        if (!user || !(await this.verifyPassword(password, user.passwordHash))) return null;
        const sessionToken = this.createSession(user.id);
        await this.persist();
        return { ...publicUser(user), sessionToken };
    }

    private createSession(userId: string): string {
        const token = randomBytes(32).toString("base64url");
        this.data.sessions[sessionKey(token)] = { userId, expiresAt: Date.now() + SESSION_TTL_MS };
        return token;
    }

    async userForSession(token: string | undefined): Promise<AuthenticatedUser | null> {
        this.requireLoaded();
        if (!token) return null;
        const session = this.data.sessions[sessionKey(token)];
        if (!session) return null;
        if (session.expiresAt <= Date.now()) {
            delete this.data.sessions[sessionKey(token)];
            await this.persist();
            return null;
        }
        const user = this.data.users.find(candidate => candidate.id === session.userId);
        return user ? { ...publicUser(user), sessionToken: token } : null;
    }

    async logout(token: string | undefined): Promise<void> {
        this.requireLoaded();
        if (token && this.data.sessions[sessionKey(token)]) {
            delete this.data.sessions[sessionKey(token)];
            await this.persist();
        }
    }

    /**
     * Sets a new password for an existing profile and ends that profile's sessions.
     *
     * Signing the sessions out is the point of a reset: whoever prompted it must not stay
     * signed in on a device the owner has lost control of.
     * @param username Profile to reset.
     * @param password The new password.
     * @returns True when the profile existed and the password was replaced.
     * @throws {Error} invalid_password when the new password fails the same rules as registration.
     */
    async resetPassword(username: string, password: string): Promise<boolean> {
        this.requireLoaded();
        const normalizedUsername = validateUsername(username);
        if (!normalizedUsername) return false;
        if (!validatePassword(password)) throw new Error("invalid_password");
        const user = this.data.users.find(candidate => candidate.username === normalizedUsername);
        if (!user) return false;
        user.passwordHash = await this.hashPassword(password);
        for (const [key, session] of Object.entries(this.data.sessions)) {
            if (session.userId === user.id) delete this.data.sessions[key];
        }
        await this.persist();
        return true;
    }

    /**
     * Sets or clears the recovery address on a profile.
     * @param userId Whose profile.
     * @param email The new address, or an empty string to remove it.
     * @returns The updated profile, or null when the address is unusable or the profile is gone.
     */
    async setEmail(userId: string, email: unknown): Promise<PublicUser | null> {
        this.requireLoaded();
        const user = this.data.users.find(candidate => candidate.id === userId);
        if (!user) return null;
        if (email === "") {
            delete user.email;
            await this.persist();
            return publicUser(user);
        }
        const normalized = validateEmail(email);
        if (!normalized) return null;
        user.email = normalized;
        await this.persist();
        return publicUser(user);
    }

    /**
     * Issues a single-use reset token for whoever owns an identifier.
     *
     * Returns null for an unknown profile and for one with no recovery address, and the
     * caller must answer the same either way: a different answer would tell a stranger
     * which usernames exist here.
     * @param identifier A username or a recovery address.
     * @returns The token and the address to send it to, or null when there is nowhere to send it.
     */
    async createPasswordReset(identifier: unknown): Promise<{ token: string; email: string; displayName: string } | null> {
        this.requireLoaded();
        if (typeof identifier !== "string") return null;
        const normalized = identifier.trim().toLowerCase();
        const user = this.data.users.find(candidate => (
            candidate.username === normalized || (candidate.email !== undefined && candidate.email === normalized)
        ));
        // A profile that signs in through the provider has no password to reset, and a reset
        // must not give it one: that would open a passkey account to whoever reads the mail.
        if (!user?.email || user.oidcSubject) return null;
        // One live token per profile: a new request should retire the previous link.
        for (const [key, reset] of Object.entries(this.data.resets)) {
            if (reset.userId === user.id) delete this.data.resets[key];
        }
        const token = randomBytes(32).toString("base64url");
        this.data.resets[sessionKey(token)] = { userId: user.id, expiresAt: Date.now() + RESET_TTL_MS };
        await this.persist();
        return { token, email: user.email, displayName: user.displayName };
    }

    /**
     * Spends a reset token on a new password.
     * @param token The token from the emailed link.
     * @param password The new password.
     * @returns True when the token was live and the password was replaced.
     * @throws {Error} invalid_password when the new password fails the registration rules.
     */
    async consumePasswordReset(token: unknown, password: string): Promise<boolean> {
        this.requireLoaded();
        if (typeof token !== "string" || !token) return false;
        const key = sessionKey(token);
        const reset = this.data.resets[key];
        if (!reset) return false;
        delete this.data.resets[key];
        if (reset.expiresAt <= Date.now()) {
            await this.persist();
            return false;
        }
        const user = this.data.users.find(candidate => candidate.id === reset.userId);
        if (!user) {
            await this.persist();
            return false;
        }
        if (!validatePassword(password)) {
            await this.persist();
            throw new Error("invalid_password");
        }
        user.passwordHash = await this.hashPassword(password);
        for (const [sessionId, session] of Object.entries(this.data.sessions)) {
            if (session.userId === user.id) delete this.data.sessions[sessionId];
        }
        await this.persist();
        return true;
    }

    /**
     * Lists the profiles on this server.
     * @returns Usernames, oldest first.
     */
    listUsernames(): string[] {
        this.requireLoaded();
        return this.data.users.map(user => user.username);
    }

    /**
     * Signs in the profile an OpenID identity belongs to, creating it on first sign-in.
     *
     * The provider is the authority on who may use hrai and who is a parent, so the role
     * follows its group claim on every sign-in. Nothing else the provider knows (the email
     * address included) is kept.
     * @param identity Who the provider says signed in.
     * @param identity.subject Issuer and subject.
     * @param identity.usernameHint The provider's username, made unique here when taken.
     * @param identity.displayName The name to show.
     * @param identity.role The role the provider's groups grant.
     * @returns The profile, signed in.
     */
    async signInWithOidc(identity: { subject: string; usernameHint: string; displayName: string; role: Role }): Promise<AuthenticatedUser> {
        this.requireLoaded();
        let user = this.data.users.find(candidate => candidate.oidcSubject === identity.subject);
        if (user) {
            user.role = identity.role;
        } else {
            const base = (identity.usernameHint.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 28) || "hrac").padEnd(3, "0");
            let username = base;
            for (let suffix = 2; this.data.users.some(candidate => candidate.username === username); suffix += 1) {
                username = `${base}${suffix}`;
            }
            user = {
                id: `u${randomBytes(12).toString("hex")}`,
                username,
                displayName: identity.displayName.slice(0, 80) || username,
                passwordHash: "",
                oidcSubject: identity.subject,
                role: identity.role,
                assistantPreferences: { ...DEFAULT_ASSISTANT_PREFERENCES },
                createdAt: now(),
            };
            this.data.users.push(user);
        }
        const sessionToken = this.createSession(user.id);
        await this.persist();
        return { ...publicUser(user), sessionToken };
    }

    /**
     * Changes what a profile may manage.
     * @param username Profile to change.
     * @param role The new role.
     * @returns True when the profile existed.
     */
    async setRole(username: string, role: Role): Promise<boolean> {
        this.requireLoaded();
        if (!ROLES.includes(role)) throw new Error(`unknown role ${String(role)}`);
        const user = this.data.users.find(candidate => candidate.username === validateUsername(username));
        if (!user) return false;
        user.role = role;
        await this.persist();
        return true;
    }

    async updateAssistantPreferences(userId: string, input: unknown): Promise<PublicUser | null> {
        this.requireLoaded();
        const preferences = sanitizeAssistantPreferences(input);
        if (!preferences) return null;
        const user = this.data.users.find(candidate => candidate.id === userId);
        if (!user) return null;
        user.assistantPreferences = preferences;
        await this.persist();
        return publicUser(user);
    }

    listProjects(userId: string): ReturnType<typeof projectSummary>[] {
        this.requireLoaded();
        return this.data.projects
            .filter(project => project.ownerId === userId)
            .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
            .map(projectSummary);
    }

    getProject(userId: string, id: string): ProjectRecord | null {
        this.requireLoaded();
        const project = this.data.projects.find(candidate => candidate.id === id && candidate.ownerId === userId);
        return project ? { ...project } : null;
    }

    async saveProject(userId: string, id: string | null, state: string, title?: string): Promise<ProjectRecord> {
        this.requireLoaded();
        const parsedState: unknown = JSON.parse(state);
        if (typeof parsedState !== "object" || parsedState === null || Array.isArray(parsedState)) {
            throw new Error("invalid_project");
        }
        const cleanTitle = typeof title === "string" && title.trim() ? title.trim().slice(0, 120) : "Untitled";
        const timestamp = now();
        if (id) {
            const project = this.data.projects.find(candidate => candidate.id === id && candidate.ownerId === userId);
            if (!project) throw new Error("project_not_found");
            project.state = state;
            project.title = cleanTitle === "Untitled" ? project.title : cleanTitle;
            project.updatedAt = timestamp;
            await this.persist();
            return { ...project };
        }
        const project: ProjectRecord = {
            id: String(this.data.nextProjectId++),
            ownerId: userId,
            title: cleanTitle,
            state,
            createdAt: timestamp,
            updatedAt: timestamp,
        };
        this.data.projects.push(project);
        await this.persist();
        return { ...project };
    }

    async deleteProject(userId: string, id: string): Promise<boolean> {
        this.requireLoaded();
        const index = this.data.projects.findIndex(project => project.id === id && project.ownerId === userId);
        if (index < 0) return false;
        this.data.projects.splice(index, 1);
        await this.persist();
        return true;
    }

    async saveAsset(userId: string, assetId: string, format: string, data: Uint8Array): Promise<void> {
        this.requireLoaded();
        this.data.assets[`${userId}:${assetId}.${format}`] = {
            ownerId: userId,
            format,
            data: Buffer.from(data).toString("base64"),
        };
        await this.persist();
    }

    getAsset(userId: string, assetId: string, format: string): Uint8Array | null {
        this.requireLoaded();
        const asset = this.data.assets[`${userId}:${assetId}.${format}`];
        return asset ? Uint8Array.from(Buffer.from(asset.data, "base64")) : null;
    }

    private async hashPassword(password: string): Promise<string> {
        const salt = randomBytes(16);
        const derived = (await scrypt(password, salt, PASSWORD_HASH_BYTES)) as Buffer;
        return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
    }

    private async verifyPassword(password: string, encoded: string): Promise<boolean> {
        const [, saltText, hashText] = encoded.split("$");
        if (!saltText || !hashText) return false;
        const expected = Buffer.from(hashText, "base64url");
        const actual = (await scrypt(password, Buffer.from(saltText, "base64url"), expected.length)) as Buffer;
        return expected.length === actual.length && timingSafeEqual(expected, actual);
    }
}
