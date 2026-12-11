import { NextResponse, type NextRequest } from "next/server";
import type { Auth } from "./auth";
import { COOKIE_NAME } from "./auth";

/**
 * Proxy de Next 16 : la première des trois portes du dashboard.
 *
 * Next n'accepte qu'un proxy par projet, si bien que ce fichier porte des responsabilités
 * sans rapport entre elles — négociation de langue, redirections d'anciennes URLs,
 * authentification. Elles sont ici des **données** de configuration, pas des branches
 * codées en dur : un site qui n'a pas de redirection d'URL n'en déclare pas.
 *
 * Le modèle vient d'Albiez. Le point important est le helper `refuser` unique : une route
 * d'API répond par un statut, une page par une redirection. Un client JSON qui reçoit un 307
 * vers du HTML tente de le parser et échoue de façon illisible ; une page qui reçoit un 401
 * nu laisse un écran blanc. Barbusse répétait le test six fois en ligne et perdait au passage
 * la destination demandée.
 *
 * ⚠️ Ce module tourne en **runtime edge** : il n'importe que `./auth` (vérification JWT
 * pure), jamais `./auth-cookie`, qui tire `next/headers`.
 *
 * **Chemins encodés (v4.2.0).** Les zones se comparent au chemin décodé et normalisé
 * (`classifyPath`), plus jamais au chemin brut. Mais le proxy ne voit que ce que le `matcher`
 * du site lui envoie, et Next compare le matcher au chemin **brut** : `/dashboard/:path*`
 * n'attrape ni `/dashboard%2Fstatistiques` ni `/%64ashboard/statistiques`. Chaque site ajoute
 * donc à son matcher, **littéralement** (Next exige une constante dans `proxy.ts`), les trois
 * motifs de `ENCODED_PATH_MATCHERS` ci-dessous : tout percent-encoding ou `\` hors chunks
 * `/_next/static/`, tout segment `.` ou `..`, tout segment vide.
 *
 * Ces motifs ne touchent aucune URL que le site émet lui-même (hors slugs accentués, qui
 * passent sans autre coût qu'un décodage) : le proxy ne tourne pas de plus sur le trafic
 * ordinaire.
 */

/**
 * Motifs de matcher à **recopier tels quels** dans le `config.matcher` de chaque site, en plus de
 * ses entrées existantes. Next n'accepte pas de valeur importée dans `config` : cette constante
 * est la référence et l'objet des tests, pas un import possible. Vérifiés avec le compilateur
 * de matcher de Next 16.4.5 (`getMiddlewareMatchers`).
 */
export const ENCODED_PATH_MATCHERS = [
  // Tout percent-encoding, tout `\` — sauf les chunks, dont le nom peut porter `%5Blocale%5D`.
  "/((?!_next/static/).*[%\\\\].*)",
  // Tout segment `.` ou `..`.
  "/((?:.*/)?\\.\\.?(?:/.*)?)",
  // Tout segment vide (`//`).
  "/((?:.*/)?/.*)",
] as const;

/** Négociation de langue sur un chemin exact — la racine du site, en pratique. */
export interface LocaleRedirect {
  /** Chemin exact déclenchant la négociation. */
  path: string;
  /** Locale à servir pour cet en-tête `Accept-Language`. */
  negotiate: (acceptLanguage: string | null) => string;
}

/** Ancienne URL à faire suivre vers sa remplaçante. */
export interface LegacyRedirect {
  /** Testée sur le `pathname` seul, sans la query. */
  from: RegExp;
  /** Destination ; `$1`…`$9` reprennent les groupes capturants de `from`. */
  to: string;
  /** 301 par défaut : ces URLs ont disparu pour de bon, et le référencement doit suivre. */
  status?: number;
}

export interface DashboardProxyConfig<Role extends string> {
  /** Instance d'authentification du site — c'est elle qui porte la liste des rôles. */
  auth: Auth<Role>;

  /** Rôle en lecture, celui dont on borne les chemins. */
  restrictedRole: Role;

