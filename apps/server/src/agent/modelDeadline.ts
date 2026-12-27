import { AppError } from "../errors.ts";

// Only bound inference. Database operations, receipts and confirmation recovery
// must run to completion even when the provider stops responding.
export const TURN_MODEL_MS = 25_000;
export async function withinModelDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const expired = new AppError("LLM_UNAVAILABLE", "Genie took too long to respond. Please try again shortly.", 503);
  if (ms <= 0) throw expired;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(expired);
      controller.abort(expired);
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
