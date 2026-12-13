/**
 * Alerte « message non envoyé » — **pure** : à partir du plan d'un passage du cron et de ses
 * résultats, les constats qui méritent d'être signalés à l'hôte. Le site dédoublonne (une alerte
 * jamais répétée, clé par clé, jusqu'à la fin du séjour) et envoie ; le socle ne connaît ni ntfy ni
 * le stockage.
 *
 * Demandé par l'hôte le 2026-12-13 (« tous les messages en réel, avec une alerte si un message
 * n'est pas envoyé »), relu par Fable. Seuls les modèles en `live` comptent : en test ou en ombre,
 * rien ne doit partir au voyageur, donc rien ne manque.
 *
 * Garde-fous contre le bruit (règle des alertes de l'hôte : trop d'alertes = plus lues) :
 * - `missed` seulement si l'échéance est postérieure au passage du modèle en `live` (`liveSince`)
 *   et à la création de la réservation — ni la bascule, ni une réservation lointaine, ni une date
 *   inconnue ne déclenchent d'alerte ; `liveSince` absent ou illisible = pas d'alerte `missed` ;
 * - `undeliverable` (aucun canal, aucune adresse) pour les séjours à venir ou en cours seulement,
 *   une fois par réservation et par motif, tous modèles confondus — `no-transport`/`no-email`
 *   passent avant la butée `stay-over` dans `messageState`, d'où ce filtre ; même filtre pour
 *   `orphan`, qui passe avant toute éligibilité ;
 * - `code-day` : un code encore absent ou bloqué **le jour de l'arrivée** a sa propre clé, pour
 *   relancer ce jour-là même si un blocage a déjà été signalé à J-5 ;
 * - `failed` porte `retryable` : les échecs rejoués d'eux-mêmes (relecture, vérification du site,
 *   écriture du registre) restent soumis par le site à la règle des deux relevés.
 */
import type { DispatchItemResult } from "./dispatch";
import { addDays, parisAt } from "./schedule";
import type { MessageTemplate, MessagingBooking, PlannedMessage, TemplateMode } from "./types";

export type UndeliveredKind = "missed" | "undeliverable" | "blocked" | "code-day" | "failed" | "orphan";

export interface UndeliveredFinding {
  kind: UndeliveredKind;
  /** Clé de dédoublonnage, stable d'un passage à l'autre. */
  key: string;
  bookingId: number;
  templateId: string;
  /** Ligne lisible pour l'hôte : réservation, message, motif. Aucune donnée du voyageur. */
  line: string;
  /** Durée de mémoire conseillée pour la clé : jusqu'à la fin du séjour (départ + 2 j), 1 h au moins. */
  ttlSeconds: number;
  /** `failed` seulement : échec que le passage suivant rejouera de lui-même. */
  retryable?: boolean;
}

/** Motifs d'un blocage qui ne signalent rien d'anormal : un état d'attente prévu. */
const SILENT_BLOCKS = new Set(["awaiting-payment"]);
/** Échecs rejoués d'eux-mêmes au passage suivant. */
// Pas `recheck` : il survient après la pose de la trace `pending` (`dispatch.ts`), le message
// devient orphelin et n'est jamais rejoué — il doit alerter tout de suite (relevé par le-dahu).
const RETRYABLE_FAILURES = new Set(["reload", "ready", "reserve", "record"]);
/** Blocages qui veulent dire « le code n'est pas prêt ». */
const CODE_BLOCKS = new Set(["pin-not-on-lock", "no-access-code"]);

const REASON_LABEL: Record<string, string> = {
  "no-transport": "aucun canal d'envoi pour cette réservation",
  "no-email": "réservation sans adresse e-mail",
  "info-item": "code d'accès pas encore créé",
  "pin-not-on-lock": "code pas encore posé sur la serrure",
  "no-access-code": "code d'accès non configuré",
  "no-email-transport": "envoi d'e-mail non configuré",
  send: "la plateforme ou le serveur e-mail a refusé le message",
};
const reasonLabel = (r?: string) => (r ? REASON_LABEL[r] ?? (r.startsWith("missing:") ? `information manquante (${r.slice(8)})` : r) : "?");

