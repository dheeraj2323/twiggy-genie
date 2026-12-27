// Only a whole, positive, single-order question can select by position.
// Explicit IDs, mixed requests, negations and cancellations stay with orderEvidence.
export function relativeOrderIndex(input: string): 0 | 1 | null {
  const q = input.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").trim()
    .replace(/[?!.]+$/, "")
    .replace(/^(?:(?:please|also|can you|could you|would you),? )+/, "")
    .replace(/(?:,? (?:also|too|please|as well))+$/, "");
  const subject = q.match(/^(?:(?:(?:provide|show|give|tell|get|check)(?: me)?|what is|what's) )?(?:the )?(?:status|tracking status|eta|update) (?:of|for|on) (.+)$/)?.[1]
    ?? q.match(/^(?:(?:what is|what's|check|show me|show|provide) )?(.+?)(?:'s)? (?:tracking status|status|eta)$/)?.[1]
    ?? q.match(/^(?:where is|where's|track|check|show me|show|locate) (.+)$/)?.[1];
  if (!subject) return null;
  const ref = subject.replace(/^(?:my|the) /, "");
  if (/^(?:(?:previous|prior|second[- ](?:to )?last) order|order before (?:the |my )?(?:last|latest|most recent)(?: order)?)$/.test(ref)) return 1;
  if (/^(?:last|latest|most recent|current) order$/.test(ref)) return 0;
  return null;
}
