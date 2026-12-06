import {afterEach, describe, expect, it} from "vitest";
import {clientAddress, deploymentPolicy, isOriginAllowed} from "../src/public-mode.ts";

const ENV_KEYS = [
    "HRAI_PUBLIC", "HRAI_REGISTRATION", "HRAI_PASSWORD_LOGIN", "HRAI_AI_PROVIDERS", "HRAI_CREDENTIAL_KEY", "HRAI_TRUST_PROXY",
    "HRAI_ALLOWED_ORIGINS",
] as const;

afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
});

describe("deployment policy", () => {
    it("leaves a local deployment as it was", () => {
        const policy = deploymentPolicy();
        expect(policy.public).toBe(false);
        expect(policy.registration).toBe("open");
        expect(policy.sessionCookie).toBe("hrai_session");
        expect(policy.allowsProvider("openai-codex")).toBe(true);
        expect(policy.allowsProvider("llama")).toBe(true);
    });

    it("closes registration, secures the cookie and turns AI off on a public instance", () => {
        process.env.HRAI_PUBLIC = "1";
        const policy = deploymentPolicy();
        expect(policy.public).toBe(true);
        expect(policy.registration).toBe("invite");
        expect(policy.sessionCookie).toBe("__Host-hrai_session");
        expect(policy.allowsProvider("openai-codex")).toBe(false);
        expect(policy.allowsProvider("llama")).toBe(false);
        expect(policy.aiEnabled).toBe(false);
    });

    it("allows only the listed providers when a public instance turns AI on", () => {
        process.env.HRAI_PUBLIC = "1";
        process.env.HRAI_AI_PROVIDERS = "openrouter, openai ";
        const policy = deploymentPolicy();
        expect(policy.aiEnabled).toBe(true);
        expect(policy.allowsProvider("openrouter")).toBe(true);
        expect(policy.allowsProvider("openai")).toBe(true);
        expect(policy.allowsProvider("anthropic")).toBe(false);
    });

    it("allows only key logins on a public instance, never consumer-subscription OAuth", () => {
        process.env.HRAI_AI_PROVIDERS = "anthropic,openai-codex";
        expect(deploymentPolicy().allowsLogin("anthropic", "oauth")).toBe(true);
        process.env.HRAI_PUBLIC = "1";
        const policy = deploymentPolicy();
        expect(policy.allowsLogin("anthropic", "api_key")).toBe(true);
        expect(policy.allowsLogin("anthropic", "oauth")).toBe(false);
        expect(policy.allowsLogin("openai-codex", "oauth")).toBe(false);
        expect(policy.allowsSubscriptions).toBe(false);
        expect(policy.allowsLogin("openrouter", "api_key")).toBe(false);
    });

    it("signs in with passwords locally, and publicly only when asked to", () => {
        expect(deploymentPolicy().passwordLogin).toBe(true);
        process.env.HRAI_PUBLIC = "1";
        expect(deploymentPolicy().passwordLogin).toBe(false);
        process.env.HRAI_PASSWORD_LOGIN = "on";
        expect(deploymentPolicy().passwordLogin).toBe(true);
        process.env.HRAI_PASSWORD_LOGIN = "sometimes";
        expect(() => deploymentPolicy()).toThrow(/HRAI_PASSWORD_LOGIN/);
    });

    it("accepts an explicit registration mode and rejects an unknown one", () => {
        process.env.HRAI_REGISTRATION = "closed";
        expect(deploymentPolicy().registration).toBe("closed");
        process.env.HRAI_REGISTRATION = "maybe";
        expect(() => deploymentPolicy()).toThrow(/HRAI_REGISTRATION/);
    });

    it("refuses open registration on a public instance", () => {
        process.env.HRAI_PUBLIC = "1";
        process.env.HRAI_REGISTRATION = "open";
        expect(() => deploymentPolicy()).toThrow(/HRAI_REGISTRATION/);
    });
});

describe("origins", () => {
    it("accepts loopback origins locally and only configured ones publicly", () => {
        expect(isOriginAllowed("http://localhost:8601")).toBe(true);
        expect(isOriginAllowed("https://hry.example.cz")).toBe(false);
        process.env.HRAI_PUBLIC = "1";
        process.env.HRAI_ALLOWED_ORIGINS = "https://hrai.example.cz";
        expect(isOriginAllowed("https://hrai.example.cz")).toBe(true);
        expect(isOriginAllowed("http://localhost:8601")).toBe(false);
        expect(isOriginAllowed("https://hry.example.cz")).toBe(false);
        expect(isOriginAllowed(undefined)).toBe(false);
    });
});

describe("client address", () => {
    it("uses the socket address unless a proxy is trusted", () => {
        const request = {headers: {"x-forwarded-for": "1.2.3.4, 10.0.0.9"}, socket: {remoteAddress: "172.18.0.2"}};
        expect(clientAddress(request)).toBe("172.18.0.2");
        process.env.HRAI_TRUST_PROXY = "1";
        // The proxy appends the peer it saw; anything left of that is the client's own claim.
        expect(clientAddress(request)).toBe("10.0.0.9");
    });
});

describe("server start", () => {
    it("refuses to start with half an OpenID configuration instead of failing each sign-in", async () => {
        const {startServer} = await import("../src/server.ts");
        process.env.HRAI_OIDC_ISSUER = "https://id.hrai.cloud";
        try {
            expect(() => startServer(0)).toThrow(/HRAI_OIDC_CLIENT_ID/);
        } finally {
            delete process.env.HRAI_OIDC_ISSUER;
        }
    });
});
