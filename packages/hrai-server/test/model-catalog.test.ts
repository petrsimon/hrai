import type {ModelRuntime} from "@earendil-works/pi-coding-agent";
import {afterEach, describe, expect, it} from "vitest";
import {listProviders} from "../src/model-catalog.ts";

const PROVIDERS = [
    {id: "openrouter", name: "OpenRouter", auth: {oauth: {}, apiKey: {login: {}}}},
    {id: "anthropic", name: "Anthropic", auth: {oauth: {}, apiKey: {login: {}}}},
    {id: "ollama", name: "ollama", auth: {}},
];

/**
 * A runtime with three providers, none configured.
 * @returns Just enough of a runtime for the catalogue.
 */
function fakeRuntime(): ModelRuntime {
    return {
        getAvailable: () => Promise.resolve([]),
        getProviders: () => PROVIDERS,
        hasConfiguredAuth: () => false,
        isUsingSubscription: () => false,
        getModels: (providerId: string) => [{id: `${providerId}-model`, name: "Model", provider: providerId, reasoning: false}],
    } as unknown as ModelRuntime;
}

afterEach(() => {
    delete process.env.HRAI_PUBLIC;
    delete process.env.HRAI_AI_PROVIDERS;
});

describe("model catalogue", () => {
    it("lists every provider with its login flows locally", async () => {
        const catalog = await listProviders(fakeRuntime());
        expect(catalog.providers.map((provider) => provider.id).sort()).toEqual(["anthropic", "ollama", "openrouter"]);
        expect(catalog.providers.find((provider) => provider.id === "anthropic")?.login).toEqual({oauth: true, apiKey: true});
    });

    it("lists nothing on a public instance with AI off", async () => {
        process.env.HRAI_PUBLIC = "1";
        expect((await listProviders(fakeRuntime())).providers).toEqual([]);
    });

    it("lists only allowed providers publicly, and offers no subscription login", async () => {
        process.env.HRAI_PUBLIC = "1";
        process.env.HRAI_AI_PROVIDERS = "openrouter,anthropic";
        const catalog = await listProviders(fakeRuntime());
        expect(catalog.providers.map((provider) => provider.id).sort()).toEqual(["anthropic", "openrouter"]);
        expect(catalog.providers.every((provider) => !provider.login.oauth && provider.login.apiKey)).toBe(true);
    });
});
