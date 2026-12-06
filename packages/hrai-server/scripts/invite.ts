/**
 * Invites one person to register on this server, or changes what a profile may manage.
 *
 * Invites live in a file of their own that the running server reads on every registration,
 * so an invite made here works at once, without a restart.
 *
 * Usage:
 *   npm run invite --workspace=packages/hrai-server -- [--parent] [--days N]
 *   npm run invite --workspace=packages/hrai-server -- --role <username> parent|child
 */
import { HraiStore, ROLES, type Role } from "../src/store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Entry point.
 * @returns Process exit code.
 */
async function main(): Promise<number> {
    const args = process.argv.slice(2);
    const store = new HraiStore();
    await store.load();

    if (args[0] === "--help") {
        console.log("usage: invite [--parent] [--days N]");
        console.log("       invite --role <username> parent|child");
        return 0;
    }

    if (args[0] === "--role") {
        const [, username, role] = args;
        if (!username || !ROLES.includes(role as Role)) {
            console.error("usage: invite --role <username> parent|child");
            return 1;
        }
        if (!(await store.setRole(username, role as Role))) {
            console.error(`No profile named "${username}".`);
            return 1;
        }
        console.log(`"${username}" is now a ${role}.`);
        console.log("Restart the hrai server so it reloads the store, or its next save will undo this.");
        return 0;
    }

    const role: Role = args.includes("--parent") ? "parent" : "child";
    const daysIndex = args.indexOf("--days");
    const days = daysIndex >= 0 ? Number(args[daysIndex + 1]) : 14;
    if (!Number.isFinite(days) || days <= 0) {
        console.error("--days needs a positive number");
        return 1;
    }
    const invite = await store.createInvite({ role, ttlMs: days * DAY_MS });
    console.log(`Invite for one ${role}, valid ${days} days: ${invite}`);
    return 0;
}

process.exitCode = await main();
