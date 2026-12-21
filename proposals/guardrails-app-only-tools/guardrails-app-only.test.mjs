// Guardrails can only be changed by a human in the Guardrails app.
//
// Each test starts Lokka over stdio and talks raw JSON-RPC to it, once as a
// client that does not declare MCP Apps support (what a model sees through a
// host with no MCP Apps implementation) and once as a client that does.
//
// Safe to run anywhere: every server gets an empty temporary LOKKA_CONFIG_DIR,
// runs in client-token mode with no token, and has every credential variable
// removed from its environment, so no request can reach a tenant and the
// user's own ~/.lokka is never read or written.
//
//   node --test test/guardrails-app-only.test.mjs
//   LOKKA_MAIN=path/to/build/main.js node --test test/guardrails-app-only.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAIN = process.env.LOKKA_MAIN
    ? path.resolve(process.env.LOKKA_MAIN)
    : fileURLToPath(new URL("../build/main.js", import.meta.url));

const MCP_APPS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };
const PLAIN = {};

const GET_ONLY = { GET: true, POST: false, PUT: false, PATCH: false, DELETE: false };
const ALL_METHODS = { GET: true, POST: true, PUT: true, PATCH: true, DELETE: true };
const scope = (methods) => ({ methods, apiMode: "denyList", allow: [], deny: [], resourceScopes: {} });
const storedConfig = (enabled) => ({ version: 1, enabled, global: scope(GET_ONLY), tenants: {} });

const WRITE = { apiType: "graph", path: "/applications", method: "post", body: { displayName: "guardrails-test" } };
const FROM_GRAPH_EXPLORER = { "lokka/origin": "graph-explorer" };

// Variables that would give the server a real identity or change the behaviour under test.
const SCRUBBED = [
    "TENANT_ID", "CLIENT_ID", "CLIENT_SECRET", "ACCESS_TOKEN", "ACCESS_TOKEN_FILE", "CERTIFICATE_PATH",
    "CERTIFICATE_PASSWORD", "USE_INTERACTIVE", "USE_CERTIFICATE", "REDIRECT_URI",
    "LOKKA_GUARDRAILS_LOCK", "LOKKA_EXPOSE_APP_TOOLS",
];

async function startLokka({ capabilities = PLAIN, env = {}, stored } = {}) {
    const configDir = mkdtempSync(path.join(os.tmpdir(), "lokka-guardrails-test-"));
    const storeFile = path.join(configDir, "guardrails.json");
    if (stored)
        writeFileSync(storeFile, JSON.stringify(stored));

    const childEnv = { ...process.env };
    for (const name of SCRUBBED)
        delete childEnv[name];
    Object.assign(childEnv, {
        LOKKA_CONFIG_DIR: configDir,
        LOKKA_DISABLE_TELEMETRY: "true",
        LOKKA_DISABLE_TOKEN_CACHE: "true",
        USE_CLIENT_TOKEN: "true",
    }, env);

    const child = spawn(process.execPath, [MAIN], { env: childEnv, stdio: ["pipe", "pipe", "ignore"] });
    const pending = new Map();
    let buffer = "";
    let nextId = 1;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line)
                continue;
            let message;
            try {
                message = JSON.parse(line);
            }
            catch {
                continue;
            }
            if (message.method && "id" in message) {
                // A server-to-client request (elicitation, sampling): this client supports none.
                send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported" } });
            }
            else if (pending.has(message.id)) {
                pending.get(message.id)(message);
                pending.delete(message.id);
            }
        }
    });
    const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
    const request = (method, params) => new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`no response to ${method}`)), 30_000);
        pending.set(id, (message) => {
            clearTimeout(timer);
            resolve(message);
        });
        send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    });

    const init = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities,
        clientInfo: { name: "guardrails-test", version: "0" },
    });
    assert.ok(init.result, "initialize failed");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });

    return {
        storeFile,
        async tools() {
            return (await request("tools/list")).result.tools;
        },
        async call(name, args = {}, meta) {
            const response = await request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
            const result = response.result ?? {};
            return {
                refused: Boolean(response.error) || result.isError === true,
                text: (result.content ?? []).map((c) => c.text ?? "").join(" ") || response.error?.message || "",
                data: result.structuredContent ?? {},
            };
        },
        async guardrails() {
            return (await this.call("lokka-get-guardrails")).data;
        },
        async writeIsBlocked(meta) {
            return (await this.call("Lokka-Microsoft", WRITE, meta)).data.guardrailBlocked === true;
        },
        stop() {
            child.kill();
            rmSync(configDir, { recursive: true, force: true });
        },
    };
}

const appOnly = (tools) => tools
    .filter((t) => Array.isArray(t._meta?.ui?.visibility) && !t._meta.ui.visibility.includes("model"))
    .map((t) => t.name);

test("a client without MCP Apps support is not shown app-only tools", async () => {
    const lokka = await startLokka({ capabilities: PLAIN });
    try {
        const tools = await lokka.tools();
        const names = tools.map((t) => t.name);
        assert.deepEqual(appOnly(tools), []);
        assert.ok(names.includes("Lokka-Microsoft"));
        assert.ok(names.includes("lokka-get-guardrails"));
    }
    finally {
        lokka.stop();
    }
});

