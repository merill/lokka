/**
 * Operator lock for guardrails.
 *
 * `LOKKA_GUARDRAILS_LOCK=true` pins guardrails on for the life of the process.
 * The person who starts Lokka sets it; nothing that talks to Lokka over MCP can
 * unset it. While it is on:
 *
 *   - guardrails are enforced whatever the stored config says, using the
 *     stored policy, or the default policy when there is none;
 *   - every change to guardrails is refused, including from the Guardrails app;
 *   - nothing is written back to the store.
 *
 * This file holds the check and the wording. See the README beside it for the
 * places in the guardrails manager and the server that call them.
 */

const TRUTHY = new Set(["1", "true", "on", "yes"]);

/** True when the operator lock is on. */
export function guardrailsLocked(env: Record<string, string | undefined> = process.env): boolean {
    return TRUTHY.has((env.LOKKA_GUARDRAILS_LOCK ?? "").trim().toLowerCase());
}

/** Error text for a refused change. Returned to the Guardrails app or any other caller. */
export const GUARDRAILS_LOCKED_MESSAGE =
    "Lokka guardrails are locked by the administrator of this Lokka instance (LOKKA_GUARDRAILS_LOCK) and cannot be changed from this session. To change them, edit guardrails.json and restart Lokka.";

/** Call first in every function that changes guardrails. */
export function assertGuardrailsUnlocked(): void {
    if (guardrailsLocked())
        throw new Error(GUARDRAILS_LOCKED_MESSAGE);
}

/** Status note for the model when the lock is on. */
export const LOCKED_NOTE =
    "Guardrails are enabled and locked by the administrator of this Lokka instance. They cannot be changed from this session, by the AI or in the Lokka Guardrails app. If a model tool call is blocked, tell the user it is not permitted here.";

/**
 * Status note for the model when guardrails are off and have never been
 * configured: no stored config was read and no change has been saved. It
 * replaces wording that attributes the default to a decision by the user.
 */
export const NOT_CONFIGURED_NOTE =
    "Guardrails are off, which is the default; they have not been configured. Until someone turns them on in the Lokka Guardrails app, model tool calls are not limited by method, API path or resource.";

/**
 * Advice appended to a block message when the lock is on. It replaces advice
 * to open the Guardrails app, which cannot change a locked policy.
 */
export const LOCKED_BLOCK_ADVICE =
    "This policy is locked by the administrator of this Lokka instance and cannot be changed from this session. Tell the user the request is not permitted here. Do not retry.";
