/**
 * Signing in through an OpenID provider (Pocket ID on the public instance): the server is the
 * relying party, keeps the PKCE verifier and nonce itself, and maps the provider's subject to
 * one hrai profile.
 */
import {createServer, type Server} from "node:http";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {handleApiRequest} from "../src/api.ts";
import {OidcLogin, oidcSettings} from "../src/oidc.ts";
import {HraiStore} from "../src/store.ts";
import {startFakeOidc, type FakeIdentity, type FakeOidc} from "./helpers/fake-oidc.ts";

vi.mock("../src/mailer.ts", () => ({
    sendPasswordReset: vi.fn(() => Promise.resolve()),
}));

const EDITOR = "https://hrai.example.cz";
const CLIENT_ID = "hrai";
const PREVIOUS_ENV = {...process.env};

let directory: string;
let server: Server;
let baseUrl: string;
let store: HraiStore;
let idp: FakeOidc;

async function get(path: string, cookie?: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {redirect: "manual", headers: cookie ? {Cookie: cookie} : {}});
}

/**
 * Runs the whole redirect dance for one identity.
 * @param identity Who the provider says signed in.
 * @returns The callback's response.
 */
async function signIn(identity: FakeIdentity): Promise<Response> {
    const start = await get("/api/auth/oidc/start");
    const location = new URL(start.headers.get("location") ?? "");
    idp.next = {identity, nonce: location.searchParams.get("nonce") ?? ""};
    return get(`/api/auth/oidc/callback?code=abc&state=${location.searchParams.get("state") ?? ""}`);
}

function sessionCookie(response: Response): string {
    return response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
}

async function me(response: Response): Promise<Record<string, unknown> | null> {
    return (await get("/api/auth/me", sessionCookie(response))).json() as Promise<Record<string, unknown> | null>;
}

beforeAll(async () => {
    idp = await startFakeOidc(CLIENT_ID);
    Object.assign(process.env, {
        HRAI_PUBLIC: "1",
        HRAI_ALLOWED_ORIGINS: EDITOR,
        HRAI_EDITOR_URL: EDITOR,
        HRAI_OIDC_ISSUER: idp.issuer,
        HRAI_OIDC_CLIENT_ID: CLIENT_ID,
        HRAI_OIDC_CLIENT_SECRET: "secret",
        HRAI_OIDC_PARENT_GROUP: "hrai-parents",
        HRAI_OIDC_ALLOWED_GROUP: "hrai",
    });
    directory = await mkdtemp(join(tmpdir(), "hrai-oidc-"));
    store = new HraiStore(directory);
    await store.load();
    const settings = oidcSettings();
    if (!settings) throw new Error("OIDC settings missing");
    const oidc = new OidcLogin(settings, {allowInsecureRequests: true});
    server = createServer((request, response) => void handleApiRequest(request, response, store, {oidc}));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
    idp.next = null;
});

afterAll(async () => {
    process.env = PREVIOUS_ENV;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await idp.close();
    await rm(directory, {recursive: true, force: true});
});

describe("OIDC settings", () => {
    it("are absent without an issuer, and refuse half a configuration", () => {
        const saved = process.env.HRAI_OIDC_ISSUER;
        delete process.env.HRAI_OIDC_ISSUER;
        expect(oidcSettings()).toBeNull();
        process.env.HRAI_OIDC_ISSUER = saved;
        const clientId = process.env.HRAI_OIDC_CLIENT_ID;
        delete process.env.HRAI_OIDC_CLIENT_ID;
        expect(() => oidcSettings()).toThrow(/HRAI_OIDC_CLIENT_ID/);
        process.env.HRAI_OIDC_CLIENT_ID = clientId;
        expect(oidcSettings()?.redirectUri).toBe(`${EDITOR}/api/auth/oidc/callback`);
    });
});

