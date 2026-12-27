// Group Ordering workspace: create/join via secure shareable invite link, per-participant
// menu contributions with individual restrictions, host lock -> authoritative preview -> explicit confirm -> tracking.
import { useCallback, useEffect, useState } from "react";
import { orderStageLabel } from "../lib/orderLifecycle.ts";
import {
  addGroupItem,
  cancelGroupOrder,
  confirmGroupOrder,
  getGroupOrder,
  getMenu,
  joinGroupByToken,
  leaveGroupOrder,
  listGroupOrders,
  lockGroupOrder,
  previewGroupOrder,
  removeGroupItem,
  removeGroupMember,
  rotateGroupInvite,
  rupees,
  unlockGroupOrder,
  updateGroupBudget,
  updateGroupItem,
  type GroupOrder,
  type GroupOrderListItem,
  type GroupPreview,
  type MenuResult,
} from "../api.ts";
import { VegMark } from "./DishCard.tsx";

export interface GroupOrderViewProps {
  initialGroup: GroupOrder | null;
  pendingInviteToken: string | null;
  onConsumePendingInvite: () => void;
  onOrderUpdated: () => void;
  onBrowseExplore: () => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  OPEN: { label: "Open for items", cls: "ok" },
  LOCKED: { label: "Locked by host", cls: "warn" },
  PREVIEWED: { label: "Preview ready", cls: "info" },
  PLACED: { label: "Order placed", cls: "ok" },
  CANCELLED: { label: "Cancelled", cls: "err" },
  EXPIRED: { label: "Expired", cls: "warn" },
};

