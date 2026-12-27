// Deterministic one-time Explore-to-Genie navigation coordinator for first user prompts
// (both text and valid completed voice transcripts).
// Guarantees:
// - Opening/closing the floating widget never navigates.
// - First valid text prompt or first valid completed voice transcript from Explore
//   triggers navigation to the full Genie page ONCE per conversation.
// - Low-confidence, failed, or cancelled voice transcripts never navigate.
// - Subsequent text or voice prompts never re-trigger navigation.
// - Duplicate request IDs are rejected synchronously so a prompt is submitted at most once.

export type AppSection = "explore" | "genie" | "groups" | "diet" | "rewards";

export type PromptSource = "floating_widget" | "genie_page";

export interface PromptNavigationInput {
  currentSection: AppSection;
  origin: "text" | "voice";
  voiceSessionId: string | null;
  source?: PromptSource;
}

export class VoiceNavigationCoordinator {
  private navigatedSessionIds = new Set<string>();
  private navigatedConversation = false;
  private claimedRequestIds = new Set<string>();

  /**
   * Synchronously claims a requestId to enforce exactly-once submission.
   * Returns true if this requestId is fresh and claimed; false if it is a duplicate.
   */
  claimRequest(requestId: string): boolean {
    if (!requestId || this.claimedRequestIds.has(requestId)) return false;
    this.claimedRequestIds.add(requestId);
    return true;
  }

  /**
   * Determines whether submitting a valid prompt (text or completed voice transcript)
   * should automatically navigate from Explore to the full Genie conversation page.
   * Fires at most once per conversation lifecycle (until reset on New Chat / Logout).
   */
  shouldAutoNavigateOnPrompt(input: PromptNavigationInput): boolean {
    if (input.origin === "voice") {
      if (!input.voiceSessionId) return false;
      if (this.navigatedSessionIds.has(input.voiceSessionId)) return false;
      this.navigatedSessionIds.add(input.voiceSessionId);
      this.navigatedConversation = true;
      return input.currentSection !== "genie";
    }

    // Text prompt explicitly submitted from the Floating Genie mini-chat while on Explore:
    // always transition immediately to the full Genie page (even if an earlier voice or
    // Genie-page turn already occurred in this browser tab), and never re-navigate once on Genie.
    if (input.source === "floating_widget") {
      if (input.currentSection === "genie") {
        this.navigatedConversation = true;
        return false;
      }
      this.navigatedConversation = true;
      return input.currentSection === "explore";
    }

    if (this.navigatedConversation) return false;
    if (input.currentSection === "genie") {
      this.navigatedConversation = true;
      return false;
    }
    this.navigatedConversation = true;
    return true;
  }

  /**
   * Backward-compatible voice-only check used by earlier homepage voice tests.
   */
  shouldAutoNavigateToGenie(
    currentSection: AppSection,
    meta: { origin: "text" | "voice"; voiceSessionId: string | null },
  ): boolean {
    if (meta.origin !== "voice" || !meta.voiceSessionId) return false;
    if (this.navigatedSessionIds.has(meta.voiceSessionId)) return false;
    this.navigatedSessionIds.add(meta.voiceSessionId);
    this.navigatedConversation = true;
    return currentSection !== "genie";
  }

  hasNavigatedForSession(voiceSessionId: string | null): boolean {
    return Boolean(voiceSessionId && this.navigatedSessionIds.has(voiceSessionId));
  }

  hasNavigatedForConversation(): boolean {
    return this.navigatedConversation;
  }

  /** Resets conversation navigation state when explicitly starting a new chat or logging out. */
  reset(): void {
    this.navigatedConversation = false;
    this.navigatedSessionIds.clear();
    this.claimedRequestIds.clear();
  }
}
