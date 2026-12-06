/**
 * What a deployment allows, read from the environment.
 *
 * A local deployment (one family, one machine, often a GPU and llama.cpp) keeps the open
 * defaults it has always had. `HRAI_PUBLIC=1` marks an instance reachable from the internet:
 * registration needs an invite, the session cookie is `__Host-` and always `Secure`, mutating
 * requests and sockets must come from a configured origin, and no model provider is reachable
 * unless `HRAI_AI_PROVIDERS` names it.
 *
 * The environment is read on every call rather than once at start, so a test can change it
 * between cases and a misconfiguration is reported where it is used.
 */
import type {IncomingMessage} from "node:http";

export type RegistrationMode = "open" | "invite" | "closed";

const REGISTRATION_MODES: readonly RegistrationMode[] = ["open", "invite", "closed"];

const LOCAL_SESSION_COOKIE = "hrai_session";
const PUBLIC_SESSION_COOKIE = "__Host-hrai_session";

export interface DeploymentPolicy {
    public: boolean;
    registration: RegistrationMode;
    /**
     * Whether profiles sign in with a username and password at all. Off on a public instance
     * unless asked for: there everyone signs in with a passkey through the OpenID provider.
     */
    passwordLogin: boolean;
    /** Name of the session cookie; `__Host-` on a public instance so no subdomain can set it. */
    sessionCookie: string;
    /** Whether the session cookie carries `Secure` regardless of how the request arrived. */
    alwaysSecureCookie: boolean;
    /** Whether any model provider is reachable at all. */
    aiEnabled: boolean;
    allowsProvider(providerId: string): boolean;
    /**
     * Whether a subscription (OAuth) credential may answer a call.
     *
     * Consumer-subscription logins (Claude Pro/Max, Gemini CLI, a ChatGPT plan through Codex)
     * are licensed to their owner's own use; Anthropic's and Google's terms forbid serving them
     * through another product. A public instance therefore takes metered API keys only.
     */
    allowsSubscriptions: boolean;
    allowsLogin(providerId: string, type: "oauth" | "api_key"): boolean;
    /** Whether only a parent may add or remove provider credentials. */
    parentManagesCredentials: boolean;
}

function flag(name: string): boolean {
    return ["1", "true", "yes", "on"].includes((process.env[name] ?? "").trim().toLowerCase());
}

function list(name: string): string[] | null {
    const raw = process.env[name];
    if (raw === undefined) return null;
    return raw.split(",").map(value => value.trim()).filter(Boolean);
}

/**
 * Reads the deployment policy.
 * @returns The policy for this process's environment.
 * @throws {Error} When the environment asks for something a public instance must not do.
 */
export function deploymentPolicy(): DeploymentPolicy {
    const isPublic = flag("HRAI_PUBLIC");
    const configuredRegistration = process.env.HRAI_REGISTRATION?.trim();
    if (configuredRegistration !== undefined && !REGISTRATION_MODES.includes(configuredRegistration as RegistrationMode)) {
        throw new Error(`HRAI_REGISTRATION must be one of ${REGISTRATION_MODES.join(", ")}, not "${configuredRegistration}"`);
    }
    const registration = (configuredRegistration as RegistrationMode | undefined) ?? (isPublic ? "invite" : "open");
    if (isPublic && registration === "open") {
        throw new Error("HRAI_REGISTRATION=open is not allowed with HRAI_PUBLIC: use invite or closed");
    }

    const passwordSetting = process.env.HRAI_PASSWORD_LOGIN?.trim().toLowerCase();
    if (passwordSetting !== undefined && passwordSetting !== "on" && passwordSetting !== "off") {
        throw new Error(`HRAI_PASSWORD_LOGIN must be on or off, not "${passwordSetting}"`);
    }
    const passwordLogin = passwordSetting === undefined ? !isPublic : passwordSetting === "on";

    const providers = list("HRAI_AI_PROVIDERS");
    // Locally an unset list means every provider pi knows; publicly it means none.
    const allowed = providers === null ? (isPublic ? new Set<string>() : null) : new Set(providers);

    const allowsProvider = (providerId: string): boolean => allowed === null || allowed.has(providerId);
    return {
        public: isPublic,
        registration,
        passwordLogin,
        sessionCookie: isPublic ? PUBLIC_SESSION_COOKIE : LOCAL_SESSION_COOKIE,
        alwaysSecureCookie: isPublic || process.env.HRAI_COOKIE_SECURE === "true",
        aiEnabled: allowed === null || allowed.size > 0,
        allowsProvider,
        allowsSubscriptions: !isPublic,
        allowsLogin: (providerId, type) => allowsProvider(providerId) && (type === "api_key" || !isPublic),
        parentManagesCredentials: isPublic,
    };
}

/**
 * Whether a browser origin may call the API with credentials or open a socket.
 *
 * Locally the editor runs on a loopback port of its own, so loopback origins are trusted. A
 * public instance shares its registrable domain with other sites (the games subdomain), which
 * the browser treats as same-site and sends the cookie from; only an exact configured origin
 * is trusted there.
 * @param origin The request's `Origin` header.
 * @returns True when the origin is trusted.
 */
export function isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return false;
    if ((list("HRAI_ALLOWED_ORIGINS") ?? []).includes(origin)) return true;
    if (flag("HRAI_PUBLIC")) return false;
    try {
        return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
    } catch {
        return false;
    }
}

/**
 * The address a request came from, for rate limiting.
 *
 * Behind a trusted reverse proxy (`HRAI_TRUST_PROXY=1`) every request arrives from the proxy,
 * so the client is the last `X-Forwarded-For` entry: the peer the proxy itself saw. Entries to
 * its left were supplied by the client and are not trusted.
 * @param request The incoming request, or a socket handshake's equivalent.
 * @param request.headers Its headers.
 * @param request.socket Its connection.
 * @param request.socket.remoteAddress The connection's peer address.
 * @returns An address string; `unknown` when none is available.
 */
export function clientAddress(request: Pick<IncomingMessage, "headers"> & {socket?: {remoteAddress?: string}}): string {
    if (flag("HRAI_TRUST_PROXY")) {
        const header = request.headers["x-forwarded-for"];
        const forwarded = (Array.isArray(header) ? header.join(",") : header ?? "").split(",").map(value => value.trim()).filter(Boolean);
        const last = forwarded.at(-1);
        if (last) return last;
    }
    return request.socket?.remoteAddress ?? "unknown";
}