export interface UndeliveredInput {
  bookings: readonly MessagingBooking[];
  templates: readonly MessageTemplate[];
  /** Plan du passage (`planByMode`). */
  plan: readonly PlannedMessage[];
  /** Résultats du passage (`sendPlanned`). */
  results: readonly DispatchItemResult[];
  modes: Readonly<Record<string, TemplateMode>>;
  /** Instant ISO du passage de chaque modèle en `live`, tenu par le site. */
  liveSince: Readonly<Record<string, string | undefined>>;
  now: Date;
}

export function undeliveredFindings(input: UndeliveredInput): UndeliveredFinding[] {
  const { now } = input;
  // Jour de Paris tiré de `now`, pas de l'horloge : la fonction reste pure et testable.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(now);
  const byId = new Map(input.bookings.map((b) => [b.id, b]));
  const label = new Map(input.templates.map((t) => [t.id, t.label]));
  const tpl = new Map(input.templates.map((t) => [t.id, t]));
  const live = (id: string) => input.modes[id] === "live";
  const out: UndeliveredFinding[] = [];
  const seen = new Set<string>();

  const push = (f: Omit<UndeliveredFinding, "ttlSeconds">, b: MessagingBooking | undefined) => {
    if (seen.has(f.key)) return;
    seen.add(f.key);
    const end = b ? parisAt(addDays(b.departure, 2), "00:00").getTime() : now.getTime();
    out.push({ ...f, ttlSeconds: Math.max(3600, Math.ceil((end - now.getTime()) / 1000)) });
  };
  const line = (bookingId: number, templateId: string, what: string) => `#${bookingId} ${label.get(templateId) ?? templateId} : ${what}`;
  const upcoming = (b: MessagingBooking) => b.departure >= today;
  const createdAt = (b: MessagingBooking) => (b.bookingTime && /(Z|[+-]\d{2}:?\d{2})$/.test(b.bookingTime) ? Date.parse(b.bookingTime) : NaN);

  for (const p of input.plan) {
    if (!live(p.templateId)) continue;
    const b = byId.get(p.bookingId);
    if (!b) continue;
    const s = p.state;
    if (s.kind === "missed") {
      const since = Date.parse(input.liveSince[p.templateId] ?? "");
      const due = Date.parse(s.dueAt);
      const created = createdAt(b);
      if (Number.isNaN(since) || Number.isNaN(due) || due < since) continue;
      if (!Number.isNaN(created) && created > due) continue;
      push({ kind: "missed", key: `missed:${p.bookingId}:${p.templateId}`, bookingId: p.bookingId, templateId: p.templateId, line: line(p.bookingId, p.templateId, "jamais envoyé, l'heure limite est passée") }, b);
    } else if (s.kind === "orphan") {
      // `orphan` précède l'éligibilité et la butée `stay-over` dans `messageState` : sans ce filtre,
      // un orphelin d'un séjour terminé (mémoire plancher 1 h) réalerterait à chaque heure.
      if (!upcoming(b)) continue;
      push({ kind: "orphan", key: `orphan:${p.bookingId}:${p.templateId}`, bookingId: p.bookingId, templateId: p.templateId, line: line(p.bookingId, p.templateId, "envoi commencé, jamais confirmé : à vérifier dans le fil") }, b);
    } else if (s.kind === "excluded") {
      if ((s.reason === "no-transport" || s.reason === "no-email") && upcoming(b)) {
        push({ kind: "undeliverable", key: `undeliverable:${p.bookingId}:${s.reason}`, bookingId: p.bookingId, templateId: p.templateId, line: `#${p.bookingId} : ${reasonLabel(s.reason)} — aucun message automatique ne lui parviendra` }, b);
      } else if (s.reason === "info-item" && tpl.get(p.templateId)?.conditions?.requiredInfoItem && b.arrival === today) {
        push({ kind: "code-day", key: `code-day:${p.bookingId}:${p.templateId}`, bookingId: p.bookingId, templateId: p.templateId, line: line(p.bookingId, p.templateId, `arrivée aujourd'hui et ${reasonLabel(s.reason)}`) }, b);
      }
    }
  }

  for (const r of input.results) {
    if (!live(r.templateId)) continue;
    const b = byId.get(r.bookingId);
    if (r.outcome === "blocked") {
      if (r.reason && SILENT_BLOCKS.has(r.reason)) continue;
      push({ kind: "blocked", key: `blocked:${r.bookingId}:${r.templateId}:${r.reason ?? "?"}`, bookingId: r.bookingId, templateId: r.templateId, line: line(r.bookingId, r.templateId, `bloqué (${reasonLabel(r.reason)})`) }, b);
      if (b && r.reason && CODE_BLOCKS.has(r.reason) && b.arrival === today) {
        push({ kind: "code-day", key: `code-day:${r.bookingId}:${r.templateId}`, bookingId: r.bookingId, templateId: r.templateId, line: line(r.bookingId, r.templateId, `arrivée aujourd'hui et ${reasonLabel(r.reason)}`) }, b);
      }
    } else if (r.outcome === "failed") {
      push({ kind: "failed", key: `failed:${r.bookingId}:${r.templateId}:${r.reason ?? "?"}`, bookingId: r.bookingId, templateId: r.templateId, line: line(r.bookingId, r.templateId, `échec (${reasonLabel(r.reason)})`), retryable: RETRYABLE_FAILURES.has(r.reason ?? "") }, b);
    }
  }
  return out;
}

