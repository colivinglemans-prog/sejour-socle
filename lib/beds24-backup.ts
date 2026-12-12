/**
 * Sauvegarde du compte Beds24 d'un site, vers un **stockage privé injecté** (Vercel Blob chez
 * les deux sites). Porté de la route `/api/cron/beds24-backup` de Barbusse (2026-11-07) pour
 * Albiez (audit du 09/12/2026, constat N1 : aucune sauvegarde côté Albiez). Le socle ne connaît ni
 * `@vercel/blob` ni Beds24 : le site fournit la lecture de toutes les réservations et le magasin.
 *
 * Ce sont des données personnelles (voyageurs, coordonnées, lignes de facture ; cf. la violation
 * RGPD de septembre 2026). D'où trois règles :
 * - le magasin doit être **privé** (le site le crée ainsi et vérifie qu'une lecture anonyme est
 *   refusée) ;
 * - rien du contenu ne sort du module : le résultat et les erreurs ne portent que des **comptes** ;
 * - rétention bornée à `keep` sauvegardes (minimisation) : les plus anciennes sont effacées.
 *
 * Garde-fou : une sauvegarde vide, ou tombée sous la moitié de la précédente (le nombre de
 * réservations est inscrit dans le nom du fichier), n'est pas écrite et n'efface rien — un
 * incident côté Beds24 ne doit pas, en plus, détruire les bonnes copies. Les comptes des deux
 * sites sont petits : un seuil absolu n'aurait pas de sens.
 *
 * `dry` lit Beds24 et le magasin et rend les comptes, sans rien écrire ni effacer.
 */
import { gzipSync } from "node:zlib";

/** `beds24-backup/2026-11-08_32.json.gz` → date et nombre de réservations. */
export const BACKUP_NAME = /(\d{4}-\d{2}-\d{2})_(\d+)\.json\.gz$/;

const DEFAULT_PREFIX = "beds24-backup/";
const EXACT_NAME = /^(\d{4}-\d{2}-\d{2})_(\d+)\.json\.gz$/;

/**
 * Date et nombre d'un fichier de sauvegarde **posé directement sous le préfixe**, `null` pour tout
 * autre fichier (sous-dossier, nom préfixé, autre extension) : la rétention n'efface que ceux-là.
 */
export function parseBackupName(pathname: string, prefix = DEFAULT_PREFIX): { date: string; count: number } | null {
  if (!pathname.startsWith(prefix)) return null;
  const m = pathname.slice(prefix.length).match(EXACT_NAME);
  return m ? { date: m[1], count: Number(m[2]) } : null;
}

/** Nombre de réservations de la sauvegarde la plus récente (par date ; à date égale, la plus grande). */
export function previousCount(pathnames: readonly string[], prefix = DEFAULT_PREFIX): number | null {
  const parsed = pathnames
    .map((p) => parseBackupName(p, prefix))
    .filter((x): x is { date: string; count: number } => x !== null)
    .sort((a, b) => (a.date === b.date ? a.count - b.count : a.date < b.date ? -1 : 1));
  return parsed.at(-1)?.count ?? null;
}

/** Nombre minimal de réservations pour écrire : 1 sans précédente, sinon la moitié (arrondie au-dessus). */
export function backupFloor(previous: number | null): number {
  return previous == null ? 1 : Math.ceil(previous / 2);
}

/** Ce que la sauvegarde demande au stockage. Les chemins sont complets (préfixe compris). */
export interface BackupStore {
  list(prefix: string): Promise<string[]>;
  /** Écrit (ou remplace) un fichier **privé**. */
  put(pathname: string, body: Buffer): Promise<void>;
  del(pathnames: string[]): Promise<void>;
}

/** Le minimum lu d'une réservation pour les comptes ; le reste est sauvegardé tel quel. */
export interface BackupBooking {
  propertyId?: number | string | null;
  arrival?: string | null;
}

export interface Beds24BackupOptions<B extends BackupBooking> {
  /** Toutes les réservations du compte, avec ce que le jeton du site laisse lire (lignes de facture, voyageurs…). */
  fetchAll: () => Promise<B[]>;
  store: BackupStore;
  /** Date du jour à Paris (`AAAA-MM-JJ`), qui nomme le fichier. */
  today: string;
  dry?: boolean;
  /** Défaut `beds24-backup/`. */
  prefix?: string;
  /** Sauvegardes conservées, défaut 8 (huit semaines à un passage hebdomadaire). */
  keep?: number;
  now?: () => Date;
}

export interface BackupCounts {
  count: number;
  byProperty: Record<string, number>;
  gzipBytes: number;
  previous: number | null;
}

