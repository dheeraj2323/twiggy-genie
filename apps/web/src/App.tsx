import { useCallback, useEffect, useRef, useState } from "react";
import { cancellationCommand, isActiveOrder, orderStageLabel, restoredTrackingCards, sidebarOrders, upsertOrder, withOrder } from "./lib/orderLifecycle.ts";
import {
  activateDietProfile,
  addCartItem,
  api,
  ApiError,
  chat,
  clearCart,
  createDietProfile,
  createGroupOrder,
  deleteDietProfile,
  duplicateDietProfile,
  getDietState,
  getRewardsSummary,
  removeCartItem,
  rupees,
  searchRestaurants,
  setDietMode,
  subscribeConversationEvents,
  updateDietProfile,
  type ActiveDietContext,
  type Cart,
  type ConversationHistory,
  type DietProfileInput,
  type DietState,
  type Dish,
  type GroupOrder,
  type Order,
  type Preview,
  type Profile,
  type Restaurant,
  type RewardsSummary,
  type SearchResult,
  type ToolEvent,
} from "./api.ts";
import { CartDrawer } from "./components/CartDrawer.tsx";
import { DictationMicButton, DictationStatusStrip } from "./components/DictationControls.tsx";
import { DietProfilesView } from "./components/DietProfilesView.tsx";
import { DishCard } from "./components/DishCard.tsx";
import { ExploreView } from "./components/ExploreView.tsx";
import { GroupOrderView } from "./components/GroupOrderView.tsx";
import { MenuDrawer } from "./components/MenuDrawer.tsx";
import { OrderTracker } from "./components/OrderTracker.tsx";
import { ProfileModal } from "./components/ProfileModal.tsx";
import { RequirementSummary } from "./components/RequirementSummary.tsx";
import { RestaurantCard } from "./components/RestaurantCard.tsx";
import { RewardsView } from "./components/RewardsView.tsx";
import { ToolActivity } from "./components/ToolActivity.tsx";
import { VoiceAssistantBar } from "./components/VoiceAssistantBar.tsx";
import { DIETS, WelcomeScreen } from "./components/WelcomeScreen.tsx";
import type { ChatTurn } from "./lib/chatTypes.ts";
import { scoreDish, scoreRestaurant } from "./lib/matchScore.ts";
import {
  extractRequirements,
  formatAllergen,
  requirementsToSearchParams,
  type ExtractedRequirements,
} from "./lib/requirements.ts";
import {
  type AssistantReplyPayload,
  type ChatRequestOrigin,
  type VoiceSubmissionMeta,
} from "./lib/useVoiceController.ts";
import { useUnifiedVoice } from "./lib/useUnifiedVoice.ts";
import { hindiReview, hindiRetry, hindiUncertain } from "../../shared/hindi.ts";
import { voiceCheckoutPrompt } from "./lib/voiceCheckout.ts";
import { useVoiceDictation } from "./lib/useVoiceDictation.ts";
import { VoiceNavigationCoordinator, type AppSection, type PromptSource } from "./lib/voiceNavigation.ts";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");
const PENDING_GROUP_INVITE_KEY = "twiggy_pending_group_invite";

function extractInviteFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const m = /^\/group\/([A-Za-z0-9_-]{8,128})$/.exec(window.location.pathname);
  return m ? m[1] : null;
}

type Turn = ChatTurn;
type SendMeta = { origin: "text"; source?: PromptSource; action?: "cancel-order" } | VoiceSubmissionMeta;

export function App() {
  const [profile, setProfile] = useState<Profile | null | undefined>(undefined);
  const [err, setErr] = useState("");
  const [pendingInvite, setPendingInvite] = useState<string | null>(() => {
    const fromUrl = extractInviteFromLocation();
    if (fromUrl) {
      sessionStorage.setItem(PENDING_GROUP_INVITE_KEY, fromUrl);
      return fromUrl;
    }
    return sessionStorage.getItem(PENDING_GROUP_INVITE_KEY);
  });

  useEffect(() => {
    api<Profile>("GET", "/profile").then(setProfile, (e) => {
      if (!(e instanceof ApiError && e.status === 401)) setErr(errMsg(e));
      setProfile(null);
    });
  }, []);

  if (profile === undefined) {
    return (
      <div className="boot-screen">
        <span className="pulse-dot" />
        <span>Loading Twiggy Genie…</span>
      </div>
    );
  }
  return profile ? (
    <Shop
      profile={profile}
      setProfile={setProfile}
      pendingInvite={pendingInvite}
      onClearPendingInvite={() => {
        sessionStorage.removeItem(PENDING_GROUP_INVITE_KEY);
        setPendingInvite(null);
        if (typeof window !== "undefined" && window.location.pathname.startsWith("/group/")) {
          window.history.replaceState({}, "", "/");
        }
      }}
    />
  ) : (
    <WelcomeScreen onIn={setProfile} initialError={err} />
  );
}

