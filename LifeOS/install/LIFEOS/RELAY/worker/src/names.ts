// The names the Worker speaks and writes: the assistant's and the principal's. deploy.ts pushes them as the DA_NAME and
// PRINCIPAL_NAME bindings from the install's identity, so no line a caller hears or the model reads is ever authored
// with a name in it, and a stale deployment without the bindings still says something plain, never a template token.

export interface Names {
	/** The assistant's name, as callers hear it. */
	da: string;
	/** The principal's first name. */
	principal: string;
}

/** What the Worker says when the bindings are absent. */
export const NEUTRAL_NAMES: Names = { da: "your assistant", principal: "the owner" };

/** The token the app door's header names carry when DA_NAME is unset or holds no letter or digit. */
export const HEADER_FALLBACK = "Assistant";

/** The three headers a phone signs a connection with: `X-<name>-Key`, `X-<name>-Time`, `X-<name>-Sig`. */
export interface TalkHeaders { key: string; time: string; sig: string }

/**
 * F54: the app door's header names, from the assistant's name in the DA_NAME binding, so the source never carries an
 * assistant's name and an exported copy never reads a header name with a template token in it (Bun and Workers throw on
 * one). The name is reduced to an HTTP token the same way the phone app must: accents dropped, then every character but
 * an ASCII letter or digit removed, so "Zoë Ann" signs as X-ZoeAnn-Key. Nothing usable left, or no binding, gives
 * X-Assistant-Key. Header names are case-insensitive, so the case of the name does not matter.
 */
export function talkHeaders(env: { DA_NAME?: string }): TalkHeaders {
	const token = (env.DA_NAME ?? "").normalize("NFD").replace(/[^A-Za-z0-9]/g, "") || HEADER_FALLBACK;
	return { key: `X-${token}-Key`, time: `X-${token}-Time`, sig: `X-${token}-Sig` };
}

/** The names from the Worker's bindings; an empty or missing binding falls back to the plain wording. */
export function namesFrom(env: { DA_NAME?: string; PRINCIPAL_NAME?: string }): Names {
	return { da: env.DA_NAME?.trim() || NEUTRAL_NAMES.da, principal: env.PRINCIPAL_NAME?.trim() || NEUTRAL_NAMES.principal };
}