export type Beds24BackupResult =
  | (BackupCounts & {
      dry: true;
      wouldWrite: boolean;
      backups: number;
      arrivals: { first: string | null; last: string | null };
    })
  | (BackupCounts & { dry: false; pathname: string; kept: number; deleted: number });

/**
 * Erreur de la sauvegarde. Les messages écrits ici ne portent que des comptes ; ceux de la lecture
 * Beds24 et du magasin sont repris derrière une étape (« lecture Beds24 », « écriture »…) : ils
 * viennent du site, à lui de ne pas y mettre de donnée.
 */
export class BackupError extends Error {
  constructor(
    message: string,
    readonly counts?: Pick<BackupCounts, "count" | "previous">,
  ) {
    super(message);
    this.name = "BackupError";
  }
}

const DEFAULT_KEEP = 8;

function why(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function runBeds24Backup<B extends BackupBooking>(
  options: Beds24BackupOptions<B>,
): Promise<Beds24BackupResult> {
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  const keep = options.keep ?? DEFAULT_KEEP;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.today)) {
    throw new BackupError(`date du jour invalide (${options.today})`);
  }
  if (!Number.isInteger(keep) || keep < 1) throw new BackupError(`rétention invalide (${keep})`);

  let bookings: B[];
  try {
    bookings = await options.fetchAll();
  } catch (e) {
    throw new BackupError(`lecture Beds24 en échec (${why(e)})`);
  }
  const byProperty: Record<string, number> = {};
  for (const b of bookings) {
    const key = String(b.propertyId ?? "?");
    byProperty[key] = (byProperty[key] ?? 0) + 1;
  }
  const now = (options.now ?? (() => new Date()))();
  const body = gzipSync(JSON.stringify({ takenAt: now.toISOString(), count: bookings.length, bookings }));

  let existing: string[];
  try {
    existing = (await options.store.list(prefix)).filter((p) => parseBackupName(p, prefix) !== null);
  } catch (e) {
    throw new BackupError(`stockage inaccessible (${why(e)})`, { count: bookings.length, previous: null });
  }
  const previous = previousCount(existing, prefix);
  const floor = backupFloor(previous);
  const counts: BackupCounts = { count: bookings.length, byProperty, gzipBytes: body.length, previous };

  if (options.dry) {
    const arrivals = bookings
      .map((b) => b.arrival)
      .filter((a): a is string => typeof a === "string" && a.length > 0)
      .sort();
    return {
      ...counts,
      dry: true,
      wouldWrite: bookings.length >= floor,
      backups: existing.length,
      arrivals: { first: arrivals[0] ?? null, last: arrivals.at(-1) ?? null },
    };
  }

  if (bookings.length < floor) {
    throw new BackupError(
      previous == null
        ? "aucune réservation lue et aucune sauvegarde précédente : rien d'écrit"
        : `${bookings.length} réservation(s) contre ${previous} à la sauvegarde précédente : ` +
            "non écrite, anciennes conservées",
      { count: bookings.length, previous },
    );
  }

  const pathname = `${prefix}${options.today}_${bookings.length}.json.gz`;
  try {
    await options.store.put(pathname, body);
  } catch (e) {
    throw new BackupError(`écriture en échec (${why(e)}), anciennes conservées`, { count: bookings.length, previous });
  }

  // Rétention, sur les seuls fichiers au format (déjà filtrés) : une sauvegarde par jour — un
  // second passage le même jour remplace celle du matin même si le nombre a changé (le nom le
  // porte) —, puis les `keep` dates les plus récentes. Les noms commencent par la date.
  const sameDay = existing.filter((p) => p !== pathname && parseBackupName(p, prefix)!.date === options.today);
  const others = existing.filter((p) => parseBackupName(p, prefix)!.date !== options.today).sort().reverse();
  const stale = [...sameDay, ...others.slice(keep - 1)];
  if (stale.length) {
    try {
      await options.store.del(stale);
    } catch (e) {
      throw new BackupError(`sauvegarde écrite, mais rétention en échec (${why(e)})`, { count: bookings.length, previous });
    }
  }
  const kept = 1 + Math.min(others.length, keep - 1);

  return { ...counts, dry: false, pathname, kept, deleted: stale.length };
}

/** Texte ntfy d'une sauvegarde réussie : des comptes, jamais une donnée. */
export function backupSummary(result: Extract<Beds24BackupResult, { dry: false }>): string {
  const props = Object.entries(result.byProperty)
    .map(([p, n]) => `${p} : ${n}`)
    .join(", ");
  return (
    `${result.count} réservations (${props || "aucune"}), ${Math.round(result.gzipBytes / 1024)} Ko. ` +
    `${result.kept} sauvegarde(s) conservée(s)` +
    (result.deleted ? `, ${result.deleted} effacée(s).` : ".")
  );
}