  /**
   * Chemins ouverts au rôle restreint. Un chemin de la liste autorise lui-même et tout ce
   * qui le prolonge (`/api/dashboard/heating` couvre `/api/dashboard/heating/mode`).
   */
  allowedPaths: readonly string[];

  /** Préfixes exigeant un cookie valide. */
  protectedPaths: readonly string[];

  /** Laissés publics à l'intérieur des précédents — la page de connexion, sinon la redirection boucle. */
  publicPaths?: readonly string[];

  /** Page de connexion, destination d'un visiteur non authentifié. */
  loginPath: string;

  /** Où renvoyer un rôle restreint qui frappe une page qui ne lui est pas ouverte. */
  restrictedHome: string;

  localeRedirect?: LocaleRedirect;
  legacyRedirects?: readonly LegacyRedirect[];
}

/** `/x` couvre `/x` et `/x/quelque-chose`, mais pas `/xy`. */
function couvre(pathname: string, prefixe: string): boolean {
  return pathname === prefixe || pathname.startsWith(`${prefixe}/`);
}

// ---------------------------------------------------------------------------------------------
// Lecture du chemin (v4.2.0)
// ---------------------------------------------------------------------------------------------

/**
 * Nombre maximal de décodages successifs. Au-delà, un chemin encore décodable est refusé : un
 * quintuple encodage n'a aucune raison légitime d'exister.
 */
const MAX_DECODE_ROUNDS = 4;

/**
 * Caractères qu'aucun client légitime n'encode dans un chemin : lettres, chiffres, `-._~` (non
 * réservés, RFC 3986 §2.3), plus les séparateurs `/` et `\` et le `%` lui-même (double encodage).
 * Les trouver encodés dans une zone protégée, c'est un chemin fabriqué pour passer à côté d'une
 * comparaison de préfixe.
 */
const NEVER_ENCODED = /[A-Za-z0-9\-._~/\\%]/;

/**
 * Suffixes de transport de Next : ils rendent la même page que le chemin nu. Liste reprise du
 * matcher compilé par Next 16 (`.json` des données Pages Router, `.rsc` et `.segments/…` de
 * l'App Router), qui les accepte en option derrière chaque motif.
 */
const TRANSPORT_SUFFIX = /(?:\.segments\/.+\.segment\.rsc|\.prefetch\.rsc|\.rsc)$/;
const NEXT_DATA_PREFIX = /^\/_next\/data\/[^/]+(\/.*?)(?:\.json)?$/;

/** Classement d'un chemin brut par rapport aux zones du proxy. */
export type PathClass =
  /** Hors de toute zone protégée, sous toutes ses lectures : le proxy laisse passer. */
  | { zone: "open" }
  /** Percent-encoding illisible : on ne sait pas où il mène, donc refus. */
  | { zone: "invalid" }
  /** Une de ses lectures tombe en zone protégée et le chemin est fabriqué : refus. */
  | { zone: "ambiguous"; api: boolean }
  /** Zone protégée, mais dans un chemin public (connexion). */
  | { zone: "public" }
  /** Zone protégée : cookie requis. `path` est le chemin canonique, celui qu'on compare aux listes. */
  | { zone: "protected"; path: string; api: boolean };

/**
 * Segments d'un chemin décodé, avec `\` lu comme `/`. `resolved` applique `.` et `..` comme un
 * analyseur d'URL ; `kept` les retire sans remonter, comme un routeur qui ne les résoudrait pas.
 * Les deux lectures sont gardées : on ne sait pas laquelle appliquera la couche suivante.
 */
function segmentReadings(path: string): { resolved: string; kept: string; odd: boolean } {
  const parts = path.replace(/\\/g, "/").split("/");
  const resolved: string[] = [];
  const kept: string[] = [];
  let odd = false;
  parts.forEach((seg, i) => {
    if (seg === "") {
      // Le premier vide vient du `/` de tête, le dernier d'une barre finale : seuls ceux du milieu
      // (`//`) sont suspects.
      if (i !== 0 && i !== parts.length - 1) odd = true;
      return;
    }
    if (seg === "." || seg === "..") {
      odd = true;
      if (seg === "..") resolved.pop();
      return;
    }
    resolved.push(seg);
    kept.push(seg);
  });
  return { resolved: `/${resolved.join("/")}`, kept: `/${kept.join("/")}`, odd };
}

