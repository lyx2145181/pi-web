import { isPathWithinRoots } from "./path-security";

interface Reservation {
  writes: Set<string>;
  shared: Set<string>;
}

declare global {
  var __piDirectoryMutations: Set<Reservation> | undefined;
}

export class DirectoryMutationBusyError extends Error {
  constructor() {
    super("An overlapping folder operation is in progress; try again");
  }
}

function reservationPath(path: string): string {
  // Default macOS volumes ignore case and Unicode composition. Fold only
  // reservation keys, conservatively also on case-sensitive Darwin volumes.
  return process.platform === "darwin" ? path.normalize("NFD").toUpperCase().normalize("NFD") : path;
}

function covers(writes: Set<string>, paths: Set<string>): boolean {
  for (const target of paths) if (isPathWithinRoots(target, writes)) return true;
  return false;
}

/** Fail fast, in this process only. Callers supply canonical paths and any
 * entry paths they depend on. Shared directories need to stay in place, but
 * don't block operations in their unrelated children or other shared users. */
export function reserveDirectoryMutation(writes: string[], shared: string[] = []): () => void {
  const active = globalThis.__piDirectoryMutations ??= new Set();
  const reservation = { writes: new Set(writes.map(reservationPath)), shared: new Set(shared.map(reservationPath)) };
  for (const other of active) {
    if (covers(reservation.writes, other.writes) || covers(other.writes, reservation.writes)
      || covers(reservation.writes, other.shared) || covers(other.writes, reservation.shared)) {
      throw new DirectoryMutationBusyError();
    }
  }
  active.add(reservation);
  return () => { active.delete(reservation); };
}
