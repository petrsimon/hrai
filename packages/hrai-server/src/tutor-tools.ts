/**
 * The tools the tutor agent has, and the one it must use.
 *
 * `tell_child` is the only way a word reaches the Hrai tab. The pedagogical policy is enforced on
 * its arguments, so a reply that breaks a rule is refused with the rule spelled out and the model
 * tries again — the child never sees the attempt. The other three let the agent look at the
 * project, the active step and the palette without those being pasted into every turn.
 */
import {Type} from "typebox";
import {defineTool, type ToolDefinition} from "@earendil-works/pi-coding-agent";
import {DELEGATE_KINDS, type Delegator} from "./delegate.ts";
import type {GamePlan} from "./game-plan.ts";
import {gameStarterToRenderTargets, type GameStarter} from "./game-starter.ts";
import {PALETTE, categoryColoursForPrompt, labelText, paletteCatalogue} from "./palette.ts";
import {renderProject} from "./render.ts";
import type {Session} from "./session.ts";
import {validateGameStarter} from "./starter-builder.ts";
import {enforceTutorPolicy, stripUnknownAliases} from "./tutor-policy.ts";

export interface ChildMessage {
    text: string;
    /** Opcodes the tutor named, each guaranteed to exist in the palette. */
    blocks: string[];
}

/**
 * A build turn: the tutor delegates the prototype for an accepted plan and reviews it. No child
 * is waiting on a reply, so `tell_child` is closed and `delegate_task` is open.
 */
export interface DelegationTurn {
    plan: GamePlan;
    delegator: Delegator;
    /** Requests made so far this turn. */
    calls: number;
    /** Handle the delegate returned last, so a revision continues the same job. */
    continuation?: string;
    /** The last result that passed validation; installed when the turn ends. */
    starter: GameStarter | null;
}

/** What the tools see of the turn they run in. Set by the session before each prompt. */
export interface ToolTurn {
    session: Session;
    rung: number;
    delivered: ChildMessage | null;
    delegation?: DelegationTurn;
}

const BY_OPCODE = new Map(PALETTE.map((entry) => [entry.opcode, entry]));
const MAX_TEXT_LENGTH = 600;
/** One build and one revision: each request can take minutes. */
export const MAX_DELEGATE_CALLS = 2;
const MAX_BRIEF_LENGTH = 2000;

/**
 * A tool that throws is an error result to pi: the model reads the reason and tries again.
 * @param text The rule the reply broke, addressed to the model.
 */
function refused(text: string): never {
    throw new Error(text);
}

function said(text: string): Promise<{content: {type: "text"; text: string}[]; details: Record<string, never>}> {
    return Promise.resolve({content: [{type: "text" as const, text}], details: {}});
}

function renderStarter(starter: GameStarter): string {
    const targets = gameStarterToRenderTargets(starter);
    const focused = targets.find((target) => !target.isStage) ?? targets[0];
    return renderProject(targets, focused?.id ?? "", "cs").text;
}

function delegateTool(turn: () => ToolTurn): ToolDefinition {
    return defineTool({
        name: "delegate_task",
        label: "Zadej práci",
        description: "Zadá velký úkol externímu staviteli a vrátí jeho výsledek ke kontrole. Jde použít jen v tahu stavby " +
            "prototypu, nikdy v rozhovoru s dítětem. kind game_starter postaví hratelný prototyp podle přijatého plánu. " +
            "Druhé volání pokračuje ve stejné práci: do brief napiš, co změnit.",
        parameters: Type.Object({
            kind: Type.Union(DELEGATE_KINDS.map((kind) => Type.Literal(kind))),
            brief: Type.String({description: "Zadání nebo požadované změny, česky"}),
        }),
        execute: async (_toolCallId, params, signal) => {
            const delegation = turn().delegation;
            if (!delegation) {
                refused("delegate_task jde použít jen v tahu stavby prototypu, ne v rozhovoru s dítětem.");
            }
            if (delegation.calls >= MAX_DELEGATE_CALLS) {
                refused(`Limit ${MAX_DELEGATE_CALLS} zadání je vyčerpaný. Ukonči tah; použije se poslední platný výsledek, ` +
                    "jinak základní šablona.");
            }
            const brief = params.brief.trim();
            if (!brief) refused("Zadání je prázdné. Napiš, co má stavitel postavit nebo změnit.");
            if (brief.length > MAX_BRIEF_LENGTH) refused(`Zadání je moc dlouhé (${brief.length} znaků, nejvýše ${MAX_BRIEF_LENGTH}).`);
            delegation.calls += 1;
            const left = MAX_DELEGATE_CALLS - delegation.calls;
            const reply = await delegation.delegator({
                kind: params.kind,
                brief,
                plan: delegation.plan,
                ...(delegation.continuation === undefined ? {} : {continuation: delegation.continuation}),
            }, signal).catch((error: unknown) => refused(`Stavitel selhal: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`));
            if (reply.continuation !== undefined) delegation.continuation = reply.continuation;
            let starter: GameStarter;
            try {
                starter = validateGameStarter(reply.result, delegation.plan);
            } catch (error) {
                refused(`Výsledek neprošel kontrolou hrai: ${error instanceof Error ? error.message : String(error)}. ` +
                    (left > 0 ? `Zadej opravu dalším voláním delegate_task (zbývá ${left}).` : "Ukonči tah."));
            }
            delegation.starter = starter;
            return said([
                "Výsledek prošel kontrolou hrai (paleta, struktura bloků, žádný milník není hotový).",
                "PROTOTYP:",
                renderStarter(starter),
                "",
                "Zkontroluj ho proti plánu: dá se hrát, odpovídá nápadu dítěte a nechává milníky dítěti. " +
                    (left > 0 ?
                        `Když je v pořádku, ukonči tah. Když ne, zavolej delegate_task znovu a napiš, co změnit (zbývá ${left}).` :
                        "Ukonči tah."),
            ].join("\n"));
        },
    });
}

