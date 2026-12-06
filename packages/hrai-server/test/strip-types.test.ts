/**
 * The server runs under `node --experimental-strip-types` (see `npm start` and the Docker
 * image), which only erases types: parameter properties, enums and namespaces are syntax
 * errors there, though Vitest's transform accepts them.
 */
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {expect, it} from "vitest";

it("loads every server module the way production starts it", () => {
    const result = spawnSync(process.execPath, [
        "--experimental-strip-types", "--input-type=module",
        "-e", `await import(${JSON.stringify(fileURLToPath(new URL("../src/server.ts", import.meta.url)))});`,
    ], {encoding: "utf8", timeout: 60_000});
    expect(result.stderr).not.toMatch(/ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
    expect(result.status).toBe(0);
});