function Shop({
  profile,
  setProfile,
  pendingInvite,
  onClearPendingInvite,
}: {
  profile: Profile;
  setProfile: (p: Profile | null) => void;
  pendingInvite: string | null;
  onClearPendingInvite: () => void;
}) {
  const [section, setSection] = useState<AppSection>(pendingInvite ? "groups" : "explore");
  const sectionRef = useRef<AppSection>(pendingInvite ? "groups" : "explore");
  sectionRef.current = section;
  const [activeGroup, setActiveGroup] = useState<GroupOrder | null>(null);
  const navCoordinatorRef = useRef(new VoiceNavigationCoordinator());
  const inFlightSendRef = useRef(false);
  const [miniChatOpen, setMiniChatOpen] = useState(false);
  const [dietState, setDietState] = useState<DietState | null>(null);
  const [dietLoading, setDietLoading] = useState(true);
  const [dietBusy, setDietBusy] = useState(false);
  const [rewardsSummary, setRewardsSummary] = useState<RewardsSummary | null>(null);
  const [rewardsLoading, setRewardsLoading] = useState(true);
  const [preferredCouponId, setPreferredCouponId] = useState<string | null>(null);
  const [couponRefreshKey, setCouponRefreshKey] = useState(0);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [conv, setConv] = useState<string | null>(sessionStorage.getItem("conv"));
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [cart, setCart] = useState<Cart | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const updateOrder = useCallback((order: Order) => setOrders(current => upsertOrder(current, order)), []);
  const [sideErr, setSideErr] = useState("");
  const [cartFeedback, setCartFeedback] = useState("");
  const [addingDishId, setAddingDishId] = useState<string | null>(null);
  const [addedDishId, setAddedDishId] = useState<string | null>(null);
  const [menuRestId, setMenuRestId] = useState<string | null>(null);
  const [menuReq, setMenuReq] = useState<ExtractedRequirements | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [lastLiveReply, setLastLiveReply] = useState<AssistantReplyPayload | null>(null);

  const n = useRef(0);
  const textReqSeq = useRef(0);
  const draftVersionRef = useRef(0);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const sendRef = useRef<(text: string, meta?: SendMeta) => Promise<void>>(async () => {});

  const lastTurn = turns.at(-1);
  const expectingConfirmation = Boolean(lastTurn?.who === "genie" && lastTurn.preview && !lastTurn.error && !busy);
  const currentVoicePreview = expectingConfirmation && (section === "genie" || miniChatOpen) && lastTurn?.id === lastLiveReply?.id &&
    lastLiveReply?.preview?.conversationId === conv ? lastLiveReply.preview : undefined;
  const activeToolsBusy = Boolean(busy && lastTurn?.who === "genie" && lastTurn.tools.length > 0 && !lastTurn.text);
  const handleConversationBound = useCallback((id: string) => {
    setConv(id);
    sessionStorage.setItem("conv", id);
  }, []);
  const voice = useUnifiedVoice({
    conversationId: conv,
    onConversationBound: handleConversationBound,
    chatBusy: busy,
    expectingConfirmation,
    currentVoicePreview,
    activeToolsBusy,
    latestAssistantReply: lastLiveReply,
    onSubmitTranscript: useCallback((text: string, meta: VoiceSubmissionMeta) => sendRef.current(text, meta), []),
  });

  const voiceSessionActiveRef = useRef(false);
  voiceSessionActiveRef.current = voice.sessionActive;

  const handleDraftChange = useCallback((next: string) => {
    draftVersionRef.current++;
    setDraft(next);
  }, []);

  const handleDictationTranscript = useCallback((text: string) => {
    setDraft((prev) => {
      const trimmed = prev.trim();
      return trimmed ? `${trimmed} ${text}` : text;
    });
    box.current?.focus();
  }, []);

  const composerDictation = useVoiceDictation({
    onTranscript: handleDictationTranscript,
    getDraftVersion: useCallback(() => draftVersionRef.current, []),
    isContinuousVoiceActive: useCallback(() => voiceSessionActiveRef.current, []),
  });

  // Release microphone immediately if user navigates away from Genie while dictating
  useEffect(() => {
    if (section !== "genie") {
      composerDictation.cancel();
    }
  }, [section, composerDictation.cancel]);

  // Ensure starting continuous voice mode never overlaps with an active dictation capture
  const safeStartContinuousVoice = useCallback(async () => {
    composerDictation.cancel();
    await voice.startSession();
  }, [composerDictation.cancel, voice.startSession]);

  const voiceForUi = { ...voice, startSession: safeStartContinuousVoice };

  const refresh = useCallback(async (clearError = true) => {
    try {
      const [c, o] = await Promise.all([api<Cart>("GET", "/cart"), api<{ orders: Order[] }>("GET", "/orders")]);
      setCart(c);
      setOrders(o.orders);
      if (clearError) setSideErr("");
    } catch (e) {
      setSideErr(errMsg(e));
    }
  }, []);

  const refreshDiet = useCallback(async () => {
    setDietLoading(true);
    try {
      setDietState(await getDietState());
    } catch (e) {
      setSideErr(errMsg(e));
    } finally {
      setDietLoading(false);
    }
  }, []);

  const refreshRewards = useCallback(async () => {
    setRewardsLoading(true);
    try {
      setRewardsSummary(await getRewardsSummary());
      setCouponRefreshKey((k) => k + 1);
    } catch {
      // ignore transient background error; Rewards tab shows explicit errors on action
    } finally {
      setRewardsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    void refreshDiet();
  }, [refreshDiet, profile.diet, profile.city]);

  useEffect(() => {
    void refreshRewards();
  }, [refreshRewards, profile.diet]);

  async function handleToggleDietMode(enabled: boolean) {
    setDietBusy(true);
    setSideErr("");
    try {
      setDietState(await setDietMode(enabled));
    } catch (e) {
      setSideErr(errMsg(e));
      throw e;
    } finally {
      setDietBusy(false);
    }
  }

  async function handleCreateDietProfile(input: DietProfileInput) {
    const res = await createDietProfile(input);
    setDietState(res.state);
  }

  async function handleUpdateDietProfile(id: string, patch: Partial<Omit<DietProfileInput, "activate">>) {
    const res = await updateDietProfile(id, patch);
    setDietState(res.state);
  }

  async function handleDuplicateDietProfile(id: string) {
    const res = await duplicateDietProfile(id);
    setDietState(res.state);
  }

  async function handleActivateDietProfile(id: string, enableDietMode?: boolean) {
    setDietBusy(true);
    setSideErr("");
    try {
      setDietState(await activateDietProfile(id, enableDietMode));
    } catch (e) {
      setSideErr(errMsg(e));
      throw e;
    } finally {
      setDietBusy(false);
    }
  }

  async function handleDeleteDietProfile(id: string, confirmActive: boolean) {
    setDietState(await deleteDietProfile(id, confirmActive));
  }

  const activeDietContext = dietState?.active_context ?? null;

  useEffect(() => {
    if (!conv) return;
    api<ConversationHistory>("GET", `/conversations/${conv}`).then(
      (h) => {
        const byTurn = new Map<number, ToolEvent[]>();
        for (const tc of h.tool_calls ?? []) {
          byTurn.set(tc.turn, [...(byTurn.get(tc.turn) ?? []), tc]);
        }
        let turnNum = 0;
        let lastUser = "";
        setTurns(
          h.messages.map((m) => {
            if (m.role === "user") {
              turnNum++;
              lastUser = m.text;
              return { id: n.current++, who: "user", text: m.text, tools: [] };
            }
            const tools = byTurn.get(turnNum) ?? [];
            return {
              id: n.current++,
              who: "genie",
              userQuery: lastUser,
              text: m.text,
              tools,
              orders: restoredTrackingCards(m.text, tools),
            };
          }),
        );
      },
      () => {
        sessionStorage.removeItem("conv");
        setConv(null);
      },
    );
  }, []);

  const liveOrder = orders.some(isActiveOrder);
  useEffect(() => {
    if (!liveOrder) return;
    const t = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(t);
  }, [liveOrder, refresh]);

  // Real-time UI sync for server-delegated OpenAI GPT-Live turns on the shared conversation.
  useEffect(() => {
    if (voice.voiceProvider !== "openai_live" || !voice.sessionActive || !conv) return;
    const ac = new AbortController();
    const liveTurnByReq = new Map<string, number>();

    void subscribeConversationEvents(
      conv,
      (ev) => {
        if (ev.type === "stream_ready") return;
        const reqId = "request_id" in ev && typeof ev.request_id === "string" ? ev.request_id : "";
        if (ev.type === "turn_start") {
          if (ev.origin !== "voice" || !reqId || liveTurnByReq.has(reqId)) return;
          if (!navCoordinatorRef.current.claimRequest(reqId)) return;
          if (
            navCoordinatorRef.current.shouldAutoNavigateOnPrompt({
              currentSection: sectionRef.current,
              origin: "voice",
              voiceSessionId: ev.live_session_id ?? voice.liveSessionId,
            })
          ) {
            setMiniChatOpen(false);
            sectionRef.current = "genie";
            setSection("genie");
          }
          const genieId = n.current + 1;
          n.current += 2;
          liveTurnByReq.set(reqId, genieId);
          setBusy(true);
          setTurns((ts) => [
            ...ts,
            { id: genieId - 1, who: "user", text: ev.text, tools: [] },
            { id: genieId, who: "genie", userQuery: ev.text, tools: [] },
          ]);
          return;
        }
        if (!reqId) return;
        const targetId = liveTurnByReq.get(reqId);
        if (targetId === undefined) return;
        const patchLive = (f: (t: Turn) => Turn) =>
          setTurns((ts) => ts.map((t) => (t.id === targetId ? f(t) : t)));

        if (ev.type === "tool") {
          patchLive((t) => ({ ...t, tools: [...t.tools, ev] }));
          if (["add_to_cart", "place_order", "cancel_order"].includes(ev.name)) {
            void refresh();
          }
        } else if (ev.type === "message") {
          patchLive((t) => ({ ...t, text: ev.short ?? ev.text }));
        } else if (ev.type === "preview") {
          patchLive((t) => ({ ...t, preview: ev.preview, big: ev.big_order_step }));
        } else if (ev.type === "order") {
          patchLive((t) => withOrder(t, ev.order, ev.offer_cancellation));
          updateOrder(ev.order);
        } else if (ev.type === "error") {
          patchLive((t) => ({ ...t, text: ev.message, error: true, retryable: Boolean(ev.can_retry) }));
        } else if (ev.type === "done") {
          if (ev.failover_used && ev.failover_notice) {
            patchLive((t) => ({ ...t, failoverNotice: ev.failover_notice }));
          }
          setBusy(false);
          void refresh();
        }
      },
      ac.signal,
    ).catch(() => {
      // Ignore abort / transient close when voice session ends
    });

    return () => {
      ac.abort();
    };
  }, [voice.voiceProvider, voice.sessionActive, voice.liveSessionId, conv, refresh, updateOrder]);

  useEffect(() => {
    end.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [turns.length, busy]);

  function flashCart(message: string) {
    setCartFeedback(message);
    setTimeout(() => setCartFeedback((prev) => (prev === message ? "" : prev)), 3000);
  }

  async function send(text: string, reqMeta?: SendMeta) {
    text = text.trim();
    if (!text || busy || inFlightSendRef.current) return;
    const origin: ChatRequestOrigin = reqMeta?.origin ?? "text";
    const source: PromptSource | undefined = reqMeta && reqMeta.origin === "text" ? reqMeta.source : undefined;
    const requestId =
      reqMeta && reqMeta.origin === "voice"
        ? reqMeta.requestId
        : `txt_${++textReqSeq.current}_${Date.now()}`;
    const voiceSessionId = reqMeta && reqMeta.origin === "voice" ? reqMeta.voiceSessionId : null;
    const replyLanguage = reqMeta?.origin === "voice" ? reqMeta.replyLanguage : undefined;
    const hi = replyLanguage === "hi-IN";
    const choice = reqMeta?.origin === "voice" ? reqMeta.choice : undefined;
    if (choice && (choice.conversationId !== conv || choice !== lastLiveReply?.choice ||
        lastTurn?.id !== lastLiveReply.id || !voice.sessionActive || voice.muted || voiceSessionId !== voice.voiceSessionId)) {
      throw new Error("That choice has changed. Please ask Genie to read the options again.");
    }
    const approval = reqMeta?.origin === "voice" ? reqMeta.voicePreview : undefined;
    if (approval && (approval !== currentVoicePreview || voiceSessionId !== voice.voiceSessionId ||
        !voice.sessionActive || voice.muted || approval.expiresAt <= Date.now())) {
      throw new Error("The order preview changed. Please ask Genie to review your order again.");
    }

    if (!navCoordinatorRef.current.claimRequest(requestId)) return;
    inFlightSendRef.current = true;

    // On a valid prompt (text from floating mini-chat or completed voice transcript) submitted
    // from Explore, immediately navigate to the full Genie conversation page and close mini-chat.
    if (
      navCoordinatorRef.current.shouldAutoNavigateOnPrompt({
        currentSection: sectionRef.current,
        origin,
        voiceSessionId,
        source,
      })
    ) {
      setMiniChatOpen(false);
      sectionRef.current = "genie";
      setSection("genie");
    }

    if (origin === "text") {
      voice.stopSpeaking(reqMeta?.origin === "text" ? reqMeta.action : undefined);
      composerDictation.cancel();
    }
    setBusy(true);
    draftVersionRef.current++;
    setDraft("");
    setDrawerOpen(false);
    const id = n.current + 1;
    n.current += 2;
    setTurns((ts) => [...ts, { id: id - 1, who: "user", text, tools: [] }, { id, who: "genie", userQuery: text, tools: [] }]);
    const patch = (f: (t: Turn) => Turn) => setTurns((ts) => ts.map((t) => (t.id === id ? f(t) : t)));
    let replyText = "";
    let fullReply = "";
    let errorSpeech = "";
    const uncertain = "Please check your cart and Orders before trying again.";
    let replyConversation = conv;
    const stream: { checkout?: ReturnType<typeof voiceCheckoutPrompt>; choice?: AssistantReplyPayload["choice"]; completed: boolean } = { completed: false };
    let hadError = false;
    try {
      await chat(
        text,
        conv,
        (e) => {
        if (e.type === "conversation") {
          replyConversation = e.id;
          setConv(e.id);
          sessionStorage.setItem("conv", e.id);
        } else if (e.type === "tool") {
          patch((t) => ({ ...t, tools: [...t.tools, e] }));
          if (origin === "voice" && typeof e.latency_ms === "number") voice.recordToolDuration(e.latency_ms);
          if (["add_to_cart", "place_order", "cancel_order"].includes(e.name)) void refresh();
        } else if (e.type === "message") {
          // Guard against duplicate message emission on partial/interrupted streams
          if (!hadError) {
            if (origin === "voice" && replyConversation && e.voice_choice) {
              stream.choice = { ...e.voice_choice, conversationId: replyConversation };
            }
            fullReply = e.text.trim();
            replyText = e.short?.trim() ?? fullReply;
            const visible = replyText;
            patch((t) => ({ ...t, text: visible }));
          }
        } else if (e.type === "preview") {
          if (origin === "voice") {
            stream.checkout = voiceCheckoutPrompt(e, replyConversation, replyLanguage);
            if (!stream.checkout) replyText = hi ? hindiReview : "Please review the complete order on screen and use the confirmation button.";
          }
          patch((t) => ({ ...t, preview: e.preview, big: e.big_order_step }));
        } else if (e.type === "order") {
          if (!fullReply) fullReply = "See the order details below.";
          patch((t) => withOrder(t, e.order, e.offer_cancellation));
          updateOrder(e.order);
        } else if (e.type === "error") {
          hadError = true;
          errorSpeech = hi ? (e.can_retry ? hindiRetry : hindiUncertain) : e.can_retry ? "I couldn't get an answer right now. Please try again in a moment." : "I couldn't finish that request. " + uncertain;
          patch((t) => ({ ...t, text: e.message?.trim() || errorSpeech, error: true, retryable: Boolean(e.can_retry), preview: undefined }));
        } else if (e.type === "done") {
          stream.completed = true;
          if (!hadError && e.failover_used && e.failover_notice) {
            patch((t) => ({ ...t, failoverNotice: e.failover_notice }));
          }
        }
      },
      { request_id: requestId, channel: "web_text", reply_language: replyLanguage,
        voice_choice_ref: choice?.ref,
        voice_preview_turn: approval === null ? null : approval?.turn },
      );
      if (!hadError && !replyText && fullReply) {
        replyText = fullReply;
        patch((t) => t.preview ? t : { ...t, text: fullReply });
      }
    } catch (e) {
      if (!hadError) {
        hadError = true;
        // The backend may have committed a change. Keep receipts, disarm partial previews and never replay.
        const reason = e instanceof ApiError ? e.message : "I lost the connection to Genie.";
        errorSpeech = hi ? hindiUncertain : reason + " " + uncertain;
        patch((t) => ({ ...t, text: (t.order && t.text ? t.text + "\n\n" : "") + errorSpeech, error: true, retryable: false, preview: undefined }));
      }
    } finally {
      inFlightSendRef.current = false;
      setBusy(false);
    }
    // The chat card uses the short introduction. Speech needs the actual
    // items, amount and question, even when that introduction is empty.
    const checkout = stream.completed && !hadError ? stream.checkout : null;
    const speech = hadError ? errorSpeech : checkout?.text ?? replyText;
    if (speech.trim() && (!hadError || origin === "voice")) {
      setLastLiveReply({ id, text: speech, origin, requestId, voiceSessionId, preview: checkout?.preview,
        choice: stream.completed && !hadError && !checkout ? stream.choice : undefined });
    }
    void refresh();
    box.current?.focus();
  }
  sendRef.current = send;

  async function handleAddDish(dish: Dish, restaurantName: string, req?: ExtractedRequirements) {
    setSideErr("");
    setAddingDishId(dish.dish_id);
    try {
      const extraAllergens = req?.hard.allergens.filter((a) => !profile.allergens.includes(a));
      const updated = await addCartItem(dish.dish_id, {
        mode: "add",
        quantity: 1,
        ...(req?.hard.maxBudget ? { max_total: req.hard.maxBudget } : {}),
        ...(req?.hard.maxEta ? { max_eta_minutes: req.hard.maxEta } : {}),
        ...(extraAllergens?.length ? { avoid_allergens: extraAllergens } : {}),
      });
      setCart(updated);
      setAddedDishId(dish.dish_id);
      flashCart(`Added ${dish.name} from ${restaurantName}`);
      setTimeout(() => setAddedDishId((cur) => (cur === dish.dish_id ? null : cur)), 1800);
    } catch (e) {
      setSideErr(errMsg(e));
      setDrawerOpen(true);
      await refresh(false);
    } finally {
      setAddingDishId(null);
    }
  }

  async function handleUpdateRequirements(turnId: number, nextReq: ExtractedRequirements) {
    setTurns((ts) => ts.map((t) => (t.id === turnId ? { ...t, editedReq: nextReq, updatingSearch: true } : t)));
    try {
      const params = requirementsToSearchParams(nextReq, profile);
      const res = await searchRestaurants(params);
      setTurns((ts) => ts.map((t) => (t.id === turnId ? { ...t, editedReq: nextReq, editedSearch: res, updatingSearch: false } : t)));
      if (cart?.items.length && (cart.max_total !== nextReq.hard.maxBudget || cart.max_eta_minutes !== nextReq.hard.maxEta)) {
        try {
          const first = cart.items[0];
          const synced = await addCartItem(first.dish_id, {
            mode: "set",
            quantity: first.quantity,
            max_total: nextReq.hard.maxBudget,
            max_eta_minutes: nextReq.hard.maxEta,
          });
          setCart(synced);
        } catch (syncErr) {
          setSideErr(errMsg(syncErr));
        }
      }
    } catch (e) {
      setSideErr(errMsg(e));
      setTurns((ts) => ts.map((t) => (t.id === turnId ? { ...t, updatingSearch: false } : t)));
    }
  }

  async function handleSetQty(dishId: string, qty: number) {
    setSideErr("");
    try {
      const updated = qty <= 0 ? await removeCartItem(dishId) : await addCartItem(dishId, { mode: "set", quantity: qty });
      setCart(updated);
    } catch (e) {
      setSideErr(errMsg(e));
      await refresh(false);
    }
  }

  async function handleRemove(dishId: string) {
    setSideErr("");
    try {
      setCart(await removeCartItem(dishId));
    } catch (e) {
      setSideErr(errMsg(e));
      await refresh(false);
    }
  }

  async function handleClear() {
    setSideErr("");
    try {
      setCart(await clearCart());
      flashCart("Cart cleared");
    } catch (e) {
      setSideErr(errMsg(e));
      await refresh(false);
    }
  }

  async function logout() {
    voice.cancelVoice();
    navCoordinatorRef.current.reset();
    setMiniChatOpen(false);
    setLastLiveReply(null);
    await api("POST", "/auth/logout").catch(() => {});
    sessionStorage.removeItem("conv");
    setProfile(null);
  }

  function startNewChat() {
    voice.cancelVoice();
    navCoordinatorRef.current.reset();
    setLastLiveReply(null);
    sessionStorage.removeItem("conv");
    setConv(null);
    setTurns([]);
    box.current?.focus();
  }

  const lastId = turns.at(-1)?.id;
  const examples =
    profile.diet === "jain"
      ? [
          "Get me a light Jain lunch with less oil",
          "Jain dessert under ₹150",
          "Which restaurants are open right now?",
        ]
      : profile.diet === "nonveg"
        ? [
            "I need spicy chicken biryani under ₹300, with less masala",
            "Spicy food under ₹300 that arrives in 30 minutes",
            "Which restaurants are open right now?",
          ]
        : [
            "Something spicy under ₹300 that arrives in 30 minutes",
            "A light vegetarian dinner with less oil under ₹350",
            "Which restaurants are open right now?",
          ];

  return (
    <div className="shell">
      <header className="topbar">
        <button
          type="button"
          className="brand-group brand-home-btn"
          onClick={() => setSection("explore")}
          aria-label="Twiggy Genie Home"
        >
          <span className="brand-mark" aria-hidden="true">T</span>
          <span>
            <strong className="brand-name">Twiggy Genie</strong>
            <span className="brand-tag">Food Discovery &amp; Ordering</span>
          </span>
        </button>

        <nav className="primary-nav" aria-label="Main sections">
          <button
            type="button"
            className={section === "explore" ? "nav-tab active" : "nav-tab"}
            aria-current={section === "explore" ? "page" : undefined}
            onClick={() => setSection("explore")}
          >
            Explore
          </button>
          <button
            type="button"
            className={section === "genie" ? "nav-tab active" : "nav-tab"}
            aria-current={section === "genie" ? "page" : undefined}
            onClick={() => setSection("genie")}
          >
            <span>Genie</span>
            {voice.sessionActive && <span className="nav-live-dot" aria-label="Voice session active" />}
          </button>
          <button
            type="button"
            className={section === "groups" ? "nav-tab active" : "nav-tab"}
            aria-current={section === "groups" ? "page" : undefined}
            onClick={() => setSection("groups")}
          >
            Group Order
          </button>
          <button
            type="button"
            className={section === "diet" ? "nav-tab active" : "nav-tab"}
            aria-current={section === "diet" ? "page" : undefined}
            onClick={() => setSection("diet")}
          >
            Diet Profiles
          </button>
          <button
            type="button"
            className={section === "rewards" ? "nav-tab active" : "nav-tab"}
            aria-current={section === "rewards" ? "page" : undefined}
            onClick={() => {
              setSection("rewards");
              void refreshRewards();
            }}
          >
            Rewards{rewardsSummary && rewardsSummary.points_balance > 0 ? ` (${rewardsSummary.points_balance})` : ""}
          </button>
        </nav>

        <div className="topbar-actions">
          <div className="topbar-mode-wrap" role="group" aria-label="Normal or Diet Mode">
            <button
              type="button"
              className={`mode-chip${dietState?.diet_mode_enabled ? " diet-on" : ""}`}
              disabled={dietBusy || dietLoading}
              aria-pressed={Boolean(dietState?.diet_mode_enabled)}
              onClick={() => void handleToggleDietMode(!dietState?.diet_mode_enabled)}
              title="Toggle between Normal Mode and Diet Mode"
            >
              {dietState?.diet_mode_enabled ? "🥗 Diet Mode: ON" : "Normal Mode"}
            </button>
            {dietState?.diet_mode_enabled && dietState.profiles.length > 0 && (
              <select
                className="active-diet-select"
                aria-label="Switch active diet profile"
                disabled={dietBusy}
                value={dietState.active_profile_id ?? ""}
                onChange={(e) => {
                  if (e.target.value) void handleActivateDietProfile(e.target.value, true);
                }}
              >
                {dietState.profiles.map((dp) => (
                  <option key={dp.id} value={dp.id}>{dp.name}</option>
                ))}
              </select>
            )}
          </div>

          <button type="button" className="profile-pill" onClick={() => setSettingsOpen(true)} aria-label="Edit profile">
            <span className="pill-diet">{DIETS.find(([k]) => k === profile.diet)?.[1]}</span>
            <span className="pill-sep">·</span>
            <span>{profile.city}</span>
            {profile.allergens.length > 0 && (
              <span className="pill-avoid">No {profile.allergens.map(formatAllergen).join(", ")}</span>
            )}
          </button>

          <button
            type="button"
            className="cart-btn"
            onClick={() => setDrawerOpen((v) => !v)}
            aria-expanded={drawerOpen}
          >
            🛒 Cart {cart?.item_count ? <span className="cart-count">{cart.item_count}</span> : null}
          </button>

          <button type="button" className="btn-ghost sm" onClick={() => void logout()}>
            Log out
          </button>
        </div>
      </header>

      {voice.sessionActive && (section === "diet" || section === "rewards") && (
        <div className="active-voice-global-strip" role="status">
          <span className="listen-dot" aria-hidden="true" />
          <span>Voice session is still active in Genie.</span>
          <div className="actions">
            <button type="button" className="btn-outline sm" onClick={() => setSection("genie")}>
              Return to Genie
            </button>
            <button type="button" className="btn-danger sm" onClick={voice.endSession}>
              End Voice Session
            </button>
          </div>
        </div>
      )}

      <div className="workspace">
        {section === "groups" ? (
          <GroupOrderView
            initialGroup={activeGroup}
            pendingInviteToken={pendingInvite}
            onConsumePendingInvite={onClearPendingInvite}
            onOrderUpdated={() => {
              void refresh(false);
              void refreshRewards();
            }}
            onBrowseExplore={() => setSection("explore")}
          />
        ) : section === "rewards" ? (
          <RewardsView
            summary={rewardsSummary}
            dietState={dietState}
            loading={rewardsLoading}
            onUpdated={(s) => {
              setRewardsSummary(s);
              setCouponRefreshKey((k) => k + 1);
            }}
            onRefresh={refreshRewards}
            onUseCouponInCart={(couponId) => {
              setPreferredCouponId(couponId);
              setCouponRefreshKey((k) => k + 1);
              setDrawerOpen(true);
              if (!cart?.items.length) setSection("explore");
            }}
          />
        ) : section === "diet" ? (
          <DietProfilesView
            profile={profile}
            dietState={dietState}
            loading={dietLoading}
            onToggleMode={handleToggleDietMode}
            onCreate={handleCreateDietProfile}
            onUpdate={handleUpdateDietProfile}
            onDuplicate={handleDuplicateDietProfile}
            onActivate={handleActivateDietProfile}
            onDelete={handleDeleteDietProfile}
          />
        ) : section === "explore" ? (
          <ExploreView
            profile={profile}
            dietState={dietState}
            turns={turns}
            voice={voiceForUi}
            chatBusy={busy}
            miniChatOpen={miniChatOpen}
            onMiniChatOpenChange={setMiniChatOpen}
            onSendMessage={(text) => void send(text, { origin: "text", source: "floating_widget" })}
            addingDishId={addingDishId}
            addedDishId={addedDishId}
            onViewMenu={(rid) => {
              setMenuRestId(rid);
              setMenuReq(null);
            }}
            onAddDish={(d, rName) => void handleAddDish(d, rName)}
            onOpenProfile={() => setSettingsOpen(true)}
            onOpenDietProfiles={() => setSection("diet")}
            onAskGenie={(prompt?: string) => {
              setSection("genie");
              if (typeof prompt === "string" && prompt.trim()) void send(prompt, { origin: "text" });
            }}
          />
        ) : (
        <main className="chat-pane">
          <header className="genie-page-head">
            <div className="genie-page-identity">
              <span className="genie-avatar" aria-hidden="true">G</span>
              <div>
                <strong>Genie Food Assistant</strong>
                <span className="muted-xs">
                  {profile.city} · {DIETS.find(([k]) => k === profile.diet)?.[1]}
                  {profile.allergens.length > 0 ? ` · Avoiding ${profile.allergens.map(formatAllergen).join(", ")}` : ""}
                </span>
              </div>
              {voice.sessionActive && (
                <span className="voice-state-badge ok" role="status">Voice active</span>
              )}
            </div>
            <div className="actions">
              <button type="button" className="btn-ghost sm" onClick={() => setSection("explore")}>
                ← Explore Restaurants
              </button>
              {turns.length > 0 && (
                <button type="button" className="btn-outline sm" onClick={startNewChat} disabled={busy}>
                  New chat
                </button>
              )}
            </div>
          </header>
          {activeDietContext && (
            <div className="chat-diet-strip" role="status">
              <span className="status-pill ok">🥗 Diet Mode</span>
              <span>
                <strong>{activeDietContext.profile_name}</strong>
                {" · "}
                {activeDietContext.weekday.toUpperCase()}:{" "}
                {activeDietContext.today_preference === "veg_only"
                  ? "Vegetarian only"
                  : activeDietContext.today_preference === "nonveg_only"
                    ? "Non-veg only"
                    : activeDietContext.today_preference === "jain_only"
                      ? "Jain only"
                      : "Any"}
                {activeDietContext.is_rest_day ? " (Rest Day)" : ""}
                {activeDietContext.meal_budget !== null ? ` · Budget ≤ ${rupees(activeDietContext.meal_budget)}` : ""}
              </span>
              <button type="button" className="link-btn sm" onClick={() => setSection("diet")}>
                Switch
              </button>
            </div>
          )}
          <div className="stream" aria-live="polite" aria-busy={busy}>
            {!turns.length && (
              <section className="empty-hero">
                <span className="hero-badge">✦ Grounded · Safe · Transparent</span>
                <h1>What are you craving in {profile.city}?</h1>
                <p>
                  Describe dishes, spice levels, budget, delivery time, or preparation notes. Genie shows real restaurants, live menus, and transparent requirement match scores.
                </p>
                <div className="starter-grid">
                  {examples.map((ex) => (
                    <button key={ex} type="button" className="starter-card" onClick={() => void send(ex, { origin: "text" })}>
                      <span>{ex}</span>
                      <span aria-hidden="true">→</span>
                    </button>
                  ))}
                </div>
                <div className="hero-alt-entry">
                  <button type="button" className="btn-outline" onClick={() => setSection("explore")}>
                    🍽 Or explore all restaurants in {profile.city} manually →
                  </button>
                </div>
              </section>
            )}

            {turns.map((t) => {
              const isCurrent = t.id === lastId;
              const lastSearchTool = t.tools.filter((x) => x.name === "search_restaurants" && x.ok).at(-1);
              const searchRes = (t.editedSearch ?? lastSearchTool?.result) as SearchResult | undefined;
              const req =
                t.editedReq ??
                (t.who === "genie" && t.userQuery && searchRes
                  ? extractRequirements(t.userQuery, profile, {
                      searchArgs: lastSearchTool?.args,
                      searchedRestaurant: searchRes.searched_for?.restaurant,
                      limitsApplied: searchRes.limits_applied,
                    })
                  : null);

              return (
                <article key={t.id} className={`msg ${t.who}${t.error ? " err" : ""}`}>
                  <span className="sr">{t.who === "user" ? "You" : "Genie"}:</span>

                  {t.who === "user" ? (
                    <div className="bubble user">{t.text}</div>
                  ) : (
                    <div className="genie-turn">
                      <ToolActivity tools={t.tools} busy={busy && isCurrent} />

                      {t.text ? (
                        <div className="bubble genie">
                          <p className="msg-text">{t.text.replaceAll("**", "")}</p>
                          {t.failoverNotice && !t.error && (
                            <p className="failover-notice" role="status">{t.failoverNotice}</p>
                          )}
                          {t.error && t.retryable && t.userQuery && !busy && (
                            <div className="turn-retry-row">
                              <button
                                type="button"
                                className="btn-ghost sm retry-turn-btn"
                                onClick={() => void send(t.userQuery!, { origin: "text" })}
                              >
                                Try again
                              </button>
                            </div>
                          )}
                        </div>
                      ) : (
                        !t.preview &&
                        busy &&
                        isCurrent && (
                          <div className="bubble genie typing">
                            <span className="typing-dots" aria-label="Genie is typing">
                              <i /><i /><i />
                            </span>
                            <span>
                              {t.tools.length ? "Checking results & building your recommendations…" : "Understanding your request…"}
                            </span>
                          </div>
                        )
                      )}

                      {req && searchRes && (
                        <RequirementSummary
                          requirements={req}
                          profile={profile}
                          updating={t.updatingSearch}
                          onUpdate={(next) => void handleUpdateRequirements(t.id, next)}
                          onOpenProfile={() => setSettingsOpen(true)}
                        />
                      )}

                      {t.updatingSearch && (
                        <div className="state-box compact">
                          <span className="pulse-dot" />
                          <span>Refreshing real catalog results with updated requirements…</span>
                        </div>
                      )}

                      {searchRes && !t.updatingSearch && (
                        <SearchSection
                          search={searchRes}
                          req={req}
                          dietContext={activeDietContext}
                          addingDishId={addingDishId}
                          addedDishId={addedDishId}
                          onViewMenu={(rid) => {
                            setMenuRestId(rid);
                            setMenuReq(req);
                          }}
                          onAddDish={(d, rName) => void handleAddDish(d, rName, req ?? undefined)}
                        />
                      )}

                      {t.preview && (
                        <ChatPreviewCard
                          p={t.preview}
                          big={!!t.big}
                          active={isCurrent && !busy}
                          yes={() => void send("yes", { origin: "text" })}
                          change={() => box.current?.focus()}
                        />
                      )}

                      {(t.orders ?? (t.order ? [t.order] : [])).map(o => {
                        const command = cancellationCommand(t, o, orders, isCurrent && !busy);
                        return <ChatOrderCard key={o.order_id} o={o} onCancel={command ? () => void send(command, { origin: "text", action: "cancel-order" }) : undefined} />;
                      })}
                    </div>
                  )}
                </article>
              );
            })}
            <div ref={end} />
          </div>

          <VoiceAssistantBar voice={voiceForUi} disabled={busy} />

          <DictationStatusStrip dictation={composerDictation} continuousVoiceActive={voice.sessionActive} />

          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void send(draft, { origin: "text" });
            }}
          >
            <label className="sr" htmlFor="chat-input">Message Genie</label>
            <textarea
              id="chat-input"
              ref={box}
              rows={1}
              maxLength={2000}
              placeholder="e.g. Spicy chicken biryani under ₹300, less masala, within 35 min…"
              value={draft}
              onChange={(e) => handleDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send(draft, { origin: "text" });
                }
              }}
            />
            <DictationMicButton
              dictation={composerDictation}
              disabled={busy}
              continuousVoiceActive={voice.sessionActive}
            />
            <button type="submit" className="primary send-btn" disabled={busy || !draft.trim()}>
              {busy ? "…" : "Send"}
            </button>
          </form>
        </main>
        )}

        <aside className={`sidebar${drawerOpen ? " open" : ""}`} aria-label="Cart and order tracking">
          <div className="sidebar-mobile-head">
            <strong>Cart &amp; Orders</strong>
            <button type="button" className="btn-ghost sm" onClick={() => setDrawerOpen(false)}>✕ Close</button>
          </div>
          {sideErr && <p className="error-banner" role="alert">{sideErr}</p>}
          <CartDrawer
            cart={cart}
            profile={profile}
            busy={busy}
            cartFeedback={cartFeedback}
            preferredCouponId={preferredCouponId}
            couponRefreshKey={couponRefreshKey}
            onSetQty={handleSetQty}
            onRemove={handleRemove}
            onClear={handleClear}
            onOrderPlaced={(o) => {
              updateOrder(o);
              setPreferredCouponId(null);
              setTurns((ts) => ts.map((t) => (t.preview ? { ...t, preview: undefined, order: o } : t)));
              flashCart(`Order placed with ${o.restaurant.name}`);
              void refreshRewards();
            }}
            onRefresh={() => refresh(false)}
          />
          {sidebarOrders(orders).map(order => (
            <OrderTracker
              key={order.order_id}
              order={order}
              onUpdated={(o) => {
                updateOrder(o);
                void refreshRewards();
              }}
            />
          ))}
        </aside>
      </div>

      <MenuDrawer
        restaurantId={menuRestId}
        profile={profile}
        dietContext={activeDietContext}
        requirements={menuReq}
        addingDishId={addingDishId}
        addedDishId={addedDishId}
        onAdd={(d, rName) => void handleAddDish(d, rName, menuReq ?? undefined)}
        onStartGroupOrder={async (rid) => {
          setSideErr("");
          try {
            const g = await createGroupOrder({ restaurant_id: rid });
            setActiveGroup(g);
            setMenuRestId(null);
            setMenuReq(null);
            setSection("groups");
          } catch (e) {
            setSideErr(errMsg(e));
          }
        }}
        onClose={() => setMenuRestId(null)}
      />

      {settingsOpen && (
        <ProfileModal
          profile={profile}
          close={() => setSettingsOpen(false)}
          saved={(p) => {
            setProfile(p);
            setSettingsOpen(false);
            void refresh();
          }}
        />
      )}
    </div>
  );
}