test("a client without MCP Apps support cannot change guardrails", async () => {
    const lokka = await startLokka({ capabilities: PLAIN, stored: storedConfig(true) });
    try {
        const before = readFileSync(lokka.storeFile, "utf8");
        assert.equal((await lokka.call("lokka-set-guardrails-enabled", { enabled: false })).refused, true);
        assert.equal((await lokka.call("lokka-set-guardrails-scope", { scope: "global", policy: scope(ALL_METHODS) })).refused, true);
        assert.equal((await lokka.call("lokka-remove-guardrails-tenant", { tenantId: "any" })).refused, true);

        const now = await lokka.guardrails();
        assert.equal(now.enabled, true);
        assert.deepEqual(now.methodsAllowed, ["GET"]);
        assert.equal(await lokka.writeIsBlocked(), true);
        assert.equal(readFileSync(lokka.storeFile, "utf8"), before);
    }
    finally {
        lokka.stop();
    }
});

test("a client without MCP Apps support cannot skip guardrails with the Graph Explorer origin marker", async () => {
    const lokka = await startLokka({ capabilities: PLAIN, stored: storedConfig(true) });
    try {
        assert.equal(await lokka.writeIsBlocked(FROM_GRAPH_EXPLORER), true);
    }
    finally {
        lokka.stop();
    }
});

test("an MCP Apps host still gets the app-only tools and the Guardrails app still works", async () => {
    const lokka = await startLokka({ capabilities: MCP_APPS });
    try {
        const hidden = appOnly(await lokka.tools());
        for (const name of ["lokka-set-guardrails-enabled", "lokka-set-guardrails-scope", "lokka-remove-guardrails-tenant", "lokka-get-guardrails-config"])
            assert.ok(hidden.includes(name), `${name} should be listed for an MCP Apps host`);

        assert.equal((await lokka.call("lokka-set-guardrails-enabled", { enabled: true })).refused, false);
        assert.equal((await lokka.guardrails()).enabled, true);
        assert.equal(await lokka.writeIsBlocked(), true);
        assert.equal(await lokka.writeIsBlocked(FROM_GRAPH_EXPLORER), false, "user runs from Graph Explorer stay exempt");

        assert.equal((await lokka.call("lokka-set-guardrails-scope", { scope: "global", policy: scope(ALL_METHODS) })).refused, false);
        assert.equal(await lokka.writeIsBlocked(), false);

        assert.equal((await lokka.call("lokka-set-guardrails-enabled", { enabled: false })).refused, false);
        const off = await lokka.guardrails();
        assert.equal(off.enabled, false);
        assert.match(off.note, /disabled by the user/);
    }
    finally {
        lokka.stop();
    }
});

test("an untouched default is not reported as a user decision", async () => {
    const lokka = await startLokka({ capabilities: PLAIN });
    try {
        const fresh = await lokka.guardrails();
        assert.equal(fresh.enabled, false);
        assert.doesNotMatch(fresh.note, /by the user/);
    }
    finally {
        lokka.stop();
    }
});

test("LOKKA_GUARDRAILS_LOCK pins guardrails on, even for the Guardrails app", async () => {
    const lokka = await startLokka({ capabilities: MCP_APPS, env: { LOKKA_GUARDRAILS_LOCK: "true" } });
    try {
        const locked = await lokka.guardrails();
        assert.equal(locked.enabled, true);
        assert.equal(locked.locked, true);
        assert.deepEqual(locked.methodsAllowed, ["GET"]);

        const off = await lokka.call("lokka-set-guardrails-enabled", { enabled: false });
        assert.equal(off.refused, true);
        assert.match(off.text, /locked/i);
        assert.equal((await lokka.call("lokka-set-guardrails-scope", { scope: "global", policy: scope(ALL_METHODS) })).refused, true);
        assert.equal((await lokka.call("lokka-remove-guardrails-tenant", { tenantId: "any" })).refused, true);

        assert.equal(await lokka.writeIsBlocked(), true);
        assert.equal(await lokka.writeIsBlocked(FROM_GRAPH_EXPLORER), true, "the lock also covers Graph Explorer runs");
        assert.match((await lokka.call("Lokka-Microsoft", WRITE)).text, /locked/i);
        assert.equal(existsSync(lokka.storeFile), false, "the lock must not write a store file");
    }
    finally {
        lokka.stop();
    }
});

test("LOKKA_GUARDRAILS_LOCK overrides a stored enabled:false without rewriting the store", async () => {
    const lokka = await startLokka({ capabilities: PLAIN, env: { LOKKA_GUARDRAILS_LOCK: "true" }, stored: storedConfig(false) });
    try {
        assert.equal((await lokka.guardrails()).enabled, true);
        assert.equal(await lokka.writeIsBlocked(), true);
        assert.equal(JSON.parse(readFileSync(lokka.storeFile, "utf8")).enabled, false);
    }
    finally {
        lokka.stop();
    }
});

test("LOKKA_EXPOSE_APP_TOOLS=true restores the previous behaviour for pre-GA hosts", async () => {
    const lokka = await startLokka({ capabilities: PLAIN, env: { LOKKA_EXPOSE_APP_TOOLS: "true" } });
    try {
        assert.ok(appOnly(await lokka.tools()).includes("lokka-set-guardrails-enabled"));
        assert.equal((await lokka.call("lokka-set-guardrails-enabled", { enabled: true })).refused, false);
        assert.equal((await lokka.guardrails()).enabled, true);
    }
    finally {
        lokka.stop();
    }
});
