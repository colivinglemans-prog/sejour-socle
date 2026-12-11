/**
 * Mémoire d'alertes d'un site : `nextAlertState` (machine pure) branchée sur un **magasin
 * injecté**, plus deux outils voisins — l'anti-doublon à durée (`firstTime`) et le verrou de
 * passage (`withPassLock`). Porté de `lib/alert-memory.ts` et du cron des messages voyageurs de
 * Barbusse, sous forme générique : le socle ne connaît ni Redis, ni Upstash, ni un préfixe de site.
 *
 * **Règle commune des alertes (hôte, 2026-11-10)**, parce que trop d'alertes ne sont plus lues :
 * - une alerte part quand le problème est vu **deux passages de suite** (`confirmAfter: 2`) ;
 * - elle n'est **jamais répétée** tant que l'état ne change pas (de nouveau si la gravité monte
 *   ou qu'un nouvel identifiant tombe) ;
 * - le **retour à la normale** est signalé une fois, en priorité 1 (sans son), et seulement si une
 *   alerte était partie.
 *
 * Le magasin est celui d'un site : `KvStore` d'Albiez (`lib/kv.ts`) convient tel quel, comme un
 * client Redis enveloppé. Aucun stockage n'est supposé ici.
 *
 * **Magasin illisible** : l'état précédent est lu comme absent et la confirmation est levée
 * (`confirmAfter: 1`), sans quoi le compteur ne survivrait jamais et l'alerte ne partirait plus.
 * Mieux vaut une alerte répétée qu'une panne tue. **Envoi raté** (ntfy en panne) : l'état est
 * remis tel qu'avant le passage, sinon l'alerte — désormais jamais répétée — serait perdue.
 *
 * Aucun message d'erreur ne cite une valeur du magasin : le nom de l'erreur seulement.
 */
import {
  nextAlertState,
  type AlertAction,
  type AlertInput,
  type AlertOptions,
  type AlertState,
  type AlertTransition,
} from "./alert-state";

