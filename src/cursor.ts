import { ValidationError } from "./errors.js";
import type { Sort } from "./domain.js";

export interface CursorPayload {
  s: Sort;
  /** Value of the sort column for the last returned row. */
  v: number;
  /** Id of the last returned row; tiebreaker that makes the ordering total. */
  id: string;
}

export function encodeCursor(c: CursorPayload): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

export function decodeCursor(raw: string, expectedSort: Sort): CursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new ValidationError("Invalid cursor");
  }
  const c = parsed as Partial<CursorPayload> | null;
  if (
    !c ||
    typeof c.v !== "number" ||
    !Number.isFinite(c.v) ||
    typeof c.id !== "string" ||
    typeof c.s !== "string"
  ) {
    throw new ValidationError("Invalid cursor");
  }
  if (c.s !== expectedSort) {
    throw new ValidationError("Cursor was issued for a different sort order");
  }
  return { s: c.s, v: c.v, id: c.id };
}
