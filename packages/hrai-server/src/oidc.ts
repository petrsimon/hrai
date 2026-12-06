/**
 * Signing in through an OpenID provider.
 *
 * On the public instance that provider is Pocket ID, where everyone signs in with a passkey and
 * accounts exist only by invitation. hrai is the relying party: the authorization code flow with
 * PKCE, state and nonce, all kept here in memory for ten minutes, so nothing about the flow
 * travels in a cookie. The provider's group claim decides who may use hrai and who is a parent.
 */
import * as client from "openid-client";
import type {Role} from "./store.ts";

const PENDING_TTL_MS = 10 * 60 * 1000;
/** Unfinished sign-ins kept at once; a flood of starts evicts the oldest, not memory. */
const MAX_PENDING = 1000;
const SCOPE = "openid profile email groups";

export interface OidcSettings {
    issuer: URL;
    clientId: string;
    /** Absent for a public client, which then relies on PKCE alone. */
    clientSecret?: string;
    redirectUri: string;
    /** Shown on the editor's sign-in button. */
    label: string;
    /** When set, only members of this group may sign in. */
    allowedGroup?: string;
    /** Members of this group are parents; everyone else is a child. */
    parentGroup?: string;
}

/** Who the provider says signed in. */
export interface OidcIdentity {
    /** Issuer and subject together: stable, and unique across providers. */
    subject: string;
    usernameHint: string;
    displayName: string;
    role: Role;
}

export class OidcLoginRefused extends Error {}

/**
 * Reads the provider settings.
 * @returns The settings, or null when `HRAI_OIDC_ISSUER` is unset.
 * @throws {Error} When an issuer is set but the rest is incomplete.
 */
export function oidcSettings(): OidcSettings | null {
    const issuer = process.env.HRAI_OIDC_ISSUER?.trim();
    if (!issuer) return null;
    const clientId = process.env.HRAI_OIDC_CLIENT_ID?.trim();
    if (!clientId) throw new Error("HRAI_OIDC_ISSUER is set but HRAI_OIDC_CLIENT_ID is not");
    const optional = (name: string): string | undefined => {
        const value = process.env[name]?.trim();
        return value === "" ? undefined : value;
    };
    const editor = optional("HRAI_EDITOR_URL");
    const redirectUri = optional("HRAI_OIDC_REDIRECT_URI") ??
        (editor ? `${editor.replace(/\/$/, "")}/api/auth/oidc/callback` : undefined);
    if (!redirectUri) throw new Error("HRAI_OIDC_ISSUER needs HRAI_OIDC_REDIRECT_URI or HRAI_EDITOR_URL");
    const clientSecret = optional("HRAI_OIDC_CLIENT_SECRET");
    const allowedGroup = optional("HRAI_OIDC_ALLOWED_GROUP");
    const parentGroup = optional("HRAI_OIDC_PARENT_GROUP");
    return {
        issuer: new URL(issuer),
        clientId,
        ...(clientSecret ? {clientSecret} : {}),
        redirectUri,
        label: optional("HRAI_OIDC_LABEL") ?? "Pocket ID",
        ...(allowedGroup ? {allowedGroup} : {}),
        ...(parentGroup ? {parentGroup} : {}),
    };
}

interface Pending {
    verifier: string;
    nonce: string;
    createdAt: number;
}

export class OidcLogin {
    readonly settings: OidcSettings;
    private readonly allowInsecureRequests: boolean;
    private configuration: Promise<client.Configuration> | null = null;
    private readonly pending = new Map<string, Pending>();

    /**
     * @param settings The provider.
     * @param options Test hooks.
     * @param options.allowInsecureRequests Talk to an `http:` issuer. Tests only.
     */
    constructor(settings: OidcSettings, options: {allowInsecureRequests?: boolean} = {}) {
        this.settings = settings;
        this.allowInsecureRequests = options.allowInsecureRequests ?? false;
    }

    /**
     * Begins a sign-in.
     * @returns Where to send the browser.
     */
    async start(): Promise<URL> {
        const configuration = await this.discover();
        const verifier = client.randomPKCECodeVerifier();
        const state = client.randomState();
        const nonce = client.randomNonce();
        this.prune();
        this.pending.set(state, {verifier, nonce, createdAt: Date.now()});
        return client.buildAuthorizationUrl(configuration, {
            redirect_uri: this.settings.redirectUri,
            scope: SCOPE,
            code_challenge: await client.calculatePKCECodeChallenge(verifier),
            code_challenge_method: "S256",
            state,
            nonce,
        });
    }

    /**
     * Completes a sign-in from the provider's redirect.
     * @param callbackUrl The URL the browser came back to, as the provider sent it.
     * @returns Who signed in.
     * @throws {OidcLoginRefused} When the person is not in the allowed group.
     * @throws {Error} When the state is unknown or the provider's answer does not check out.
     */
    async finish(callbackUrl: URL): Promise<OidcIdentity> {
        const state = callbackUrl.searchParams.get("state") ?? "";
        const pending = this.pending.get(state);
        // Spent on first use, success or not: a replayed callback must not get a second try.
        this.pending.delete(state);
        if (!pending || Date.now() - pending.createdAt > PENDING_TTL_MS) throw new Error("unknown or expired sign-in state");
        // The token request must name the registered redirect URI, not whatever host the proxy
        // forwarded, so the callback's query is moved onto it.
        const current = new URL(this.settings.redirectUri);
        current.search = callbackUrl.search;
        const tokens = await client.authorizationCodeGrant(await this.discover(), current, {
            pkceCodeVerifier: pending.verifier,
            expectedState: state,
            expectedNonce: pending.nonce,
            idTokenExpected: true,
        });
        const claims = tokens.claims();
        if (!claims) throw new Error("the provider returned no ID token");
        const groups = Array.isArray(claims.groups) ? claims.groups.filter((group): group is string => typeof group === "string") : [];
        if (this.settings.allowedGroup && !groups.includes(this.settings.allowedGroup)) {
            throw new OidcLoginRefused(`not in group ${this.settings.allowedGroup}`);
        }
        const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
        const usernameHint = text(claims.preferred_username) || text(claims.nickname) || "hrac";
        return {
            subject: `${claims.iss}|${claims.sub}`,
            usernameHint,
            displayName: text(claims.name) || text(claims.given_name) || usernameHint,
            role: this.settings.parentGroup && groups.includes(this.settings.parentGroup) ? "parent" : "child",
        };
    }

    private discover(): Promise<client.Configuration> {
        if (!this.configuration) {
            const {issuer, clientId, clientSecret} = this.settings;
            this.configuration = client.discovery(
                issuer,
                clientId,
                clientSecret,
                clientSecret ? client.ClientSecretBasic(clientSecret) : client.None(),
                this.allowInsecureRequests ? {execute: [client.allowInsecureRequests]} : undefined,
            );
            // A provider that was down at the first sign-in must not stay broken until restart.
            this.configuration.catch(() => { this.configuration = null; });
        }
        return this.configuration;
    }

    private prune(): void {
        const now = Date.now();
        for (const [state, pending] of this.pending) {
            if (now - pending.createdAt > PENDING_TTL_MS || this.pending.size >= MAX_PENDING) this.pending.delete(state);
            else break;
        }
    }
}
