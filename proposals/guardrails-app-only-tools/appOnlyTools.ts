/**
 * App-only tool gate.
 *
 * A tool marked `_meta.ui.visibility: ["app"]` is meant for an MCP App, not for
 * the model. The MCP Apps specification makes the HOST responsible for keeping
 * such tools out of the model's tool list. A host that does not implement MCP
 * Apps never reads the field, so it hands every tool to the model.
 *
 * This gate closes that gap from the server side. A gated tool starts disabled,
 * which the SDK treats as "not listed, not callable". When the client finishes
 * initialization and has declared the MCP Apps extension, the gate enables the
 * tools and sends one `notifications/tools/list_changed`. A client that never
 * declares the extension never sees them.
 *
 * Usage:
 *
 *   const appOnly = createAppOnlyToolGate(server, {
 *       exposeAlways: process.env.LOKKA_EXPOSE_APP_TOOLS === "true",
 *   });
 *   appOnly.add(server.registerTool("my-app-only-tool", { ... }, handler));
 *
 * Create the gate before `server.connect()`.
 */
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Extension identifier a host declares in `initialize` when it implements MCP Apps. */
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui";

/** MIME type of an MCP App UI resource. */
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export interface AppOnlyToolGateOptions {
    /**
     * Enable gated tools for every client, whatever it declares. This is the
     * behaviour before the gate existed. It is an escape hatch for a host that
     * renders MCP Apps without declaring the extension, and it reopens the gap
     * on any host that does not filter app-only tools.
     */
    exposeAlways?: boolean;
    /** Called once, with the number of tools, when they are enabled for a client. */
    onEnabled?: (toolCount: number) => void;
}

export interface AppOnlyToolGate {
    /** Gate a tool. Returns the same handle so the call can wrap `registerTool`. */
    add<T extends RegisteredTool>(tool: T): T;
    /** True when the connected client declared MCP Apps support in `initialize`. */
    clientSupportsMcpApps(): boolean;
    /**
     * True when a call that claims to come from an app can be taken at face
     * value: the client declared MCP Apps support, or `exposeAlways` is set.
     * Use it before honouring any app-supplied `_meta` marker.
     */
    appCallsTrusted(): boolean;
}

export function createAppOnlyToolGate(server: McpServer, options: AppOnlyToolGateOptions = {}): AppOnlyToolGate {
    const exposeAlways = options.exposeAlways === true;
    const tools: RegisteredTool[] = [];
    let enabledForClient = false;

    const clientSupportsMcpApps = (): boolean => {
        const ui: unknown = server.server.getClientCapabilities()?.extensions?.[MCP_APPS_EXTENSION_ID];
        if (!ui || typeof ui !== "object")
            return false;
        // The spec requires mimeTypes. A host that declares the extension without
        // it has still claimed MCP Apps support, so it is accepted.
        const mimeTypes = (ui as { mimeTypes?: unknown }).mimeTypes;
        return !Array.isArray(mimeTypes) || mimeTypes.includes(MCP_APP_MIME_TYPE);
    };

    const previousOnInitialized = server.server.oninitialized;
    server.server.oninitialized = () => {
        previousOnInitialized?.();
        if (exposeAlways || enabledForClient || !clientSupportsMcpApps())
            return;
        enabledForClient = true;
        // Set the flag directly so the client gets one list_changed, not one per tool.
        for (const tool of tools)
            tool.enabled = true;
        server.sendToolListChanged();
        options.onEnabled?.(tools.length);
    };

    return {
        add(tool) {
            tool.enabled = exposeAlways || enabledForClient;
            tools.push(tool);
            return tool;
        },
        clientSupportsMcpApps,
        appCallsTrusted: () => exposeAlways || clientSupportsMcpApps(),
    };
}