/** Ce que la mémoire d'alertes demande à un magasin clé → chaîne. Tous les TTL sont en secondes. */
export interface AlertMemoryStore {
  get(key: string): Promise<string | null>;
  /** `SET key value EX ttlSeconds` : la clé disparaît seule. */
  setEx(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** `SET key value NX EX ttlSeconds` : `true` si la clé a été posée, `false` si elle existait. */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<void>;
}

/** Un constat d'un passage : identifiant **stable**, priorité ntfy (1 à 5), ligne lisible. */
export interface TrackedAlert {
  id: string;
  priority: number;
  line: string;
}

export type AlertSender = (subject: string, body: string, priority: number) => Promise<unknown>;

export interface ReportOptions {
  /** Titre de l'alerte (le préfixe `[Chauffage]`… est ajouté par l'expéditeur). */
  title: (confirmed: TrackedAlert[]) => string;
  /** Titre du rétablissement. */
  recoveredTitle: string;
  recoveredBody?: string;
  /** En-tête facultatif du corps, avant les lignes. */
  intro?: string;
  /**
   * Priorité de l'envoi, décidée sur les seuls constats **confirmés** (défaut : la plus haute de
   * leurs priorités). Pour une règle qui dépend de leur nombre : la mettre dans la gravité de
   * chaque constat ferait escalader une alerte ouverte dès qu'un autre constat apparaît, avant
   * même sa confirmation.
   */
  priority?: (confirmed: TrackedAlert[]) => number;
  /** Passages KO de suite avant d'alerter (2 par défaut). */
  confirmAfter?: number;
  now?: Date;
}

export interface AlertMemoryOptions {
  /** Préfixe des clés (`<prefix>:alert:<scope>`), fourni par le site. */
  prefix: string;
  /** Durée de vie de l'état (90 jours par défaut). */
  ttlSeconds?: number;
  /** Rapport d'une défaillance du magasin. Défaut : `console.error` (nom de l'erreur seul). */
  onError?: (where: string, error: unknown) => void;
}

const DEFAULT_TTL_SECONDS = 90 * 24 * 3600;
const DEFAULT_LOCK_SECONDS = 60;
const DEFAULT_FIRST_TIME_SECONDS = 6 * 3600;

/** Une liste d'identifiants KO, en entrées de `nextAlertState`. */
export function failingInputs(ids: readonly string[], gravity = 1): AlertInput[] {
  return ids.map((id) => ({ id, status: "fail", severity: "blocking", gravity }));
}

/** La part pure : quelle notification pour quelle transition (rien, alerte, ou rétablissement). */
export async function notifyTransition(
  transition: Pick<AlertTransition, "action" | "failingIds">,
  alerts: readonly TrackedAlert[],
  send: AlertSender,
  options: Pick<ReportOptions, "title" | "recoveredTitle" | "recoveredBody" | "intro" | "priority">,
): Promise<void> {
  if (transition.action === "recover") {
    await send(options.recoveredTitle, options.recoveredBody ?? "Plus aucune alerte en cours.", 1);
    return;
  }
  if (transition.action !== "open" && transition.action !== "escalate") return;
  const ids = new Set(transition.failingIds);
  const confirmed = alerts.filter((a) => ids.has(a.id));
  if (confirmed.length === 0) return;
  const priority = options.priority ? options.priority(confirmed) : Math.max(...confirmed.map((a) => a.priority));
  const body = [...(options.intro ? [options.intro, ""] : []), ...confirmed.map((a) => a.line)].join("\n");
  await send(options.title(confirmed), body, priority);
}

export type PassLockResult<T> = { locked: true } | { locked: false; value: T };

export interface AlertMemory {
  /** Calcule et enregistre la transition d'un scope. Ne lève jamais sur une panne du magasin. */
  transition(scope: string, inputs: readonly AlertInput[], now?: Date, options?: AlertOptions): Promise<AlertTransition>;
  /**
   * Évalue les constats d'un passage et envoie ce qu'il faut : rien, l'alerte, ou le
   * rétablissement en priorité 1. À appeler à **chaque** passage, avec une liste vide quand tout va
   * bien. La ligne d'un constat peut changer d'un passage à l'autre : seul l'identifiant compte.
   */
  report(scope: string, alerts: readonly TrackedAlert[], send: AlertSender, options: ReportOptions): Promise<AlertAction>;
  /** Constats déjà confirmés d'un scope (vide si fermé ou magasin illisible). Ne lève jamais. */
  confirmedIds(scope: string): Promise<Set<string>>;
  /**
   * Anti-doublon à durée : `true` la première fois qu'une clé est vue, puis `false` pendant
   * `ttlSeconds` (6 h par défaut) — `SET NX EX`. Magasin illisible : `true` (mieux vaut une alerte
   * de trop qu'une perdue).
   */
  firstTime(key: string, ttlSeconds?: number): Promise<boolean>;
  /**
   * Verrou de passage : exécute `fn` si personne d'autre ne tient le verrou `name`
   * (`SET NX EX 60`), sinon rend `{ locked: true }` sans l'exécuter. Le verrou est libéré à la fin
   * (même en cas d'exception) **seulement s'il est encore le nôtre** ; il expire seul au bout de
   * `ttlSeconds`. Pensé pour que le cron et le webhook ne se chevauchent pas. Magasin illisible :
   * `fn` s'exécute sans verrou.
   */
  withPassLock<T>(name: string, fn: () => Promise<T>, ttlSeconds?: number): Promise<PassLockResult<T>>;
}

export function createAlertMemory(store: AlertMemoryStore, options: AlertMemoryOptions): AlertMemory {
  const { prefix } = options;
  if (!prefix || prefix.trim() === "") throw new Error("createAlertMemory : `prefix` est requis.");
  const ttl = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const onError =
    options.onError ??
    ((where: string, e: unknown) => console.error(`[alert-memory] ${where} : ${e instanceof Error ? e.name : "erreur"}`));
  const stateKey = (scope: string) => `${prefix}:alert:${scope}`;

  async function advance(scope: string, inputs: readonly AlertInput[], now: Date, opts: AlertOptions) {
    const key = stateKey(scope);
    let prev: AlertState | null = null;
    let readable = true;
    try {
      const raw = await store.get(key);
      prev = raw === null ? null : (JSON.parse(raw) as AlertState);
    } catch (e) {
      readable = false;
      prev = null;
      onError(`lecture ${scope}`, e);
    }
    const transition = nextAlertState(prev, inputs, now, readable ? opts : { ...opts, confirmAfter: 1 });
    try {
      await store.setEx(key, JSON.stringify(transition.state), ttl);
    } catch (e) {
      onError(`écriture ${scope}`, e);
    }
    return { transition, prev, key };
  }

  return {
    async transition(scope, inputs, now = new Date(), opts = {}) {
      return (await advance(scope, inputs, now, opts)).transition;
    },

    async report(scope, alerts, send, opts) {
      const inputs = alerts.map((a) => ({ id: a.id, status: "fail", severity: "blocking", gravity: a.priority }));
      const now = opts.now ?? new Date();
      const { transition, prev, key } = await advance(scope, inputs, now, { confirmAfter: opts.confirmAfter ?? 2 });
      try {
        await notifyTransition(transition, alerts, send, opts);
      } catch (e) {
        const restore: AlertState = prev ?? { open: false, since: null, updatedAt: now.toISOString(), failing: {} };
        await store.setEx(key, JSON.stringify(restore), ttl).catch((err) => onError(`remise de ${scope}`, err));
        throw e;
      }
      return transition.action;
    },

    async confirmedIds(scope) {
      try {
        const raw = await store.get(stateKey(scope));
        const state = raw === null ? null : (JSON.parse(raw) as AlertState);
        return new Set(state && state.open ? Object.keys(state.failing) : []);
      } catch {
        return new Set();
      }
    },

    async firstTime(key, ttlSeconds = DEFAULT_FIRST_TIME_SECONDS) {
      try {
        return await store.setIfAbsent(`${prefix}:once:${key}`, "1", ttlSeconds);
      } catch (e) {
        onError("anti-doublon", e);
        return true;
      }
    },

    async withPassLock(name, fn, ttlSeconds = DEFAULT_LOCK_SECONDS) {
      const key = `${prefix}:lock:${name}`;
      const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let held = false;
      try {
        if (!(await store.setIfAbsent(key, owner, ttlSeconds))) return { locked: true };
        held = true;
      } catch (e) {
        onError(`verrou ${name}`, e);
      }
      try {
        return { locked: false, value: await fn() };
      } finally {
        if (held) {
          try {
            if ((await store.get(key)) === owner) await store.del(key);
          } catch (e) {
            onError(`libération ${name}`, e);
          }
        }
      }
    },
  };
}
