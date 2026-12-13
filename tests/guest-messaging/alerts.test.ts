import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextLiveSince, paymentSummary, undeliveredFindings } from "../../lib/guest-messaging/alerts";
import type { MessageTemplate, MessagingBooking, PlannedMessage } from "../../lib/guest-messaging/types";
import { access, booking, departure } from "./fixtures";

/** Alerte « message non envoyé » (2026-12-13) et récapitulatif de facture. */

const NOW = new Date("2026-12-10T09:00:00Z"); // jour d'arrivée de la réservation fictive
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const LIVE = { arrivee: "live", depart: "live" } as const;
const SINCE = { arrivee: "2026-12-01T00:00:00Z", depart: "2026-12-01T00:00:00Z" };
const run = (over: { bookings?: MessagingBooking[]; plan?: PlannedMessage[]; results?: { bookingId: number; templateId: string; outcome: "sent" | "tested" | "skipped" | "blocked" | "failed"; reason?: string }[]; modes?: Record<string, "live" | "test" | "shadow" | "off">; liveSince?: Record<string, string | undefined>; templates?: MessageTemplate[] }) =>
  undeliveredFindings({
    bookings: over.bookings ?? [booking()],
    templates: over.templates ?? [access, departure],
    plan: over.plan ?? [],
    results: over.results ?? [],
    modes: over.modes ?? LIVE,
    liveSince: over.liveSince ?? SINCE,
    now: NOW,
  });

describe("missed", () => {
  const missed = (dueAt: string): PlannedMessage => ({ bookingId: 1001, templateId: "arrivee", state: { kind: "missed", dueAt } });
  it("échéance après le passage en live : alerte", () => {
    const f = run({ plan: [missed("2026-12-05T15:00:00Z")] });
    expect(f.map((x) => x.kind)).toEqual(["missed"]);
    expect(f[0]!.line).toContain("#1001");
  });
  it("échéance avant le passage en live (bascule) : rien", () => {
    expect(run({ plan: [missed("2026-11-20T15:00:00Z")] })).toEqual([]);
  });
  it("liveSince absent ou illisible : rien, jamais « depuis toujours »", () => {
    expect(run({ plan: [missed("2026-12-05T15:00:00Z")], liveSince: {} })).toEqual([]);
    expect(run({ plan: [missed("2026-12-05T15:00:00Z")], liveSince: { arrivee: "n'importe" } })).toEqual([]);
  });
  it("réservation créée après l'échéance : rien (inatteignable)", () => {
    expect(run({ bookings: [booking({ bookingTime: "2026-12-06T10:00:00Z" })], plan: [missed("2026-12-05T15:00:00Z")] })).toEqual([]);
  });
  it("modèle en test : rien", () => {
    expect(run({ plan: [missed("2026-12-05T15:00:00Z")], modes: { arrivee: "test" } })).toEqual([]);
  });
});

describe("undeliverable", () => {
  const ex = (templateId: string, reason: "no-transport" | "no-email"): PlannedMessage => ({ bookingId: 1001, templateId, state: { kind: "excluded", reason } });
  it("séjour à venir sans canal : une seule alerte pour tous les modèles", () => {
    const f = run({ plan: [ex("arrivee", "no-transport"), ex("depart", "no-transport")] });
    expect(f.map((x) => x.key)).toEqual(["undeliverable:1001:no-transport"]);
  });
  it("séjour terminé : rien", () => {
    expect(run({ bookings: [booking({ arrival: "2026-11-01", departure: "2026-11-03" })], plan: [ex("arrivee", "no-email")] })).toEqual([]);
  });
});

