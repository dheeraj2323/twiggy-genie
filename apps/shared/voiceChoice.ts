// A voice choice identifies only the just-presented list. Targets stay server-side.
export type VoiceChoiceKind = "add" | "cancel";
export interface VoiceChoice { ref: string; kind: VoiceChoiceKind }
export interface VoiceSelection { kind: VoiceChoiceKind; index: number | null }

const ordinal: Record<string, number> = { "1": 0, one: 0, first: 0, "2": 1, two: 1, second: 1, "3": 2, three: 2, third: 2 };

// Match a complete instruction in the original transcript. No translation,
// substring matching, disjunctions, revisions, or bare checkout affirmatives.
export function voiceSelection(input: string): VoiceSelection | null {
  const text = input.toLowerCase().trim().replace(/[.!]+$/, "").replace(/\s+/g, " ")
    .replace(/^please /, "").replace(/,? please$/, "");
  const add = text.match(/^add (?:the )?(?:option (?:number )?(one|two|three|[123])|(first|second|third) (?:one|option|dish))(?: to (?:my |the )?cart)?$/);
  if (add) return { kind: "add", index: ordinal[add[1] ?? add[2]] };
  const cancel = text.match(/^confirm cancellation(?: (?:of|for) order (?:number )?(one|two|three|[123]))?$/);
  if (cancel) return { kind: "cancel", index: cancel[1] ? ordinal[cancel[1]] : null };
  return null;
}
