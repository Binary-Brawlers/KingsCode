/** Who sits at the round table. It has six places, and a knight keeps the same one. */
import type { KnightState } from "./knightState.logic";

export const KNIGHT_SEATS = 6;

export type KnightSeats = ReadonlyArray<string | null>;

export const EMPTY_SEATS: KnightSeats = Array.from({ length: KNIGHT_SEATS }, () => null);

export interface SeatCandidate {
  readonly id: string;
  readonly activity: KnightState["activity"];
}

function urgency({ activity }: SeatCandidate): number {
  if (activity === "NeedsYou" || activity === "AskPermission") return 3;
  if (activity === "Error") return 2;
  if (activity === "Sleep" || activity === "Offline") return 0;
  return activity === "Idle" || activity === "Success" || activity === "AllClear" ? 1 : 2;
}

/**
 * Seats the knights in their own order. With more than six, one that works or needs you takes the
 * place of one that rests. Two of the same urgency never swap, so nobody walks in and out for nothing.
 */
export function assignSeats(
  previous: KnightSeats,
  knights: ReadonlyArray<SeatCandidate>,
): KnightSeats {
  const byId = new Map(knights.map((knight) => [knight.id, knight]));
  const seats = previous.map((id) => (id !== null && byId.has(id) ? id : null));
  const seated = new Set(seats);
  const waiting = knights
    .filter(({ id }) => !seated.has(id))
    .toSorted((a, b) => urgency(b) - urgency(a));
  for (const knight of waiting) {
    const free = seats.indexOf(null);
    if (free >= 0) {
      seats[free] = knight.id;
      continue;
    }
    let calmest = -1;
    let least = urgency(knight);
    seats.forEach((id, index) => {
      const sitting = id === null ? undefined : byId.get(id);
      if (sitting && urgency(sitting) < least) {
        least = urgency(sitting);
        calmest = index;
      }
    });
    if (calmest >= 0) seats[calmest] = knight.id;
  }
  return seats.every((id, index) => id === previous[index]) ? previous : seats;
}
