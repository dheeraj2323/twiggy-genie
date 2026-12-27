import type { OrderStage } from "../api.ts";

const labels: Record<NonNullable<OrderStage["lifecycle_status"]>, string> = {
  PLACED: "Order Placed",
  ACCEPTED: "Accepted",
  PREPARING: "Preparing",
  OUT_FOR_DELIVERY: "Out for Delivery",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

/** Keep old order cards readable and never let a conflicting alias override status. */
export function orderStageLabel({ status, lifecycle_status }: OrderStage, compact = false): string {
  if (compact && status !== "confirmed") return status.replaceAll("_", " ");
  const legacy = status === "confirmed" ? "ACCEPTED" : status.toUpperCase();
  if (lifecycle_status && lifecycle_status === legacy) return labels[lifecycle_status];
  return Object.hasOwn(labels, legacy) ? labels[legacy as keyof typeof labels] : status.replaceAll("_", " ");
}