describe("blocages, échecs, orphelins, code du jour", () => {
  it("blocage : alerte ; attente du paiement : silence", () => {
    const f = run({ results: [{ bookingId: 1001, templateId: "depart", outcome: "blocked", reason: "missing:telephone" }, { bookingId: 1001, templateId: "arrivee", outcome: "blocked", reason: "awaiting-payment" }] });
    expect(f.map((x) => x.kind)).toEqual(["blocked"]);
    expect(f[0]!.line).toContain("information manquante");
  });
  it("code pas sur la serrure le jour de l'arrivée : blocage + clé du jour", () => {
    const f = run({ results: [{ bookingId: 1001, templateId: "arrivee", outcome: "blocked", reason: "pin-not-on-lock" }] });
    expect(f.map((x) => x.key)).toEqual(["blocked:1001:arrivee:pin-not-on-lock", "code-day:1001:arrivee"]);
  });
  it("code encore absent (info-item) le jour de l'arrivée : clé du jour ; à J-5 : rien", () => {
    const p: PlannedMessage = { bookingId: 1001, templateId: "arrivee", state: { kind: "excluded", reason: "info-item" } };
    expect(run({ plan: [p] }).map((x) => x.kind)).toEqual(["code-day"]);
    expect(run({ plan: [p], bookings: [booking({ arrival: "2026-12-15", departure: "2026-12-18" })] })).toEqual([]);
  });
  it("échec : retryable selon le motif", () => {
    const f = run({ results: [{ bookingId: 1001, templateId: "depart", outcome: "failed", reason: "reload" }, { bookingId: 1001, templateId: "arrivee", outcome: "failed", reason: "send" }] });
    expect(f.map((x) => [x.kind, x.retryable])).toEqual([["failed", true], ["failed", false]]);
    // recheck survient après la trace : jamais rejoué, donc pas retryable.
    expect(run({ results: [{ bookingId: 1001, templateId: "depart", outcome: "failed", reason: "recheck" }] })[0]!.retryable).toBe(false);
  });
  it("orphelin : alerte", () => {
    const f = run({ plan: [{ bookingId: 1001, templateId: "arrivee", state: { kind: "orphan", at: "2026-12-05T15:00:00Z" } }] });
    expect(f.map((x) => x.kind)).toEqual(["orphan"]);
  });
  it("orphelin d'un séjour terminé : rien (sinon réalerte à chaque heure)", () => {
    const f = run({ bookings: [booking({ arrival: "2026-11-01", departure: "2026-11-03" })], plan: [{ bookingId: 1001, templateId: "arrivee", state: { kind: "orphan", at: "2026-11-01T15:00:00Z" } }] });
    expect(f).toEqual([]);
  });
  it("le jour vient de `now`, pas de l'horloge", () => {
    vi.setSystemTime(new Date("2027-03-01T09:00:00Z"));
    const p: PlannedMessage = { bookingId: 1001, templateId: "arrivee", state: { kind: "excluded", reason: "info-item" } };
    expect(run({ plan: [p] }).map((x) => x.kind)).toEqual(["code-day"]);
  });
  it("mémoire conseillée : jusqu'à la fin du séjour", () => {
    const f = run({ plan: [{ bookingId: 1001, templateId: "arrivee", state: { kind: "orphan", at: "2026-12-05T15:00:00Z" } }] });
    // départ 13/12 + 2 j, minuit Paris = 14/12 23:00Z ; depuis le 10/12 09:00Z.
    expect(f[0]!.ttlSeconds).toBe((Date.parse("2026-12-14T23:00:00Z") - NOW.getTime()) / 1000);
  });
});

describe("liveSince", () => {
  it("posé à la première vue, gardé ensuite, effacé hors live", () => {
    const a = nextLiveSince({}, { arrivee: "live", depart: "test" }, NOW);
    expect(a).toEqual({ arrivee: NOW.toISOString() });
    const b = nextLiveSince(a, { arrivee: "live", depart: "live" }, new Date("2026-12-11T00:00:00Z"));
    expect(b.arrivee).toBe(NOW.toISOString());
    expect(b.depart).toBe("2026-12-11T00:00:00.000Z");
    expect(nextLiveSince(b, { arrivee: "test", depart: "live" }, NOW)).toEqual({ depart: "2026-12-11T00:00:00.000Z" });
  });
});

describe("paymentSummary", () => {
  it("charges moins paiements, au centime", () => {
    expect(paymentSummary([{ type: "charge", qty: 2, amount: 100.005 }, { type: "charge", lineTotal: 40 }, { type: "payment", amount: -72.3 }])).toEqual({ total: 240.01, paid: 72.3, due: 167.71, hasPayment: true });
  });
  it("un remboursement diminue le payé", () => {
    expect(paymentSummary([{ type: "charge", qty: 1, amount: 500 }, { type: "payment", amount: -500 }, { type: "payment", amount: 100 }])).toEqual({ total: 500, paid: 400, due: 100, hasPayment: true });
  });
  it("sans paiement, sans facture", () => {
    expect(paymentSummary([{ type: "charge", qty: 1, amount: 500 }])).toEqual({ total: 500, paid: 0, due: 500, hasPayment: false });
    expect(paymentSummary(undefined)).toEqual({ total: 0, paid: 0, due: 0, hasPayment: false });
  });
});
