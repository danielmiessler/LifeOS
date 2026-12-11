// Relay F45: the phone line is optional. A texting-only install (Linq's free Hobby line, no Twilio number) still
// deploys this Worker, and cf requires every declared secret to hold a value, so deploy.ts pushes each call-only secret
// as CALLS_OFF. That value is published in the docs, so it must never act as a key: the Worker answers every /voice/
// route with 404 while calls are off, before any signature check runs.

/** The value every call-only secret holds while the phone line is off. */
export const CALLS_OFF = "off";

/** True only when the Worker holds a real Twilio auth token, so a published or empty value never opens a call route. */
export function callsEnabled(env: { TWILIO_AUTH_TOKEN?: string }): boolean {
	const token = env.TWILIO_AUTH_TOKEN?.trim() ?? "";
	return token.length > 0 && token !== CALLS_OFF;
}