describe("sign-in through an OpenID provider", () => {
    it("tells the editor which sign-in options exist", async () => {
        expect(await (await get("/api/auth/options")).json()).toEqual({
            passwordLogin: false,
            registration: "invite",
            oidc: {label: "Pocket ID"},
        });
    });

    it("sends the browser to the provider with PKCE, state and nonce", async () => {
        const response = await get("/api/auth/oidc/start");
        expect(response.status).toBe(302);
        const location = new URL(response.headers.get("location") ?? "");
        expect(`${location.origin}${location.pathname}`).toBe(`${idp.issuer}/authorize`);
        expect(location.searchParams.get("client_id")).toBe(CLIENT_ID);
        expect(location.searchParams.get("redirect_uri")).toBe(`${EDITOR}/api/auth/oidc/callback`);
        expect(location.searchParams.get("code_challenge_method")).toBe("S256");
        expect(location.searchParams.get("scope")).toBe("openid profile email groups");
        expect(location.searchParams.get("state")).toBeTruthy();
        expect(location.searchParams.get("nonce")).toBeTruthy();
    });

    it("creates a child profile on first sign-in and returns to the editor signed in", async () => {
        const response = await signIn({sub: "s-ema", preferred_username: "ema", name: "Ema", groups: ["hrai"]});
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(`${EDITOR}/`);
        expect(response.headers.get("set-cookie")).toMatch(/^__Host-hrai_session=.+; Secure$/);
        expect(await me(response)).toMatchObject({username: "ema", displayName: "Ema", role: "child"});
        expect(idp.tokenRequests.at(-1)?.get("code_verifier")).toBeTruthy();
    });

    it("signs the same person in to the same profile next time", async () => {
        const first = await me(await signIn({sub: "s-honza", preferred_username: "honza", groups: ["hrai"]}));
        const second = await me(await signIn({sub: "s-honza", preferred_username: "honza", groups: ["hrai"]}));
        expect(second?.id).toBe(first?.id);
    });

    it("gives a different person with a taken username a username of their own", async () => {
        const other = await me(await signIn({sub: "s-ema-2", preferred_username: "ema", groups: ["hrai"]}));
        expect(other?.username).toBe("ema2");
    });

    it("makes members of the parent group parents, and follows the group on later sign-ins", async () => {
        expect(await me(await signIn({sub: "s-mum", preferred_username: "mum", groups: ["hrai", "hrai-parents"]})))
            .toMatchObject({role: "parent"});
        expect(await me(await signIn({sub: "s-mum", preferred_username: "mum", groups: ["hrai"]})))
            .toMatchObject({role: "child"});
    });

    it("turns away someone outside the allowed group", async () => {
        const response = await signIn({sub: "s-stranger", preferred_username: "stranger", groups: ["other"]});
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(`${EDITOR}/?hrai-login-error=not_allowed`);
        expect(response.headers.get("set-cookie")).toBeNull();
    });

    it("refuses a callback whose state it did not issue, and a state used twice", async () => {
        const unknown = await get("/api/auth/oidc/callback?code=abc&state=forged");
        expect(unknown.headers.get("location")).toBe(`${EDITOR}/?hrai-login-error=login_failed`);

        const start = await get("/api/auth/oidc/start");
        const location = new URL(start.headers.get("location") ?? "");
        idp.next = {identity: {sub: "s-twice", groups: ["hrai"]}, nonce: location.searchParams.get("nonce") ?? ""};
        const callback = `/api/auth/oidc/callback?code=abc&state=${location.searchParams.get("state") ?? ""}`;
        expect((await get(callback)).headers.get("set-cookie")).toBeTruthy();
        expect((await get(callback)).headers.get("location")).toBe(`${EDITOR}/?hrai-login-error=login_failed`);
    });

    it("refuses an ID token whose nonce does not match", async () => {
        const start = await get("/api/auth/oidc/start");
        const location = new URL(start.headers.get("location") ?? "");
        idp.next = {identity: {sub: "s-replay", groups: ["hrai"]}, nonce: "someone-elses"};
        const response = await get(`/api/auth/oidc/callback?code=abc&state=${location.searchParams.get("state") ?? ""}`);
        expect(response.headers.get("location")).toBe(`${EDITOR}/?hrai-login-error=login_failed`);
    });

    it("never lets a password or a reset mail into a profile that signs in with a passkey", async () => {
        await signIn({sub: "s-pavel", preferred_username: "pavel", email: "pavel@example.com", groups: ["hrai"]});
        expect(await store.authenticate("pavel", "anything-at-all")).toBeNull();
        expect(await store.createPasswordReset("pavel")).toBeNull();
    });
});
