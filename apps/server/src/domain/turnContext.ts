// Server-only per-invocation conversation turn authority carried via AsyncLocalStorage.
// Bound exclusively inside in-process conversational MCP dispatch (connectLocal) so
// order-mutating and lifecycle-advancing SQL transactions verify live conversation lease
// ownership atomically without exposing any public tool argument, header, or global mutable state.
import { AsyncLocalStorage } from "node:async_hooks";

export type GuardedTurnOperation = "place_order" | "cancel_order" | "track_order";

/** Recursively freezes a newly detached deep copy so no caller or adapter can mutate private receipts. */
export function deepFreezeClone<T>(value: T): Readonly<T> {
  const copy = structuredClone(value);
  const freeze = (v: unknown): void => {
    if (!v || typeof v !== "object" || Object.isFrozen(v)) return;
    Object.freeze(v);
    for (const child of Object.values(v as Record<string, unknown>)) {
      freeze(child);
    }
  };
  freeze(copy);
  return copy;
}

export interface CommittedPlaceReceipt {
  readonly userId: string;
  readonly confirmationId: string;
  readonly orderId: string;
  /** Detached, deeply frozen server-only copy of the exact committed order DTO. */
  readonly snapshot: Readonly<Record<string, any>>;
}

export interface CommittedCancelReceipt {
  readonly userId: string;
  readonly orderId: string;
  /** Detached, deeply frozen server-only copy of the exact committed cancellation DTO. */
  readonly snapshot: Readonly<Record<string, any>>;
}

export interface ConversationTurnBinding {
  readonly userId: string;
  readonly conversationId: string;
  readonly leaseId: string;
  readonly turn: number;
  /** Private server-only callback invoked when the real orders.place SQL transaction commits. */
  readonly onPlaceReceipt?: (receipt: CommittedPlaceReceipt) => void;
  /** Private server-only callback invoked when the real orders.cancel SQL transaction commits. */
  readonly onCancelReceipt?: (receipt: CommittedCancelReceipt) => void;
}

export interface ConversationTurnAuthority extends ConversationTurnBinding {
  readonly operation: GuardedTurnOperation;
  /** Server-only detached private receipt populated exclusively by orders.place after PostgreSQL COMMIT. */
  committedPlaceReceipt?: CommittedPlaceReceipt;
  /** Server-only detached private receipt populated exclusively by orders.cancel after PostgreSQL COMMIT. */
  committedCancelReceipt?: CommittedCancelReceipt;
}

const turnAuthorityStore = new AsyncLocalStorage<ConversationTurnAuthority>();

export function runWithTurnAuthority<T>(authority: ConversationTurnAuthority, fn: () => Promise<T>): Promise<T> {
  return turnAuthorityStore.run(authority, fn);
}

export function getTurnAuthority(): ConversationTurnAuthority | undefined {
  return turnAuthorityStore.getStore();
}