/**
 * Builds the tutor's tools around a turn accessor.
 * @param turn Returns the current turn; throws when none is running.
 * @param options Which optional tools to add.
 * @param options.delegate Whether a delegate is configured, which adds `delegate_task`.
 * @returns Tool definitions for `createAgentSession`.
 */
export function createTutorTools(turn: () => ToolTurn, options: {delegate?: boolean} = {}): ToolDefinition[] {
    const tellChild = defineTool({
        name: "tell_child",
        label: "Řekni dítěti",
        description: "Doručí dítěti tvou odpověď. Zavolej ji právě jednou na konci každého tahu. " +
            "Text má nejvýše dvě krátké české věty. Do blocks dej kódy bloků, které v textu jmenuješ " +
            "(například motion_movesteps); na úrovni nápovědy 1–3 nech blocks prázdné.",
        parameters: Type.Object({
            text: Type.String({description: "Zpráva pro dítě, nejvýše dvě věty, česky"}),
            blocks: Type.Optional(Type.Array(Type.String({description: "Kód bloku z palety"}))),
        }),
        execute: (_toolCallId, params) => {
            const current = turn();
            if (current.delegation) {
                refused("Teď stavíš prototyp a dítě nečeká na odpověď. tell_child nevolej; po kontrole výsledku tah ukonči.");
            }
            if (current.delivered) {
                refused("Zpráva už byla doručena. V jednom tahu volej tell_child jen jednou.");
            }
            const raw = params.text.trim();
            if (!raw) refused("Text je prázdný. Napiš dítěti jednu nebo dvě věty.");
            if (raw.length > MAX_TEXT_LENGTH) {
                refused(`Text je moc dlouhý (${raw.length} znaků). Nejvýše dvě krátké věty.`);
            }
            const blocks = [...new Set(params.blocks ?? [])];
            const unknown = blocks.filter((opcode) => !BY_OPCODE.has(opcode));
            if (unknown.length > 0) {
                refused(`Tyto kódy bloků v paletě nejsou: ${unknown.join(", ")}. Použij kódy ze seznamu, ` +
                    "nebo blocks vynech.");
            }
            if (current.rung <= 2 && blocks.length > 0) {
                refused(`Na úrovni nápovědy ${current.rung} nesmíš jmenovat konkrétní blok. ` +
                    "Pošli zprávu bez blocks a bez názvu bloku.");
            }
            const context = current.session.tutorContext;
            const policed = enforceTutorPolicy(raw, {rung: current.rung, hasGoalContext: context !== undefined});
            const {text, removed} = stripUnknownAliases(policed, (alias) => current.session.resolveAlias(alias) !== undefined);
            if (removed.length > 0) {
                refused(`Značky ${removed.join(", ")} v projektu nejsou. Piš jen značky, které projekt má, ` +
                    "nebo blok popiš slovy.");
            }
            current.delivered = {text, blocks};
            return said("Doručeno.");
        },
    });

    const readProject = defineTool({
        name: "read_project",
        label: "Přečti projekt",
        description: "Vrátí aktuální projekt dítěte jako pseudo-Scratch text. Projekt se mohl od zprávy dítěte změnit.",
        parameters: Type.Object({}),
        execute: () => said(turn().session.render()),
    });

    const stepStatus = defineTool({
        name: "step_status",
        label: "Stav kroku",
        description: "Vrátí aktivní krok lekce nebo milník hry: cíl, kdy je hotový a jaké důkazy v projektu zatím jsou.",
        parameters: Type.Object({}),
        execute: () => {
            const current = turn();
            const context = current.session.tutorContextFor(current.rung);
            if (!context) return said("Žádný krok není aktivní. Dítě si volně hraje.");
            const lines = [
                `KROK: ${context.title}`,
                `CÍL: ${context.goal}`,
                `HOTOVO, KDYŽ: ${context.success}`,
                ...(current.rung >= 3 ? [`TEĎ MÁ UDĚLAT: ${context.instruction}`] : []),
                ...(context.evidence?.length ? ["DŮKAZY V PROJEKTU:", ...context.evidence.map((line) => `- ${line}`)] : []),
            ];
            return said(lines.join("\n"));
        },
    });

    const palette = defineTool({
        name: "palette",
        label: "Paleta bloků",
        description: "Vrátí bloky z palety editoru: kód, český název a kategorii. Lze zúžit na kategorii nebo slovo z názvu. " +
            "Na úrovni nápovědy 3 vrátí jen kategorie a jejich barvy; na úrovních 1–2 nic, protože tam bloky nejmenuješ.",
        parameters: Type.Object({
            category: Type.Optional(Type.String({description: "Česká kategorie, například Pohyb"})),
            query: Type.Optional(Type.String({description: "Slovo z názvu bloku nebo části kódu"})),
        }),
        execute: (_toolCallId, params) => {
            const current = turn();
            if (current.rung <= 2) {
                refused(`Na úrovni nápovědy ${current.rung} nejmenuješ bloky ani kategorie; paleta není k dispozici.`);
            }
            if (current.rung === 3) return said(categoryColoursForPrompt());
            const category = params.category?.trim().toLowerCase();
            const query = params.query?.trim().toLowerCase();
            const matching = PALETTE.filter((entry) =>
                (!category || entry.category.toLowerCase() === category) &&
                (!query || entry.opcode.includes(query) || labelText(entry.cs).toLowerCase().includes(query)));
            if (matching.length === 0) return said("Nic neodpovídá. Zkus jinou kategorii nebo slovo.");
            return said(paletteCatalogue(matching.map((entry) => entry.opcode)));
        },
    });

    return [tellChild, readProject, stepStatus, palette, ...(options.delegate ? [delegateTool(turn)] : [])];
}

