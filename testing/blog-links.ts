/**
 * Contrôle des liens internes écrits dans le corps des articles de blog (v4.1.0).
 *
 * Les deux sites écrivent leurs articles en JSX presque nu, un fichier par article et par
 * langue (`lib/blog/content/{locale}/{slug}.tsx`), avec des `href` en dur préfixés par la langue
 * du fichier. Rien ne vérifiait ces liens : un slug renommé, un préfixe de langue oublié dans
 * une traduction ou un renvoi vers une archive passaient le build sans bruit (la page cible
 * répond 404, ou pire, existe dans la mauvaise langue).
 *
 * `auditBlogLinks` lit les fichiers, extrait chaque `href="/…"` littéral et rend la liste des
 * écarts — vide quand tout va bien. Un site l'appelle depuis un test vitest de quelques lignes :
 *
 * ```ts
 * import { auditBlogLinks, formatBlogLinkIssues } from "@sejour/socle/testing/blog-links";
 * const issues = auditBlogLinks({ ... });
 * expect(issues, formatBlogLinkIssues(issues)).toEqual([]);
 * ```
 *
 * Le module ne connaît ni les saisons d'Albiez ni les pages de Barbusse : chaque site fournit
 * ses chemins valides, ses ancres et ses **pages qui vendent** (accueil, saisons, calendrier,
 * séminaires…). La règle « au moins un lien par article vers une page qui vend » est la raison
 * d'être de la v4.1.0 : sans elle, un article remonte du trafic sans jamais le rendre à la page
 * qui réserve.
 *
 * Ce qui n'est pas lu : les `href={variable}` (liens partenaires de `PROPERTY.links`, etc.), les
 * gabarits (`` href={`/${l}/…`} ``), les chemins entre apostrophes et les liens externes — seuls les chemins internes littéraux commençant par `/` sont contrôlés.
 * Lecture du disque seulement, aucun réseau.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type BlogLinkIssueKind =
  /** Le chemin ne commence pas par la langue du fichier (`/en/…` dans un article allemand). */
  | "wrong-locale"
  /** Article inconnu : aucun slug publié ne correspond. */
  | "unknown-article"
  /** Article archivé (remplacé par une édition plus récente) : viser son successeur. */
  | "archived-article"
  /** Chemin de page inconnu du site. */
  | "unknown-page"
  /** Ancre absente de la liste fournie par le site. */
  | "unknown-anchor"
  /** Chemin interdit par le site (page cachée, page discrète…). */
  | "forbidden"
  /** L'article ne contient aucun lien vers une page qui vend. */
  | "no-selling-link";

export interface BlogLinkIssue {
  kind: BlogLinkIssueKind;
  locale: string;
  slug: string;
  /** Absent pour `no-selling-link`, qui porte sur l'article entier. */
  href?: string;
}

export interface BlogLinksOptions {
  /** Dossier qui contient un sous-dossier par langue, chemin absolu. */
  contentDir: string;
  locales: readonly string[];
  /** Segment des articles dans l'URL : `"guide"` (Albiez), `"blog"` (Barbusse). */
  articleSegment: string;
  /** Slugs des articles publiés, communs aux langues. */
  slugs: readonly string[];
  /** Slugs archivés : la page existe encore (noindex), mais un lien doit viser le successeur. */
  archivedSlugs?: readonly string[];
  /**
   * Chemins de page valides pour une langue, sans ancre ni paramètre : `"/fr"`, `"/fr/ski"`,
   * `"/fr/guide"`… Les chemins d'articles sont reconnus à part, inutile de les lister.
   */
  pages: (locale: string) => readonly string[];
  /** Ancres valides (sans `#`), toutes pages confondues : l'ancre n'est pas rattachée à sa page. */
  anchors: readonly string[];
  /**
   * Chemins qui vendent pour une langue, sans ancre : un lien vers l'un d'eux, avec ou sans
   * ancre ni paramètre, satisfait la règle `no-selling-link`. Elles comptent d'office parmi les
   * pages valides : inutile de les répéter dans `pages`.
   */
  sellingPages: (locale: string) => readonly string[];
  /** Chemins interdits pour une langue, sans ancre (ex. `"/fr/tarifs"`, `"/fr/guide-arrivee"`). */
  forbidden?: (locale: string) => readonly string[];
  /** Slugs dispensés de la règle `no-selling-link` (archives noindex, par exemple). */
  sellingExempt?: readonly string[];
}