function SearchSection({
  search,
  req,
  dietContext,
  addingDishId,
  addedDishId,
  onViewMenu,
  onAddDish,
}: {
  search: SearchResult;
  req: ExtractedRequirements | null;
  dietContext?: ActiveDietContext | null;
  addingDishId: string | null;
  addedDishId: string | null;
  onViewMenu: (restaurantId: string) => void;
  onAddDish: (dish: Dish, restaurantName: string) => void;
}) {
  const isAlternative = search.restaurants.length === 0 && (search.verified_alternatives?.length ?? 0) > 0;
  const list: Restaurant[] = search.restaurants.length > 0 ? search.restaurants : (search.verified_alternatives ?? []);

  // Score and filter dishes deterministically (hard-constraint violations excluded cleanly)
  const scoredDishes = list
    .flatMap((r) =>
      r.dishes.slice(0, 3).map((d) => ({
        restaurant: r,
        dish: d,
        match: req ? scoreDish(d, r, req, { isAlternative, noMatchReason: search.no_match_reason, dietContext }) : undefined,
      })),
    )
    .filter((x) => !x.match || x.match.eligible)
    .sort((a, b) => (b.match?.score ?? -1) - (a.match?.score ?? -1))
    .slice(0, 8);

  const hasOpenList = (search.open_restaurants?.length ?? 0) > 0;

  return (
    <div className="rec-stack">
      {/* Unavailability / Alternative disclosure banner */}
      {search.restaurants.length === 0 && search.no_match_reason && (
        <div className="alt-banner" role="status">
          <div className="alt-banner-head">
            <span className="status-pill warn">
              {isAlternative ? "Requested item unavailable · Showing verified alternatives" : "No exact matches"}
            </span>
          </div>
          <p>{search.no_match_reason}</p>
        </div>
      )}

      {/* Similar restaurants when named restaurant not found */}
      {search.restaurant_name_not_found && (search.similar_restaurants?.length ?? 0) > 0 && (
        <div className="alt-banner">
          <span className="status-pill warn">Restaurant not found</span>
          <p>
            No restaurant is named <strong>{search.restaurant_name_not_found}</strong>. Possible matches:
          </p>
          <div className="similar-list">
            {search.similar_restaurants!.map((sr) => (
              <button key={sr.restaurant_id} type="button" className="btn-outline sm" onClick={() => onViewMenu(sr.restaurant_id)}>
                {sr.name} ({sr.cuisine}) — View Menu
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Open restaurants directory (e.g., "which restaurants are open?") */}
      {hasOpenList && (
        <section className="section-block">
          <div className="section-head">
            <h3>Open Restaurants in {search.city}</h3>
            <span className="muted-xs">{search.open_restaurants!.length} open now</span>
          </div>
          <div className="open-dir-grid">
            {search.open_restaurants!.map((r) => (
              <div key={r.restaurant_id} className="open-dir-card">
                <div>
                  <strong>{r.name}</strong>
                  <span className="muted-xs">{r.cuisine} · {r.open_hours} IST</span>
                </div>
                <div className="open-dir-right">
                  <span className="avail-pill open">Open</span>
                  <button type="button" className="btn-ghost sm" onClick={() => onViewMenu(r.restaurant_id)}>
                    Menu
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Restaurant cards */}
      {list.length > 0 && !hasOpenList && (
        <section className="section-block">
          <div className="section-head">
            <h3>{isAlternative ? "Verified Alternative Restaurants" : "Matching Restaurants"}</h3>
            <span className="muted-xs">
              {list.length} {list.length === 1 ? "restaurant" : "restaurants"} · Click View Menu for full catalogue
            </span>
          </div>
          <div className="rest-grid">
            {list.map((r) => (
              <RestaurantCard
                key={r.restaurant_id}
                restaurant={r}
                match={req ? scoreRestaurant(r, req, { isAlternative, dietContext }) : undefined}
                isAlternative={isAlternative}
                onViewMenu={onViewMenu}
              />
            ))}
          </div>
        </section>
      )}

      {/* Dish cards with Explainable Match Score */}
      {scoredDishes.length > 0 && !hasOpenList && (
        <section className="section-block">
          <div className="section-head">
            <h3>{isAlternative ? "Safe Alternative Dishes" : "Recommended Dishes"}</h3>
            <span className="muted-xs">
              Sorted by deterministic requirement match · Exact variants &amp; verified catalog prices
            </span>
          </div>
          <div className="dish-grid">
            {scoredDishes.map(({ restaurant, dish, match }) => (
              <DishCard
                key={dish.dish_id}
                dish={dish}
                restaurantName={restaurant.name}
                cuisine={restaurant.cuisine}
                match={match}
                showNutritionUnverified={Boolean(dietContext)}
                adding={addingDishId === dish.dish_id}
                addedRecently={addedDishId === dish.dish_id}
                onAdd={(d) => onAddDish(d, restaurant.name)}
                onViewMenu={() => onViewMenu(restaurant.restaurant_id)}
              />
            ))}
          </div>
        </section>
      )}

      {/* Empty state if search returned neither restaurants nor alternatives nor open list */}
      {list.length === 0 && !hasOpenList && !search.restaurant_name_not_found && !search.no_match_reason && (
        <div className="state-box compact">
          <p>No matching dishes or restaurants were found for these constraints.</p>
        </div>
      )}
    </div>
  );
}

function ChatPreviewCard({
  p,
  big,
  active,
  yes,
  change,
}: {
  p: Preview;
  big: boolean;
  active: boolean;
  yes: () => void;
  change: () => void;
}) {
  const left = () => Math.max(0, Math.ceil((new Date(p.expires_at).getTime() - Date.now()) / 1000));
  const [secs, setSecs] = useState(left);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setSecs(left()), 1000);
    return () => clearInterval(t);
  }, [active]);

  return (
    <section className={`chat-preview${big ? " big" : ""}`} aria-label={big ? "Acknowledge large order" : "Order summary"}>
      <div className="preview-badge-row">
        <span className={`status-pill ${big ? "warn" : "ok"}`}>
          {big ? "Large Order (> ₹2,000) · Second Acknowledgement" : "Order Preview · Awaiting Confirmation"}
        </span>
        {active && (
          <span className="muted-xs">
            {secs > 0 ? `Valid ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : "Expired"}
          </span>
        )}
      </div>

      <h3>{big ? `Confirm large total: ${rupees(p.total)}` : p.restaurant?.name}</h3>

      <table className="preview-table">
        <tbody>
          {p.items.map((i) => (
            <tr key={i.dish_id}>
              <td>{i.quantity} ×</td>
              <th scope="row">{i.name}</th>
              <td>{rupees(i.line_total)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td />
            <th scope="row">Total</th>
            <td>{rupees(p.total)}</td>
          </tr>
        </tfoot>
      </table>

      <p className="muted-xs">
        Deliver to: {p.delivery_to.label} · About {p.eta?.minutes} min
      </p>

      {[...new Set(p.warnings.map((w) => w.message))].map((w) => (
        <p key={w} className="warn-inline">{w}</p>
      ))}

      {active && (
        <div className="actions">
          <button type="button" className="primary" onClick={yes}>
            {big ? `Yes, I accept ${rupees(p.total)}` : "Yes, place order"}
          </button>
          <button type="button" className="btn-ghost" onClick={change}>
            Change something
          </button>
        </div>
      )}
    </section>
  );
}

function ChatOrderCard({ o, onCancel }: { o: Order; onCancel?: () => void }) {
  const pillCls = o.status === "cancelled" ? "bad" : o.status === "delivered" ? "ok" : "info";
  return (
    <section className="chat-order-card" aria-label="Order status summary">
      <div className="preview-badge-row">
        <span className={`status-pill ${pillCls}`}>{orderStageLabel(o)}</span>
        <span className="muted-xs">Order ID: {o.order_id}</span>
      </div>
      <h3>{o.restaurant.name} · {rupees(o.total)}</h3>
      <ul className="chat-order-items">
        {o.items.map((i) => (
          <li key={i.dish_id}>
            <span>{i.quantity} × {i.name}</span>
            {typeof i.unit_price === "number" && <span>{rupees(i.unit_price * i.quantity)}</span>}
          </li>
        ))}
      </ul>
      <p className="muted-xs">
        Deliver to: {o.delivery_to.label}
        {typeof o.minutes_remaining === "number" && o.status !== "delivered" && o.status !== "cancelled"
          ? ` · About ${o.minutes_remaining} min remaining (simulated tracking)`
          : ""}
      </p>
      {onCancel && (
        <button type="button" className="btn-danger sm" onClick={onCancel}
          aria-label={`Cancel order ${o.order_id.slice(0, 8)} from ${o.restaurant.name}`}>
          Cancel order
        </button>
      )}
      {o.history.length > 0 && (
        <ol className="chat-order-timeline" aria-label="Order status timeline">
          {o.history.map((h) => (
            <li key={`${h.status}-${h.at}`}>
              <strong>{orderStageLabel(h)}</strong>
              <span className="muted-xs">
                {new Date(h.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
