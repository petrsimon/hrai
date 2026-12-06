import type { IncomingMessage, ServerResponse } from "node:http";
import { listProviders } from "./model-catalog.ts";
import { parseModelRef, runtimeFor } from "./pi-runtime.ts";
import { sendPasswordReset } from "./mailer.ts";
import { parseCookies, HraiStore, type AuthenticatedUser } from "./store.ts";
import {downloadPublicScratchProject} from "./scratch-project.ts";
import { clientAddress, deploymentPolicy, isOriginAllowed } from "./public-mode.ts";
import { RateLimiter } from "./rate-limit.ts";
import { OidcLogin, OidcLoginRefused, oidcSettings } from "./oidc.ts";

const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_ASSET_BYTES = 16 * 1024 * 1024;
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const AUTH_WINDOW_MS = 15 * 60 * 1000;
/** Sign-in, registration and reset requests from one address. Generous: a school shares one. */
const authByAddress = new RateLimiter({ limit: 60, windowMs: AUTH_WINDOW_MS });
/** Sign-in attempts at one profile, from anywhere: what stops a distributed password guess. */
const loginByUsername = new RateLimiter({ limit: 10, windowMs: AUTH_WINDOW_MS });
const PASSWORD_PATHS = new Set(["/api/auth/register", "/api/auth/login", "/api/auth/forgot", "/api/auth/reset"]);
const AUTH_PATHS = new Set([
    "/api/auth/register", "/api/auth/login", "/api/auth/forgot", "/api/auth/reset",
    "/api/auth/oidc/start", "/api/auth/oidc/callback",
]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function allowedOrigin(origin: string | undefined): string | null {
    return origin && isOriginAllowed(origin) ? origin : null;
}

function applyCors(request: IncomingMessage, response: ServerResponse): void {
    const origin = allowedOrigin(request.headers.origin);
    if (!origin) return;
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    response.setHeader("Vary", "Origin");
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
    const body = JSON.stringify(value);
    response.writeHead(status, JSON_HEADERS);
    response.end(body);
}

function sendText(response: ServerResponse, status: number, body: string, contentType: string): void {
    response.writeHead(status, { "Content-Type": contentType, "Cache-Control": "no-store" });
    response.end(body);
}

function sendBinary(response: ServerResponse, status: number, body: Uint8Array, contentType: string): void {
    response.writeHead(status, { "Content-Type": contentType, "Cache-Control": "no-store" });
    response.end(body);
}

function sendError(response: ServerResponse, status: number, code: string): void {
    sendJson(response, status, { error: code });
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
        size += buffer.byteLength;
        if (size > maxBytes) throw new Error("body_too_large");
        chunks.push(buffer);
    }
    return Buffer.concat(chunks);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
    const body = await readBody(request, MAX_JSON_BYTES);
    if (!body.length) throw new Error("invalid_json");
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("invalid_json");
    return parsed as Record<string, unknown>;
}