/** `href="/…"` ou `href={"/…"}` : seuls les chemins internes littéraux. */
const HREF = /href=(?:"(\/[^"]*)"|\{"(\/[^"]*)"\})/g;

/** Retire le slash final, sauf pour la racine. */
function trimSlash(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/** Extrait les chemins internes littéraux d'un source d'article, dans l'ordre. */
export function extractInternalHrefs(source: string): string[] {
  const hrefs: string[] = [];
  for (const m of source.matchAll(HREF)) {
    hrefs.push(m[1] ?? m[2]);
  }
  return hrefs;
}

/** Contrôle les liens internes de tous les articles ; rend la liste des écarts. */
export function auditBlogLinks(options: BlogLinksOptions): BlogLinkIssue[] {
  const slugs = new Set(options.slugs);
  const archived = new Set(options.archivedSlugs ?? []);
  const anchors = new Set(options.anchors);
  const exempt = new Set(options.sellingExempt ?? []);
  const issues: BlogLinkIssue[] = [];

  for (const locale of options.locales) {
    const dir = join(options.contentDir, locale);
    const selling = new Set(options.sellingPages(locale).map(trimSlash));
    // Une page qui vend est forcément une page valide : inutile de la lister deux fois.
    const pages = new Set([...options.pages(locale).map(trimSlash), ...selling]);
    const forbidden = new Set((options.forbidden?.(locale) ?? []).map(trimSlash));
    if (!existsSync(dir)) {
      throw new Error(`blog-links : aucun dossier d'articles pour la langue « ${locale} » (${dir})`);
    }
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".tsx"))
      .sort();

    for (const file of files) {
      const slug = file.slice(0, -".tsx".length);
      const source = readFileSync(join(dir, file), "utf8");
      let sells = false;

      for (const href of extractInternalHrefs(source)) {
        const hashAt = href.indexOf("#");
        const anchor = hashAt >= 0 ? href.slice(hashAt + 1) : "";
        const beforeHash = hashAt >= 0 ? href.slice(0, hashAt) : href;
        const queryAt = beforeHash.indexOf("?");
        const path = trimSlash(queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash);
        const push = (kind: BlogLinkIssueKind) => issues.push({ kind, locale, slug, href });

        if (path !== `/${locale}` && !path.startsWith(`/${locale}/`)) {
          push("wrong-locale");
          continue;
        }
        if (forbidden.has(path)) {
          push("forbidden");
          continue;
        }
        const articlePrefix = `/${locale}/${options.articleSegment}/`;
        if (path.startsWith(articlePrefix)) {
          const target = path.slice(articlePrefix.length);
          if (archived.has(target)) {
            push("archived-article");
            continue;
          }
          if (!slugs.has(target)) {
            push("unknown-article");
            continue;
          }
        } else if (!pages.has(path)) {
          push("unknown-page");
          continue;
        }
        if (anchor && !anchors.has(anchor)) {
          push("unknown-anchor");
          continue;
        }
        if (selling.has(path)) {
          sells = true;
        }
      }

      if (!sells && !exempt.has(slug)) {
        issues.push({ kind: "no-selling-link", locale, slug });
      }
    }
  }
  return issues;
}

/** Une ligne par écart, pour le message d'échec d'un test. */
export function formatBlogLinkIssues(issues: readonly BlogLinkIssue[]): string {
  if (issues.length === 0) {
    return "aucun écart";
  }
  return [
    `${issues.length} écart(s) dans les liens des articles :`,
    ...issues.map((i) => `- ${i.kind} · ${i.locale}/${i.slug}${i.href ? ` · ${i.href}` : ""}`),
  ].join("\n");
}