/**
 * The tool names to enable for a session.
 * @param delegate Whether `delegate_task` is configured.
 * @returns Names for `createAgentSession`.
 */
export function tutorToolNames(delegate: boolean): string[] {
    return ["tell_child", "read_project", "step_status", "palette", ...(delegate ? ["delegate_task"] : [])];
}

/** Appended to the tutor's system prompt: how a reply reaches the child at all. */
export const TOOL_RULES = [
    "",
    "NÁSTROJE:",
    "Dítě vidí jen to, co doručíš nástrojem tell_child. Prostý text dítě nevidí. Na konci každého tahu zavolej tell_child právě jednou.",
    "Když nástroj odpověď odmítne, oprav ji podle důvodu a zavolej tell_child znovu.",
    "Do blocks v tell_child dej kódy bloků, které v textu jmenuješ; na úrovni 1–3 nech blocks prázdné.",
    "read_project vrátí aktuální projekt, step_status aktivní krok, palette bloky z palety (jen na úrovni 3 a výš).",
].join("\n");

/** System prompt for a build turn, in place of the conversation rules. */
export const DELEGATION_SYSTEM_PROMPT = [
    "Jsi hrai, tutor dítěte, které se učí programovat ve Scratchi.",
    "Teď nemluvíš s dítětem. Dítě přijalo plán své hry a potřebuje hratelný prototyp, od kterého začne.",
    "Prototyp nestavíš sám: zadáš ho nástrojem delegate_task (kind game_starter) a výsledek zkontroluješ.",
    "Do brief napiš, co má prototyp ukázat: postavy, scénu a základní pohyb podle nápadu dítěte, česky pojmenované.",
    "Prototyp nesmí splnit žádný milník plánu; ty postaví dítě. hrai to ověří, ale piš zadání tak, aby je vynechal.",
    "Po výsledku porovnej prototyp s plánem. Když je v pořádku, tah ukonči krátkou poznámkou pro záznam.",
    "Když něco chybí nebo je navíc, zavolej delegate_task znovu a napiš jen, co změnit.",
    "tell_child v tomto tahu nevolej. Dítě uvidí prototyp v editoru.",
].join("\n");

/**
 * The user prompt of a build turn: the plan the prototype is for.
 * @param plan The accepted plan.
 * @returns Prompt text.
 */
export function delegationPrompt(plan: GamePlan): string {
    return [
        "Dítě přijalo plán hry. Zadej a zkontroluj prototyp.",
        `NÁZEV: ${plan.title}`,
        `NÁPAD DÍTĚTE: ${plan.originalGoal}`,
        `HERNÍ SMYČKA: ${plan.coreLoop}`,
        "MILNÍKY (postaví dítě, prototyp je nesmí splnit):",
        ...plan.milestones.map((milestone, index) => `${index + 1}. ${milestone.title} — hotovo, když: ${milestone.doneWhen}`),
    ].join("\n");
}
