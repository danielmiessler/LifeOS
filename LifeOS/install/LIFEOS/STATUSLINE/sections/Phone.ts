import type { State } from "../State";
import { fit } from "../Width";
import { sessionForms } from "./Header";

/**
 * The phone layout's session row, unlabelled, under the header. The phone draws the header, this row, current state,
 * context, models, cosmos and the quote; the subscription, money, WORK, INPUTS, version and load-fix rows stay off it.
 */
export function renderPhone(state: State): string {
  if (!state.geometry.phone) return "";
  // The phone layout has no label, so the unlabelled forms only.
  const session = sessionForms(state, state.geometry.content).slice(1);
  return session.length ? `${fit(state.geometry.content, ...session)}\n` : "";
}