function sessionCookieHeader(value: string, maxAgeSeconds: number, request: IncomingMessage): string {
    const policy = deploymentPolicy();
    const secure = policy.alwaysSecureCookie || request.headers["x-forwarded-proto"] === "https";
    // `__Host-` requires Secure, Path=/ and no Domain; the browser drops the cookie otherwise.
    return `${policy.sessionCookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

function cookieHeader(token: string, request: IncomingMessage): string {
    return sessionCookieHeader(encodeURIComponent(token), 2592000, request);
}

function clearCookie(request: IncomingMessage): string {
    return sessionCookieHeader("", 0, request);
}

/**
 * The session token a request carries, under this deployment's cookie name.
 * @param cookieHeaderValue The request's `Cookie` header.
 * @returns The token, if any.
 */
export function sessionTokenFrom(cookieHeaderValue: string | undefined): string | undefined {
    return parseCookies(cookieHeaderValue)[deploymentPolicy().sessionCookie];
}

async function authenticatedUser(request: IncomingMessage, store: HraiStore): Promise<AuthenticatedUser | null> {
    return store.userForSession(sessionTokenFrom(request.headers.cookie));
}

function sendTooMany(response: ServerResponse, retryAfterSeconds: number): void {
    response.setHeader("Retry-After", String(retryAfterSeconds));
    sendError(response, 429, "too_many_attempts");
}

function userResponse(user: AuthenticatedUser | null): unknown {
    if (!user) return null;
    return {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        email: user.email ?? "",
        role: user.role,
        assistantPreferences: user.assistantPreferences,
    };
}

export interface ApiServices {
    /** Sign-in through an OpenID provider; absent when none is configured. */
    oidc?: OidcLogin | null;
}

let defaultOidc: { key: string; login: OidcLogin | null } | null = null;

/**
 * The OpenID sign-in for this process's environment, made once per configuration.
 * @returns The sign-in, or null when no provider is configured.
 */
function configuredOidc(): OidcLogin | null {
    const settings = oidcSettings();
    const key = JSON.stringify(settings);
    if (defaultOidc?.key !== key) defaultOidc = { key, login: settings ? new OidcLogin(settings) : null };
    return defaultOidc.login;
}

function redirect(response: ServerResponse, location: string): void {
    response.writeHead(302, { Location: location, "Cache-Control": "no-store" });
    response.end();
}

/**
 * The editor's own address, where a finished or failed sign-in lands.
 * @param request The incoming request, used when no editor URL is configured.
 * @returns The editor's base URL with a trailing slash.
 */
function editorUrl(request: IncomingMessage): string {
    const configured = process.env.HRAI_EDITOR_URL ?? "";
    return `${(configured || `http://${request.headers.host ?? "localhost"}`).replace(/\/$/, "")}/`;
}

/**
 * Where the child clicks the reset link back to.
 * @param request The incoming request, used when no editor URL is configured.
 * @param token The single-use token the child will spend on a new password.
 * @returns An absolute URL that opens the editor's set-a-new-password panel.
 */
function resetLink(request: IncomingMessage, token: string): string {
    const configured = process.env.HRAI_EDITOR_URL ?? "";
    const origin = configured === "" ?
        (allowedOrigin(request.headers.origin) ?? `http://${request.headers.host ?? "localhost"}`) :
        configured;
    return `${origin.replace(/\/$/, "")}/?hrai-reset=${encodeURIComponent(token)}`;
}