export function GroupOrderView({
  initialGroup,
  pendingInviteToken,
  onConsumePendingInvite,
  onOrderUpdated,
  onBrowseExplore,
}: GroupOrderViewProps) {
  const [groups, setGroups] = useState<GroupOrderListItem[]>([]);
  const [active, setActive] = useState<GroupOrder | null>(initialGroup);
  const [shareLink, setShareLink] = useState<string>(initialGroup?.invite_url ?? "");
  const [copied, setCopied] = useState(false);
  const [inviteInput, setInviteInput] = useState("");
  const [budgetInput, setBudgetInput] = useState(initialGroup?.group_budget ? String(initialGroup.group_budget) : "");
  const [menu, setMenu] = useState<MenuResult | null>(null);
  const [menuQuery, setMenuQuery] = useState("");
  const [preview, setPreview] = useState<GroupPreview | null>(null);
  const [bigAck, setBigAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [info, setInfo] = useState("");

  useEffect(() => {
    if (initialGroup) {
      setActive(initialGroup);
      if (initialGroup.invite_url) setShareLink(initialGroup.invite_url);
      setBudgetInput(initialGroup.group_budget ? String(initialGroup.group_budget) : "");
      setPreview(null);
    }
  }, [initialGroup]);

  const refreshList = useCallback(async () => {
    try {
      const res = await listGroupOrders();
      setGroups(res.groups);
    } catch {
      // ignore background list error
    }
  }, []);

  const loadGroup = useCallback(async (groupId: string) => {
    try {
      const g = await getGroupOrder(groupId);
      setActive(g);
      setBudgetInput(g.group_budget ? String(g.group_budget) : "");
    } catch (e) {
      setErr(errText(e));
    }
  }, []);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  // Auto-join pending invite link restored after authentication
  useEffect(() => {
    if (!pendingInviteToken) return;
    let alive = true;
    setBusy(true);
    setErr("");
    joinGroupByToken(pendingInviteToken)
      .then((g) => {
        if (!alive) return;
        setActive(g);
        setInfo(`Joined group order at ${g.restaurant.name}.`);
        onConsumePendingInvite();
        void refreshList();
      })
      .catch((e) => {
        if (!alive) return;
        setErr(errText(e));
        onConsumePendingInvite();
      })
      .finally(() => {
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [pendingInviteToken, onConsumePendingInvite, refreshList]);

  // Load actual restaurant menu when viewing an OPEN group
  useEffect(() => {
    if (!active?.restaurant.restaurant_id) {
      setMenu(null);
      return;
    }
    let alive = true;
    getMenu(active.restaurant.restaurant_id)
      .then((m) => {
        if (alive) setMenu(m);
      })
      .catch(() => {
        if (alive) setMenu(null);
      });
    return () => {
      alive = false;
    };
  }, [active?.restaurant.restaurant_id]);

  // Authenticated live polling (every 4s) for active group orders; cleans up automatically on unmount
  useEffect(() => {
    if (!active || ["CANCELLED", "EXPIRED"].includes(active.status)) return;
    if (active.status === "PLACED" && active.order && ["delivered", "cancelled"].includes(active.order.status)) return;
    const t = setInterval(() => {
      void getGroupOrder(active.group_id)
        .then((fresh) => {
          setActive((prev) => {
            if (prev && fresh.revision !== prev.revision) setPreview(null);
            return fresh;
          });
        })
        .catch(() => {});
    }, 4000);
    return () => clearInterval(t);
  }, [active?.group_id, active?.status, active?.order?.status]);

  async function runAction(fn: () => Promise<void>) {
    setBusy(true);
    setErr("");
    setInfo("");
    try {
      await fn();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  }

  function extractToken(raw: string): string {
    const trimmed = raw.trim();
    const match = /\/group\/([A-Za-z0-9_-]+)/.exec(trimmed);
    return match ? match[1] : trimmed;
  }

  async function handleJoinSubmit(e: React.FormEvent) {
    e.preventDefault();
    const token = extractToken(inviteInput);
    if (!token) return;
    await runAction(async () => {
      const g = await joinGroupByToken(token);
      setActive(g);
      setInviteInput("");
      setShareLink("");
      setPreview(null);
      setInfo(`Joined group order at ${g.restaurant.name}.`);
      await refreshList();
    });
  }

  async function handleCopyLink() {
    if (!shareLink) return;
    try {
      await navigator.clipboard.writeText(shareLink);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setInfo(`Share link: ${shareLink}`);
    }
  }

  const filteredMenu = (menu?.dishes ?? []).filter((d) =>
    menuQuery.trim() ? d.name.toLowerCase().includes(menuQuery.trim().toLowerCase()) : true,
  );

  const badge = active ? (STATUS_BADGE[active.status] ?? { label: active.status, cls: "info" }) : null;

  return (
    <main className="group-pane" aria-label="Group ordering">
      <div className="group-inner">
        <header className="group-hero">
          <div className="group-hero-top">
            <div>
              <span className="section-eyebrow">Shared Cart · Per-Member Diet &amp; Budget Safety</span>
              <h1>Group Orders</h1>
              <p className="muted-xs">
                Start a group order from any open restaurant&apos;s menu or join a friend&apos;s invite link. Each person&apos;s own diet, allergens, and personal budget are enforced automatically.
              </p>
            </div>
            <button type="button" className="btn-outline sm" onClick={onBrowseExplore}>
              Browse Restaurants to Start
            </button>
          </div>

          <form className="group-join-form" onSubmit={(e) => void handleJoinSubmit(e)}>
            <label className="sr" htmlFor="group-invite-input">Paste group invite link or token</label>
            <input
              id="group-invite-input"
              type="text"
              placeholder="Paste invite link (e.g. http://localhost:3001/group/grp_…) or invite token"
              value={inviteInput}
              onChange={(e) => setInviteInput(e.target.value)}
            />
            <button type="submit" className="primary sm" disabled={busy || !inviteInput.trim()}>
              Join Group
            </button>
          </form>

          {groups.length > 0 && (
            <div className="group-pills" role="list" aria-label="Your group orders">
              {groups.map((g) => (
                <button
                  key={g.group_id}
                  type="button"
                  className={`pill${active?.group_id === g.group_id ? " active" : ""}`}
                  onClick={() => {
                    setShareLink("");
                    setPreview(null);
                    void loadGroup(g.group_id);
                  }}
                >
                  {g.restaurant.name} · {g.status} · {rupees(g.combined_total)}
                </button>
              ))}
            </div>
          )}
        </header>

        {err && <div className="error-banner" role="alert">{err}</div>}
        {info && <div className="voice-notice info" role="status">{info}</div>}

        {!active ? (
          <section className="state-box">
            <strong>No group order selected</strong>
            <p className="muted-xs">
              Open any restaurant on Explore and click <strong>Start Group Order</strong>, or paste an invite link above to join a friend&apos;s group.
            </p>
          </section>
        ) : (
          <div className="group-layout">
            <section className="group-card" aria-label="Active group details">
              <div className="group-card-head">
                <div>
                  <div className="group-title-row">
                    <h2>{active.restaurant.name}</h2>
                    {badge && <span className={`status-pill ${badge.cls}`}>{badge.label}</span>}
                    <span className="cap-tag">Rev {active.revision}</span>
                  </div>
                  <p className="muted-xs">
                    {active.restaurant.cuisine} · {active.restaurant.city} · Hours {active.restaurant.open_hours} IST · Deliver to {active.delivery_to.label}
                  </p>
                </div>
                <div className="group-total-box">
                  <span className="muted-xs">Combined total</span>
                  <strong>{rupees(active.combined_total)}</strong>
                  {active.group_budget !== null && (
                    <span className="muted-xs">Group budget: {rupees(active.group_budget)}</span>
                  )}
                </div>
              </div>

              {active.blocked_reasons.length > 0 && (
                <div className="warn-box" role="alert">
                  <strong>Action needed before checkout</strong>
                  <ul>
                    {active.blocked_reasons.map((b, i) => (
                      <li key={i}>{b.message}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Host invite link management */}
              {active.is_host && active.status === "OPEN" && (
                <div className="group-invite-box" role="region" aria-label="Shareable invite link">
                  <div className="group-invite-head">
                    <strong>Invite friends</strong>
                    <button
                      type="button"
                      className="btn-ghost sm"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          const r = await rotateGroupInvite(active.group_id);
                          setShareLink(r.invite_url);
                          setInfo("Generated a fresh invite link. Previous links are now revoked.");
                        })
                      }
                    >
                      {shareLink ? "Rotate Invite" : "Generate New Link"}
                    </button>
                  </div>
                  {shareLink ? (
                    <div className="group-invite-row">
                      <input type="text" readOnly value={shareLink} aria-label="Shareable group invite URL" />
                      <button type="button" className="primary sm" onClick={() => void handleCopyLink()}>
                        {copied ? "Copied" : "Copy Invite Link"}
                      </button>
                    </div>
                  ) : (
                    <p className="muted-xs">
                      For security, invite links are hashed and not re-displayed after leaving the page. Click <strong>Generate New Link</strong> to create a fresh link.
                    </p>
                  )}

                  <div className="group-budget-row">
                    <label htmlFor="group-budget-input" className="muted-xs">Optional group budget (₹):</label>
                    <input
                      id="group-budget-input"
                      type="number"
                      min={1}
                      placeholder="No group cap"
                      value={budgetInput}
                      onChange={(e) => setBudgetInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-outline sm"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          const val = budgetInput.trim() ? Number(budgetInput) : null;
                          const g = await updateGroupBudget(active.group_id, val);
                          setActive(g);
                          setInfo(val ? `Group budget set to ${rupees(val)}.` : "Group budget cleared.");
                        })
                      }
                    >
                      Save Budget
                    </button>
                  </div>
                </div>
              )}

              {/* Participants & contributions */}
              <div className="group-participants">
                <div className="group-subhead">
                  <h3>Participants ({active.participants.length})</h3>
                  {!active.is_host && active.status === "OPEN" && (
                    <button
                      type="button"
                      className="btn-ghost sm"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await leaveGroupOrder(active.group_id);
                          setActive(null);
                          setInfo("You left the group order.");
                          await refreshList();
                        })
                      }
                    >
                      Leave Group
                    </button>
                  )}
                </div>

                {active.participants.map((p) => (
                  <div key={p.user_id} className="group-member-card">
                    <div className="group-member-head">
                      <div>
                        <strong>{p.display_label}</strong>
                        {p.is_self && <span className="cap-tag">You</span>}
                        {p.role === "HOST" && <span className="cap-tag">Host</span>}
                      </div>
                      <div className="group-member-right">
                        <strong>{rupees(p.subtotal)}</strong>
                        {p.is_self && p.personal_budget != null && (
                          <span className="muted-xs">Your budget: {rupees(p.personal_budget)}</span>
                        )}
                        {active.is_host && p.role !== "HOST" && active.status === "OPEN" && (
                          <button
                            type="button"
                            className="btn-ghost sm"
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                const g = await removeGroupMember(active.group_id, p.user_id);
                                setActive(g);
                              })
                            }
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    </div>

                    {p.items.length === 0 ? (
                      <p className="muted-xs">No items added yet.</p>
                    ) : (
                      <ul className="group-item-list">
                        {p.items.map((item) => (
                          <li key={item.item_id} className="group-item-row">
                            <span className="group-item-name">
                              <VegMark type={item.veg_type} />
                              <span>{item.name}</span>
                              <span className="muted-xs">({rupees(item.unit_price)})</span>
                            </span>
                            <div className="group-item-controls">
                              {p.is_self && active.status === "OPEN" ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn-ghost sm"
                                    disabled={busy}
                                    aria-label={`Decrease quantity of ${item.name}`}
                                    onClick={() =>
                                      void runAction(async () => {
                                        const g =
                                          item.quantity <= 1
                                            ? await removeGroupItem(active.group_id, item.item_id)
                                            : await updateGroupItem(active.group_id, item.item_id, item.quantity - 1);
                                        setActive(g);
                                      })
                                    }
                                  >
                                    −
                                  </button>
                                  <span>{item.quantity}</span>
                                  <button
                                    type="button"
                                    className="btn-ghost sm"
                                    disabled={busy}
                                    aria-label={`Increase quantity of ${item.name}`}
                                    onClick={() =>
                                      void runAction(async () => {
                                        const g = await updateGroupItem(active.group_id, item.item_id, item.quantity + 1);
                                        setActive(g);
                                      })
                                    }
                                  >
                                    +
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-ghost sm"
                                    disabled={busy}
                                    aria-label={`Remove ${item.name}`}
                                    onClick={() =>
                                      void runAction(async () => {
                                        const g = await removeGroupItem(active.group_id, item.item_id);
                                        setActive(g);
                                      })
                                    }
                                  >
                                    ✕
                                  </button>
                                </>
                              ) : (
                                <span className="muted-xs">× {item.quantity}</span>
                              )}
                              <strong>{rupees(item.line_total)}</strong>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>

              {/* Host Checkout Actions */}
              {active.is_host && ["OPEN", "LOCKED", "PREVIEWED"].includes(active.status) && (
                <div className="group-host-bar" role="region" aria-label="Host checkout controls">
                  {active.status === "OPEN" && (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || active.total_item_count === 0}
                      onClick={() =>
                        void runAction(async () => {
                          const g = await lockGroupOrder(active.group_id);
                          setActive(g);
                          setInfo("Group locked. Review the combined preview to place the order.");
                        })
                      }
                    >
                      Lock Group
                    </button>
                  )}

                  {(active.status === "LOCKED" || active.status === "PREVIEWED") && (
                    <>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy || active.blocked_reasons.length > 0}
                        onClick={() =>
                          void runAction(async () => {
                            const p = await previewGroupOrder(active.group_id);
                            setPreview(p);
                            setActive(p);
                            setBigAck(false);
                          })
                        }
                      >
                        Review Group Order
                      </button>
                      <button
                        type="button"
                        className="btn-outline"
                        disabled={busy}
                        onClick={() =>
                          void runAction(async () => {
                            const g = await unlockGroupOrder(active.group_id);
                            setActive(g);
                            setPreview(null);
                          })
                        }
                      >
                        Reopen Group
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    className="btn-danger sm"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async () => {
                        const g = await cancelGroupOrder(active.group_id);
                        setActive(g);
                        setPreview(null);
                        await refreshList();
                      })
                    }
                  >
                    Cancel Group
                  </button>
                </div>
              )}

              {/* Authoritative Group Preview & Explicit Confirmation */}
              {active.is_host && preview && active.status === "PREVIEWED" && (
                <div className="group-preview-box" role="region" aria-label="Group order preview">
                  <h3>Confirm Combined Group Order</h3>
                  <p>{preview.summary}</p>
                  <p className="muted-xs">
                    Note: No payment gateway or bill splitting is processed in Twiggy Genie. The host is the canonical order owner; your personal cart will remain untouched.
                  </p>
                  {preview.requires_big_order_ack && (
                    <label className="group-big-ack">
                      <input type="checkbox" checked={bigAck} onChange={(e) => setBigAck(e.target.checked)} />
                      <span>I explicitly acknowledge this combined order exceeds ₹2,000 ({rupees(preview.combined_total)}).</span>
                    </label>
                  )}
                  <div className="actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || (preview.requires_big_order_ack && !bigAck)}
                      onClick={() =>
                        void runAction(async () => {
                          const placed = await confirmGroupOrder(
                            active.group_id,
                            preview.confirmation_id,
                            preview.requires_big_order_ack ? bigAck : undefined,
                          );
                          setActive(placed);
                          setPreview(null);
                          setInfo(`Group order placed! Order ID: ${placed.order_id}`);
                          onOrderUpdated();
                          await refreshList();
                        })
                      }
                    >
                      Confirm &amp; Place Group Order
                    </button>
                  </div>
                </div>
              )}

              {/* Placed Group Order Tracking */}
              {active.order && (
                <div className="group-order-tracker" role="region" aria-label="Group order tracking">
                  <div className="group-subhead">
                    <h3>Order Tracking · {orderStageLabel(active.order, true)}</h3>
                    <span className="cap-tag">ID: {active.order.order_id.slice(0, 8)}…</span>
                  </div>
                  <p className="muted-xs">
                    Total {rupees(active.order.total)} · Deliver to {active.order.delivery_to.label}
                    {active.order.minutes_remaining !== null ? ` · ~${active.order.minutes_remaining} min remaining` : ""}
                  </p>
                  <p className="muted-xs">Order status updates are simulated, not live courier GPS tracking.</p>
                  {active.is_host && active.order.can_cancel && active.status === "PLACED" && (
                    <button
                      type="button"
                      className="btn-danger sm"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          const g = await cancelGroupOrder(active.group_id);
                          setActive(g);
                          onOrderUpdated();
                          await refreshList();
                        })
                      }
                    >
                      Cancel Placed Order
                    </button>
                  )}
                </div>
              )}
            </section>

            {/* Menu Picker for OPEN groups */}
            {active.status === "OPEN" && (
              <section className="group-card" aria-label="Add dishes to group order">
                <div className="group-subhead">
                  <h3>Menu · {active.restaurant.name}</h3>
                  <span className="muted-xs">Filtered by your personal profile</span>
                </div>
                <input
                  type="search"
                  placeholder="Filter dishes in this restaurant…"
                  value={menuQuery}
                  onChange={(e) => setMenuQuery(e.target.value)}
                />
                <div className="group-menu-list">
                  {filteredMenu.map((d) => {
                    const blocked = d.orderable === false || (d.blocked_reasons?.length ?? 0) > 0;
                    return (
                      <div key={d.dish_id} className={`group-menu-row${blocked ? " blocked" : ""}`}>
                        <div className="group-menu-info">
                          <span className="group-item-name">
                            <VegMark type={d.veg_type} />
                            <strong>{d.name}</strong>
                          </span>
                          <span className="muted-xs">
                            {rupees(d.price)} · Spice {d.spice_level}/5 · ~{d.eta_minutes} min
                          </span>
                          {blocked && d.blocked_reasons?.[0] && (
                            <span className="warn-inline">{d.blocked_reasons[0].message}</span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="primary sm"
                          disabled={busy || blocked}
                          onClick={() =>
                            void runAction(async () => {
                              const g = await addGroupItem(active.group_id, { dish_id: d.dish_id, quantity: 1 });
                              setActive(g);
                            })
                          }
                        >
                          + Add
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