/**
 * Tient `liveSince` d'un passage à l'autre : pose l'instant pour un modèle vu en `live` sans date,
 * **efface** celui d'un modèle qui n'est plus en `live` (une repasse en test puis en live ne doit pas
 * faire alerter sur toute la période de test). Rend la nouvelle table ; au site de la stocker.
 */
export function nextLiveSince(
  previous: Readonly<Record<string, string | undefined>>,
  modes: Readonly<Record<string, TemplateMode>>,
  now: Date,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [id, mode] of Object.entries(modes)) {
    if (mode !== "live") continue;
    const prev = previous[id];
    next[id] = prev && !Number.isNaN(Date.parse(prev)) ? prev : now.toISOString();
  }
  return next;
}

/** Récapitulatif de facture : total facturé, déjà payé, reste dû, au centime. */
export interface PaymentSummary {
  total: number;
  paid: number;
  due: number;
  hasPayment: boolean;
}

/**
 * Montants d'une facture Beds24 (`invoiceItems`) : les lignes `payment` sont des paiements, toutes
 * les autres des charges. Le total de ligne est `lineTotal` s'il est fourni, sinon `qty × amount`.
 */
export function paymentSummary(
  items: readonly { type?: string; qty?: number; amount?: number; lineTotal?: number }[] | undefined,
): PaymentSummary {
  const lineTotal = (it: { qty?: number; amount?: number; lineTotal?: number }) =>
    typeof it.lineTotal === "number" ? it.lineTotal : (it.qty ?? 1) * (it.amount ?? 0);
  let total = 0;
  let payments = 0;
  let hasPayment = false;
  for (const it of items ?? []) {
    if ((it.type ?? "").toLowerCase() === "payment") {
      // Somme signée : un remboursement (signe opposé) diminue le payé au lieu de l'augmenter
      // (relevé par chef-de-stand). Le signe des paiements varie selon la source : on prend la
      // valeur absolue du total, pas de chaque ligne.
      payments += lineTotal(it);
      hasPayment = true;
    } else {
      total += lineTotal(it);
    }
  }
  const paid = Math.abs(payments);
  const r = (n: number) => Math.round(n * 100) / 100;
  return { total: r(total), paid: r(paid), due: r(Math.max(0, total - paid)), hasPayment };
}