function projectIdFromPath(pathname: string): string | null {
    const match = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function assetFromPath(pathname: string): { id: string; format: string } | null {
    const match = /^\/api\/assets\/([a-fA-F0-9]{8,128})\.([a-z0-9]+)$/.exec(pathname);
    return match?.[1] && match[2] ? { id: match[1], format: match[2] } : null;
}

/**
 * Handles HRAI-owned identity, project data, assets, and assistant preferences.
 * @param request Incoming HTTP request.
 * @param response HTTP response.
 * @param store Durable HRAI data store.
 * @param services Optional collaborators; the OpenID sign-in defaults to the environment's.
 */
export async function handleApiRequest(
    request: IncomingMessage,
    response: ServerResponse,
    store: HraiStore,
    services: ApiServices = {},
): Promise<void> {
    applyCors(request, response);
    if (request.method === "OPTIONS") {
        response.writeHead(204);
        response.end();
        return;
    }
    const url = new URL(request.url ?? "/", "http://hrai.local");
    if (!url.pathname.startsWith("/api/")) {
        sendError(response, 404, "not_found");
        return;
    }

    try {
        const policy = deploymentPolicy();
        // A sibling site on the same registrable domain is same-site to the browser, which
        // therefore sends it the session cookie: only a trusted Origin may change anything.
        if (policy.public && !SAFE_METHODS.has(request.method ?? "GET") && !isOriginAllowed(request.headers.origin)) {
            sendError(response, 403, "origin_not_allowed");
            return;
        }
        if ((request.method === "POST" || url.pathname.startsWith("/api/auth/oidc/")) && AUTH_PATHS.has(url.pathname)) {
            const decision = authByAddress.take(clientAddress(request));
            if (!decision.allowed) {
                sendTooMany(response, decision.retryAfterSeconds);
                return;
            }
        }

        if (request.method === "POST" && PASSWORD_PATHS.has(url.pathname) && !policy.passwordLogin) {
            sendError(response, 403, "password_login_disabled");
            return;
        }

        await store.load();
        const user = await authenticatedUser(request, store);
        const oidc = services.oidc === undefined ? configuredOidc() : services.oidc;

        if (request.method === "GET" && url.pathname === "/api/auth/options") {
            sendJson(response, 200, {
                passwordLogin: policy.passwordLogin,
                registration: policy.registration,
                oidc: oidc ? { label: oidc.settings.label } : null,
            });
            return;
        }

        if (request.method === "GET" && url.pathname === "/api/auth/oidc/start" && oidc) {
            redirect(response, (await oidc.start()).href);
            return;
        }

        if (request.method === "GET" && url.pathname === "/api/auth/oidc/callback" && oidc) {
            try {
                const signedIn = await store.signInWithOidc(await oidc.finish(url));
                response.setHeader("Set-Cookie", cookieHeader(signedIn.sessionToken, request));
                redirect(response, editorUrl(request));
            } catch (error) {
                const refused = error instanceof OidcLoginRefused;
                console.warn(`hrai: OpenID sign-in ${refused ? "refused" : "failed"}: ${error instanceof Error ? error.message : String(error)}`);
                redirect(response, `${editorUrl(request)}?hrai-login-error=${refused ? "not_allowed" : "login_failed"}`);
            }
            return;
        }

        if (request.method === "POST" && url.pathname === "/api/auth/register") {
            if (policy.registration === "closed") {
                sendError(response, 403, "registration_closed");
                return;
            }
            const body = await readJson(request);
            if (policy.registration === "invite" && (typeof body.invite !== "string" || !body.invite)) {
                sendError(response, 403, "invite_required");
                return;
            }
            const created = await store.createUser(
                body.username as string,
                body.password as string,
                body.displayName as string | undefined,
                body.email as string | undefined,
                policy.registration === "invite" ? body.invite : undefined,
            );
            response.setHeader("Set-Cookie", cookieHeader(created.sessionToken, request));
            sendJson(response, 201, userResponse(created));
            return;
        }

        if (request.method === "POST" && url.pathname === "/api/auth/login") {
            const body = await readJson(request);
            const usernameKey = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
            const attempt = loginByUsername.take(usernameKey);
            if (!attempt.allowed) {
                sendTooMany(response, attempt.retryAfterSeconds);
                return;
            }
            const authenticated = await store.authenticate(body.username as string, body.password as string);
            if (!authenticated) {
                sendError(response, 401, "invalid_credentials");
                return;
            }
            loginByUsername.reset(usernameKey);
            response.setHeader("Set-Cookie", cookieHeader(authenticated.sessionToken, request));
            sendJson(response, 200, userResponse(authenticated));
            return;
        }

        if (request.method === "POST" && url.pathname === "/api/auth/logout") {
            await store.logout(sessionTokenFrom(request.headers.cookie));
            response.setHeader("Set-Cookie", clearCookie(request));
            sendJson(response, 200, { ok: true });
            return;
        }

        if (request.method === "POST" && url.pathname === "/api/auth/forgot") {
            const body = await readJson(request);
            const reset = await store.createPasswordReset(body.identifier);
            if (reset) {
                // Mail failure must not change the answer below, or the timing of it would
                // still say whether the profile exists.
                await sendPasswordReset(reset.email, reset.displayName, resetLink(request, reset.token))
                    .catch((error: unknown) => console.error("hrai: could not send reset mail", error));
            }
            // Always the same answer: whether a profile exists here is not a stranger's business.
            sendJson(response, 200, { ok: true });
            return;
        }

        if (request.method === "POST" && url.pathname === "/api/auth/reset") {
            const body = await readJson(request);
            if (typeof body.password !== "string") {
                sendError(response, 400, "invalid_password");
                return;
            }
            if (!(await store.consumePasswordReset(body.token, body.password))) {
                sendError(response, 400, "invalid_reset_token");
                return;
            }
            sendJson(response, 200, { ok: true });
            return;
        }

        if (request.method === "GET" && url.pathname === "/api/auth/me") {
            sendJson(response, 200, userResponse(user));
            return;
        }

        const scratchProjectMatch = /^\/api\/scratch\/projects\/([^/]+)$/.exec(url.pathname);
        // Locally anyone at the machine may import; publicly the server is nobody's free proxy.
        if (request.method === "GET" && scratchProjectMatch?.[1] && (user || !policy.public)) {
            const projectId = scratchProjectMatch[1];
            try {
                const project = await downloadPublicScratchProject(projectId);
                sendBinary(response, 200, project, "application/octet-stream");
            } catch (error) {
                const code = error instanceof Error ? error.message : "scratch_project_unavailable";
                const status = code === "invalid_scratch_project_id" ? 400 :
                    code === "scratch_project_too_large" ? 413 :
                        code === "scratch_project_not_public" || code === "scratch_project_not_found" ? 404 : 502;
                if (status === 502) console.warn(`hrai: could not import public Scratch project ${projectId}`, error);
                sendError(response, status, code);
            }
            return;
        }

        if (!user) {
            sendError(response, 401, "authentication_required");
            return;
        }

        if (request.method === "GET" && url.pathname === "/api/models") {
            sendJson(response, 200, await listProviders(await runtimeFor(user.id)));
            return;
        }

        if (request.method === "GET" && url.pathname === "/api/profile") {
            sendJson(response, 200, userResponse(user));
            return;
        }

        if (request.method === "PUT" && url.pathname === "/api/profile/email") {
            const body = await readJson(request);
            const updated = await store.setEmail(user.id, body.email);
            if (!updated) {
                sendError(response, 400, "invalid_email");
                return;
            }
            sendJson(response, 200, updated);
            return;
        }

        if (request.method === "PUT" && url.pathname === "/api/profile/assistant") {
            const body = await readJson(request);
            const provider = typeof body.model === "string" && body.model !== "default" ? parseModelRef(body.model)?.provider : undefined;
            if (provider !== undefined && !policy.allowsProvider(provider)) {
                sendError(response, 400, "provider_not_allowed");
                return;
            }
            const updated = await store.updateAssistantPreferences(user.id, body);
            if (!updated) {
                sendError(response, 400, "invalid_assistant_preferences");
                return;
            }
            sendJson(response, 200, updated);
            return;
        }

        if (request.method === "GET" && url.pathname === "/api/projects") {
            sendJson(response, 200, { projects: store.listProjects(user.id) });
            return;
        }

        if (request.method === "POST" && url.pathname === "/api/projects") {
            const body = await readJson(request);
            if (typeof body.state !== "string") {
                sendError(response, 400, "invalid_project");
                return;
            }
            const project = await store.saveProject(user.id, null, body.state, body.title as string | undefined);
            sendJson(response, 201, { id: project.id, title: project.title });
            return;
        }

        const projectId = projectIdFromPath(url.pathname);
        if (projectId && request.method === "GET") {
            const project = store.getProject(user.id, projectId);
            if (!project) {
                sendError(response, 404, "project_not_found");
                return;
            }
            sendText(response, 200, project.state, "application/json; charset=utf-8");
            return;
        }

        if (projectId && request.method === "PUT") {
            const body = await readJson(request);
            if (typeof body.state !== "string") {
                sendError(response, 400, "invalid_project");
                return;
            }
            const project = await store.saveProject(user.id, projectId, body.state, body.title as string | undefined);
            sendJson(response, 200, { id: project.id, title: project.title });
            return;
        }

        if (projectId && request.method === "DELETE") {
            if (!(await store.deleteProject(user.id, projectId))) {
                sendError(response, 404, "project_not_found");
                return;
            }
            response.writeHead(204);
            response.end();
            return;
        }

        const asset = assetFromPath(url.pathname);
        if (asset && request.method === "GET") {
            const data = store.getAsset(user.id, asset.id, asset.format);
            if (!data) {
                sendError(response, 404, "asset_not_found");
                return;
            }
            sendBinary(response, 200, data, "application/octet-stream");
            return;
        }

        if (asset && (request.method === "POST" || request.method === "PUT")) {
            const body = await readBody(request, MAX_ASSET_BYTES);
            await store.saveAsset(user.id, asset.id, asset.format, body);
            sendJson(response, 200, { status: "ok", id: asset.id });
            return;
        }

        sendError(response, 404, "not_found");
    } catch (error: unknown) {
        const code = error instanceof Error ? error.message : "request_failed";
        const status = [
            "invalid_username",
            "invalid_password",
            "invalid_email",
            "invalid_json",
            "invalid_project",
            "body_too_large",
        ].includes(code) ? 400 :
            code === "username_taken" ? 409 : code === "project_not_found" ? 404 : code === "invalid_invite" ? 403 : 500;
        if (status === 500) console.error("hrai: api request failed", error);
        sendError(response, status, code);
    }
}
