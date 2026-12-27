export interface Clock { now(): Date }
export const systemClock: Clock = { now: () => new Date() };
/** Starts at a chosen instant, then advances in real time. */
export function offsetClock(startIso: string): Clock {
  const offset = new Date(startIso).getTime() - Date.now();
  return { now: () => new Date(Date.now() + offset) };
}
/** Fully manual clock for deterministic tests. */
export class ManualClock implements Clock {
  private t: number;
  constructor(iso: string) { this.t = new Date(iso).getTime(); }
  now() { return new Date(this.t); }
  set(iso: string) { this.t = new Date(iso).getTime(); }
  advanceMinutes(m: number) { this.t += m * 60_000; }
}
