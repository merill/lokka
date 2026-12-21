# Proposal: enable app-only tools only for MCP Apps hosts, and add a guardrails lock

This is a proposal for the Lokka 2.x source. It is not wired into the 0.3.0 code in `src/mcp`, which has no
guardrails or MCP Apps support. The two modules and the test are my own work and contain no Lokka 2.x code.
Take whatever is useful.

## The problem

In Lokka 2.2.0, tools marked `_meta.ui.visibility: ["app"]` are listed to every client and run for every
caller. The MCP Apps specification makes the host responsible for hiding them:

> Host MUST NOT include tools in the agent's tool list when their visibility does not include `"model"`

A host that doesn't implement MCP Apps never reads that field, so it hands every tool to the model. On those
hosts the model can:

- switch guardrails on and off with `lokka-set-guardrails-enabled`, `lokka-set-guardrails-scope` and
  `lokka-remove-guardrails-tenant`;
- call the other app-only tools, including `lokka-create-app` and `lokka-grant-app-permissions`. Guardrails
  only check `Lokka-Microsoft`.

Separately, a `tools/call` on `Lokka-Microsoft` that carries `_meta: {"lokka/origin": "graph-explorer"}` skips
the guardrail check for any caller. A model can't set `_meta`, so that one needs a client process.

## Who the fix is aimed at

A model, possibly prompt-injected, working through an honest host that has no MCP Apps support. A hostile
client process is out of scope. Over stdio it runs as the user and can edit `guardrails.json` itself.

## Files

| File | Purpose |
| --- | --- |
| `appOnlyTools.ts` | Keeps app-only tools disabled until the client declares MCP Apps support |
| `guardrailsLock.ts` | `LOKKA_GUARDRAILS_LOCK` check, and the wording for the locked and never-configured states |
| `guardrails-app-only.test.mjs` | Eight end-to-end `node:test` cases that run against a built Lokka |

Both modules need `@modelcontextprotocol/sdk` 1.29 or later, which 2.x already requires. That is the first
version whose client capabilities carry `extensions`.

## The four changes

1. **App-only tools are enabled only for clients that declare MCP Apps support.** A gated tool starts
   disabled, which the SDK treats as not listed and not callable. When the client's `initialize` declares the
   `io.modelcontextprotocol/ui` extension, the gate enables the tools and sends one `tools/list_changed`.
2. **The Graph Explorer exemption follows the same rule.** The `lokka/origin` marker is honoured only from a
   client that declared MCP Apps support.
3. **An operator lock, `LOKKA_GUARDRAILS_LOCK=true`.** Guardrails are forced on for the life of the process,
   using the stored policy or the default policy if there is none. Every change is refused, including from the
   Guardrails app, and nothing is written back to the store.
4. **An untouched default is reported as the default.** A fresh install no longer says guardrails were
   "disabled by the user".

`LOKKA_EXPOSE_APP_TOOLS=true` restores the current behaviour, for a host that renders the apps without
declaring the extension.

## Where each piece goes in the 2.x source

**Server setup.** Create the gate once the `McpServer` exists and before `server.connect()`:

```ts
const appOnly = createAppOnlyToolGate(server, {
    exposeAlways: process.env.LOKKA_EXPOSE_APP_TOOLS === "true",
});
```

**Each app-only tool registration.** Wrap it, for all 18 tools whose visibility is `["app"]`:

```ts
appOnly.add(server.registerTool("lokka-set-guardrails-enabled", { /* unchanged */ }, handler));
```

**The `Lokka-Microsoft` handler.** Where it reads the `lokka/origin` marker to decide whether to skip the
guardrail check, also require `appOnly.appCallsTrusted()` and `!guardrailsLocked()`.

**The guardrails manager.**

- Call `assertGuardrailsUnlocked()` first in the three functions that change guardrails: set enabled, set a
  scope's policy, and remove a tenant rule.