/** Le chemin sans préfixe `_next/data/<build>` ni suffixe de transport. */
function stripTransport(path: string): string {
  const data = path.match(NEXT_DATA_PREFIX);
  const base = data ? data[1] : path;
  return base.replace(TRANSPORT_SUFFIX, "") || "/";
}

/**
 * Classe un chemin brut (`request.nextUrl.pathname`, encodé) par rapport aux zones du proxy.
 *
 * **Pourquoi.** Le proxy comparait le chemin brut : `/dashboard%2Fstatistiques`,
 * `/dashboard%5Cstatistiques` ou `/%64ashboard/statistiques` ne commencent pas par `/dashboard/`,
 * alors que Next les décode et sert la page — constaté en production sur les deux sites le
 * 2026-12-11, sans cookie. La décision raisonne désormais sur **toutes les lectures plausibles**
 * du chemin : chaque niveau de décodage, `\` comme `/`, segments `.`/`..` résolus ou non, suffixes
 * de transport de Next retirés ou non, casse ignorée. Si **une seule** tombe en zone protégée, le
 * chemin est protégé.
 *
 * **Échec fermé.** Un encodage illisible est `invalid`. Un chemin protégé qui porte un caractère
 * qu'aucun client n'encode (`NEVER_ENCODED`), un `\` littéral, un segment `.`/`..` ou un `//` est
 * `ambiguous` : notre lecture canonique pourrait différer de celle du routeur, on ne parie pas.
 * Un chemin hors zone lisible n'est jamais touché, même étrange. Seule exception : un encodage
 * illisible (`invalid`) est refusé **partout**, page publique comprise, puisqu'on ne peut pas dire
 * où il mène — Next le refuse de toute façon en 400.
 *
 * Fonction pure, sans import : le proxy tourne en edge.
 */
export function classifyPath(
  raw: string,
  protectedPaths: readonly string[],
  publicPaths: readonly string[] = [],
): PathClass {
  // 1. Niveaux de décodage. Un échec au premier niveau rend le chemin illisible ; plus loin,
  //    c'est un `%` légitime décodé une fois (`100%25` → `100%`), et la lecture s'arrête là.
  const levels = [raw];
  let current = raw;
  for (let round = 0; current.includes("%"); round++) {
    if (round === MAX_DECODE_ROUNDS) return { zone: "invalid" };
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      if (round === 0) return { zone: "invalid" };
      break;
    }
    if (next === current) break;
    levels.push(next);
    current = next;
  }

  // 2. Lectures de chaque niveau.
  let odd = raw.includes("\\");
  const readings = new Set<string>();
  for (const level of levels) {
    const r = segmentReadings(level);
    if (r.odd) odd = true;
    for (const p of [r.resolved, r.kept]) {
      readings.add(p);
      readings.add(stripTransport(p));
      readings.add(p.replace(/\.json$/, ""));
    }
  }
  for (const m of raw.matchAll(/%([0-9A-Fa-f]{2})/g)) {
    const code = parseInt(m[1], 16);
    if (code < 0x80 && NEVER_ENCODED.test(String.fromCharCode(code))) odd = true;
  }

  // 3. Zone protégée sous l'une des lectures, casse ignorée (plus strict que le routeur).
  const zones = protectedPaths.map((p) => p.toLowerCase());
  const lower = [...readings].map((p) => p.toLowerCase());
  const touches = lower.some((p) => zones.some((z) => couvre(p, z)));
  if (!touches) return { zone: "open" };

  const canonical = stripTransport(segmentReadings(current).resolved);
  const api = lower.some((p) => p === "/api" || p.startsWith("/api/"));
  if (odd) return { zone: "ambiguous", api };

  // 4. Chemin propre : la lecture canonique décide, à la casse exacte (comme le routeur).
  if (publicPaths.some((p) => couvre(canonical, p))) return { zone: "public" };
  return { zone: "protected", path: canonical, api };
}

