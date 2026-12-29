/**
 * WHO THE BOARD THINKS IS HERE, and whether it may draw — the shell's pure
 * decisions, in a plain module beside it as `./format` is.
 *
 * Plain `.ts` so a unit test can import them without loading the shell's
 * views, which only Solid's compiler can build. The shell (`./app`) and the
 * entry (`./main`) import them from here.
 */

import { LOCAL_OWNER, may, type Principal, type Role } from "@odu/cordis/principal";

/**
 * DOES THIS DAEMON HAVE A DOOR? `null` when the answer could not be fetched
 * before the first render — a daemon that is down, not one without a door.
 */
export type DoorState = boolean | null;

/** What `whoami` answers — the auth row's `Who`, spelled from the principal
 *  it carries so this module names no row: a person, or nobody. */
type Who = Principal | { readonly kind: "anonymous" };

/**
 * WHO THIS PAGE APPLIES A ROW'S FLOOR TO. Pure, and exported, because it is
 * the one decision every control's visibility rests on:
 *
 *   - **no door** (`false`) ⇒ the LOCAL OWNER. A loopback daemon has no
 *     identity provider, so the person at this machine IS its owner and every
 *     floor is held — the same rule `may()` states for `local`.
 *   - **door, whoami still in flight, or anonymous** ⇒ nobody. Nothing
 *     privileged is drawn before the answer arrives, and a sign-in page draws
 *     none of it.
 *   - **door, answered with a person** ⇒ that person, with their role.
 */
export function principalOf(door: DoorState, who: Who | null): Principal | null {
  if (door === false) return LOCAL_OWNER;
  if (door === null) return null;
  return who === null || who.kind === "anonymous" ? null : who;
}

/** Does this principal hold `floor`? Nothing held by nobody. */
export function holds(principal: Principal | null, floor: Role): boolean {
  return principal !== null && may(principal, floor);
}

/** THE DOOR AFTER AN ANSWER. A re-ask that could not reach the host is not an
 *  answer — the wire already says the connection is down — so a door the page
 *  already knew stays known rather than going back to unknown and taking the
 *  board with it. */
export function doorAfterAnswer(known: DoorState, answer: DoorState): DoorState {
  return answer === null ? known : answer;
}

/** May the board be drawn? With no door it always may; with one, only for a
 *  person who is not anonymous; with an unknown door, not until it answers. */
export function showsBoard(door: DoorState, who: Who | null): boolean {
  if (door === false) return true;
  if (door === null) return false;
  return who !== null && who.kind !== "anonymous";
}