- After loading the store, if `guardrailsLocked()`, set `enabled` to true in memory only.
- Keep a `configured` flag that is true once a store file has been read or a change has been saved.
- In the summary returned by `lokka-get-guardrails`, add `locked`, and choose the note in this order:
  `LOCKED_NOTE` when locked, `NOT_CONFIGURED_NOTE` when disabled and not configured, otherwise the existing
  text.

**The guardrail block message.** When locked, end it with `LOCKED_BLOCK_ADVICE` instead of the advice to open
the Guardrails app.

**The Guardrails app.** Return `locked` from `lokka-get-guardrails-config` so the app can show a read-only
state. Without that, a toggle in the app gets an error result while the lock is on.

**Docs.** One README line each for `LOKKA_GUARDRAILS_LOCK` and `LOKKA_EXPOSE_APP_TOOLS`.

## Behaviour by client

| Client | App-only tools | Change guardrails | Origin marker skips guardrails |
| --- | --- | --- | --- |
| No MCP Apps declared, 2.2.0 today | Listed and callable | Yes | Yes |
| No MCP Apps declared, with the change | Not listed, refused | No | No |
| MCP Apps declared, with the change | Listed and callable | Yes, from the app | Yes |
| Any client, lock on, with the change | As above | No | No |

## How it was tested

I compiled both modules with `tsc --strict` (TypeScript 5.9) and wired them into a local copy of the published
2.2.0 build, as described above. In that copy the gate received every tool whose visibility excludes `model`.

- `guardrails-app-only.test.mjs` passes 2 of 8 on 2.2.0 as published and 8 of 8 with the change. The two that
  pass on 2.2.0 check that existing behaviour is preserved.
- A plain stdio client that calls the three guardrail tools the way a model would can switch guardrails on and
  off on 2.2.0. With the change the tools are not listed, both attempts are refused, and no `guardrails.json`
  is written.

Tested on Node 24 with `@modelcontextprotocol/sdk` 1.32.3.

To run the test against a build:

```
LOKKA_MAIN=path/to/build/main.js node --test guardrails-app-only.test.mjs
```

Moved into the package's `test/` folder it finds `../build/main.js` without `LOKKA_MAIN`. It is safe to run
anywhere. Each case starts Lokka with an empty temporary `LOKKA_CONFIG_DIR`, in client-token mode with no
token, and with credential variables removed from its environment.

## Not tested

- **A real MCP Apps host.** The "MCP Apps client" in the tests is a raw JSON-RPC client that declares the
  extension the way the specification describes. I have not confirmed that any shipping host declares it. If
  one renders the apps without declaring it, the apps stop working there until `LOKKA_EXPOSE_APP_TOOLS=true`
  is set. This is the main thing to check before a release.
- **The app UI.** It doesn't yet know about the lock.
- **A signed-in tenant.** Every run was without credentials, so nothing reached Microsoft Graph.

## Decisions for the maintainer

- **Hosts without MCP Apps lose the tool route to guardrails.** They never had the app, but until now a user
  could ask the model to turn guardrails on. With the change, the routes on those hosts are the lock and
  editing `guardrails.json`.
- **The lock also removes the Graph Explorer exemption.** A lock that a `_meta` field can step around isn't a
  lock. You may prefer to keep user-driven runs exempt.
- **A host that declares MCP Apps but leaks app-only tools to the model is still exposed.** That is a host
  bug against a MUST in the specification. An elicitation prompt before any change that relaxes the policy
  would be a second layer. It is not part of this proposal.
- **Guardrails stay off by default.** This proposal doesn't change the default.

## Implementation notes

- The gate enables tools on `notifications/initialized`. A client that lists tools before sending it gets the
  short list first, then `tools/list_changed`.
- A refused call returns the SDK's own message, "Tool lokka-set-guardrails-enabled disabled". A wrapper could
  give a clearer one.
- The gate chains any `oninitialized` handler that was already set on the underlying server.