export function createDashboardProxy<Role extends string>(
  config: DashboardProxyConfig<Role>,
): (request: NextRequest) => Promise<NextResponse> {
  const {
    auth,
    restrictedRole,
    allowedPaths,
    protectedPaths,
    publicPaths = [],
    loginPath,
    restrictedHome,
    localeRedirect,
    legacyRedirects = [],
  } = config;

  return async function proxy(request: NextRequest): Promise<NextResponse> {
    const { pathname, search } = request.nextUrl;

    if (localeRedirect && pathname === localeRedirect.path) {
      const locale = localeRedirect.negotiate(request.headers.get("accept-language"));
      const url = request.nextUrl.clone();
      url.pathname = `/${locale}`;
      // 307 et non 308 : la destination dépend de l'en-tête du visiteur, la mettre en cache
      // côté navigateur figerait la langue du premier passage.
      return NextResponse.redirect(url, 307);
    }

    for (const legacy of legacyRedirects) {
      const m = pathname.match(legacy.from);
      if (!m) continue;
      const url = request.nextUrl.clone();
      url.pathname = pathname.replace(legacy.from, legacy.to);
      url.search = search;
      return NextResponse.redirect(url, legacy.status ?? 301);
    }

    /**
     * La décision raisonne sur le chemin **décodé et normalisé**, jamais sur le chemin brut :
     * voir `classifyPath`. Les deux branches précédentes (langue, anciennes URLs) gardent le
     * chemin brut — elles ne protègent rien, et un chemin encodé qui les manque tombe en 404.
     */
    const classe = classifyPath(pathname, protectedPaths, publicPaths);
    if (classe.zone === "open" || classe.zone === "public") return NextResponse.next();
    if (classe.zone === "invalid" || classe.zone === "ambiguous") {
      // 400 et non une redirection vers la connexion : le `?retour=` ramènerait au même chemin,
      // refusé de nouveau après la connexion. Aucun client légitime n'émet ces chemins.
      const api = classe.zone === "ambiguous" ? classe.api : /^\/api(?:\/|%2f|$)/i.test(pathname);
      if (api) return NextResponse.json({ erreur: "Chemin invalide", error: "BadRequest" }, { status: 400 });
      return new NextResponse("Chemin invalide", {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const chemin = classe.path;
    const estApi = classe.api;

    /**
     * Un seul point de refus, qui décide de la forme de la réponse d'après le chemin.
     * `?retour=` conserve la destination demandée : sans elle, la connexion ramène toujours
     * à la même page et le lien qu'on avait suivi est perdu.
     */
    const refuser = (statut: number, message: string, code: string): NextResponse => {
      // Les deux clés : `erreur` pour les clients d'Albiez, `error` pour ceux de Barbusse.
      // Les deux vocabulaires existent déjà côté application, aucun n'a de raison de gagner.
      if (estApi) return NextResponse.json({ erreur: message, error: code }, { status: statut });
      const url = request.nextUrl.clone();
      url.pathname = loginPath;
      url.search = "";
      url.searchParams.set("retour", chemin);
      return NextResponse.redirect(url);
    };

    const token = request.cookies.get(COOKIE_NAME)?.value;
    if (!(await auth.verifyToken(token))) return refuser(401, "Authentification requise", "Unauthorized");

    /**
     * Le contrôle de rôle vit ici **et** dans les routes qui portent une donnée sensible.
     * Le proxy est une commodité — il évite de répéter le test sur des dizaines de chemins —
     * mais il ne doit pas être le seul rempart : un matcher oublié rouvre tout d'un coup.
     */
    if ((await auth.roleFromToken(token)) === restrictedRole) {
      const autorise = allowedPaths.some((p) => couvre(chemin, p));
      if (!autorise) {
        if (estApi) {
          return NextResponse.json(
            { erreur: "Réservé à l'administrateur", error: "Forbidden" },
            { status: 403 },
          );
        }
        const url = request.nextUrl.clone();
        url.pathname = restrictedHome;
        url.search = "";
        return NextResponse.redirect(url);
      }
    }

    return NextResponse.next();
  };
}
