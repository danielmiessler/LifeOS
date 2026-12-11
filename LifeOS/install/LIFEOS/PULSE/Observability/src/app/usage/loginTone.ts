// How a "log in" account card reads. An account that needs a login is a task for the owner of a real account, so it keeps
// the warning colour; on the shipped template the account is a placeholder nobody set up, so it reads in the quiet colour.
// The card says "Sign in again" and copies the sign-in command on a click; the page never prints the command, whose
// paths name the reader's home folder (ISC-830).

export const LOGIN_QUIET = "var(--pewter)";
export const LOGIN_WARN = "var(--warn)";

export function loginColor(template: boolean): string {
  return template ? LOGIN_QUIET : LOGIN_WARN;
}
