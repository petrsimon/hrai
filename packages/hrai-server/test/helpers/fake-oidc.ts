/**
 * A minimal OpenID provider for tests: discovery, keys, and a token endpoint that answers any
 * code with an ID token for whichever identity the test queued.
 */
import {createSign, generateKeyPairSync, type KeyObject} from "node:crypto";
import {createServer, type Server} from "node:http";

export interface FakeIdentity {
    sub: string;
    preferred_username?: string;
    name?: string;
    email?: string;
    groups?: string[];
}

export interface FakeOidc {
    issuer: string;
    /** The identity the next token exchange answers with, and the nonce it must echo. */
    next: {identity: FakeIdentity; nonce: string} | null;
    tokenRequests: URLSearchParams[];
    close(): Promise<void>;
}

function base64url(value: Buffer | string): string {
    return Buffer.from(value).toString("base64url");
}

function sign(privateKey: KeyObject, payload: object): string {
    const header = base64url(JSON.stringify({alg: "RS256", typ: "JWT", kid: "k1"}));
    const body = base64url(JSON.stringify(payload));
    const signature = createSign("RSA-SHA256").update(`${header}.${body}`).sign(privateKey);
    return `${header}.${body}.${base64url(signature)}`;
}

export async function startFakeOidc(clientId: string): Promise<FakeOidc> {
    const {privateKey, publicKey} = generateKeyPairSync("rsa", {modulusLength: 2048});
    const jwk = {...publicKey.export({format: "jwk"}), kid: "k1", alg: "RS256", use: "sig"};
    const state: FakeOidc = {issuer: "", next: null, tokenRequests: [], close: () => Promise.resolve()};
    const server: Server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", state.issuer);
        const json = (status: number, value: unknown): void => {
            response.writeHead(status, {"Content-Type": "application/json"});
            response.end(JSON.stringify(value));
        };
        if (url.pathname === "/.well-known/openid-configuration") {
            json(200, {
                issuer: state.issuer,
                authorization_endpoint: `${state.issuer}/authorize`,
                token_endpoint: `${state.issuer}/token`,
                jwks_uri: `${state.issuer}/jwks`,
                response_types_supported: ["code"],
                subject_types_supported: ["public"],
                id_token_signing_alg_values_supported: ["RS256"],
                code_challenge_methods_supported: ["S256"],
            });
            return;
        }
        if (url.pathname === "/jwks") {
            json(200, {keys: [jwk]});
            return;
        }
        if (url.pathname === "/token" && request.method === "POST") {
            let body = "";
            request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
            request.on("end", () => {
                state.tokenRequests.push(new URLSearchParams(body));
                const next = state.next;
                if (!next) {
                    json(400, {error: "invalid_grant"});
                    return;
                }
                const now = Math.floor(Date.now() / 1000);
                json(200, {
                    access_token: "access",
                    token_type: "Bearer",
                    expires_in: 3600,
                    id_token: sign(privateKey, {
                        iss: state.issuer, aud: clientId, iat: now, exp: now + 300, nonce: next.nonce, ...next.identity,
                    }),
                });
            });
            return;
        }
        json(404, {error: "not_found"});
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fake OIDC did not bind");
    state.issuer = `http://127.0.0.1:${address.port}`;
    state.close = () => new Promise((resolve) => server.close(() => resolve()));
    return state;
}
