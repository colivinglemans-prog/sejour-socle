import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditBlogLinks,
  extractInternalHrefs,
  formatBlogLinkIssues,
  type BlogLinksOptions,
} from "../testing/blog-links";

let root = "";

/** Écrit des articles inventés : `{ fr: { slug: "<source>" } }`. */
function write(articles: Record<string, Record<string, string>>): string {
  root = mkdtempSync(join(tmpdir(), "blog-links-"));
  for (const [locale, files] of Object.entries(articles)) {
    mkdirSync(join(root, locale));
    for (const [slug, source] of Object.entries(files)) {
      writeFileSync(join(root, locale, `${slug}.tsx`), source);
    }
  }
  return root;
}

afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

function options(contentDir: string, extra: Partial<BlogLinksOptions> = {}): BlogLinksOptions {
  return {
    contentDir,
    locales: ["fr", "en"],
    articleSegment: "guide",
    slugs: ["lac", "ski"],
    archivedSlugs: ["ski-2025"],
    pages: (l) => [`/${l}`, `/${l}/hiver`, `/${l}/guide`, `/${l}/tarifs`],
    anchors: ["reserver", "avis"],
    sellingPages: (l) => [`/${l}`, `/${l}/hiver`],
    forbidden: (l) => [`/${l}/tarifs`],
    ...extra,
  };
}

const sells = (l: string) => `<Link href="/${l}">l'appartement</Link>`;

describe("extractInternalHrefs", () => {
  it("lit les chemins internes littéraux, ignore les externes et les variables", () => {
    const src = `
      <Link href="/fr/guide/lac">lac</Link>
      <Link href={"/fr#reserver"}>réserver</Link>
      <a href="https://exemple.fr">ext</a>
      <a href={PROPERTY.links.esf}>esf</a>`;
    expect(extractInternalHrefs(src)).toEqual(["/fr/guide/lac", "/fr#reserver"]);
  });
});

describe("auditBlogLinks", () => {
  it("ne signale rien quand chaque lien est valide et chaque article vend", () => {
    const dir = write({
      fr: {
        lac: `${sells("fr")} <Link href="/fr/guide/ski">ski</Link> <Link href="/fr/hiver#reserver">r</Link>`,
        ski: `<Link href="/fr/hiver?arrivee=2027-01-02#reserver">r</Link> <Link href="/fr/guide/">g</Link>`,
      },
      en: { lac: sells("en"), ski: sells("en") },
    });
    expect(auditBlogLinks(options(dir))).toEqual([]);
  });

  it("signale un préfixe de langue qui n'est pas celui du fichier", () => {
    const dir = write({ fr: { lac: sells("fr") }, en: { lac: `${sells("en")} <Link href="/fr/guide/ski">x</Link>` } });
    expect(auditBlogLinks(options(dir))).toEqual([
      { kind: "wrong-locale", locale: "en", slug: "lac", href: "/fr/guide/ski" },
    ]);
  });

  it("signale un article inconnu et un article archivé", () => {
    const dir = write({
      fr: { lac: `${sells("fr")} <Link href="/fr/guide/inconnu">a</Link> <Link href="/fr/guide/ski-2025">b</Link>` },
      en: {},
    });
    expect(auditBlogLinks(options(dir)).map((i) => [i.kind, i.href])).toEqual([
      ["unknown-article", "/fr/guide/inconnu"],
      ["archived-article", "/fr/guide/ski-2025"],
    ]);
  });

  it("signale une page inconnue, une ancre inconnue et une page interdite", () => {
    const dir = write({
      fr: {
        lac: `${sells("fr")} <Link href="/fr/ete">a</Link> <Link href="/fr#galerie">b</Link> <Link href="/fr/tarifs">c</Link>`,
      },
      en: {},
    });
    expect(auditBlogLinks(options(dir)).map((i) => [i.kind, i.href])).toEqual([
      ["unknown-page", "/fr/ete"],
      ["unknown-anchor", "/fr#galerie"],
      ["forbidden", "/fr/tarifs"],
    ]);
  });

  it("signale un article sans lien vers une page qui vend, sauf s'il est dispensé", () => {
    const dir = write({
      fr: { lac: `<Link href="/fr/guide/ski">ski</Link>`, ski: `<Link href="/fr/guide">g</Link>` },
      en: {},
    });
    expect(auditBlogLinks(options(dir))).toEqual([
      { kind: "no-selling-link", locale: "fr", slug: "lac" },
      { kind: "no-selling-link", locale: "fr", slug: "ski" },
    ]);
    expect(auditBlogLinks(options(dir, { sellingExempt: ["ski"] }))).toEqual([
      { kind: "no-selling-link", locale: "fr", slug: "lac" },
    ]);
  });

  it("ne compte pas un lien fautif comme lien qui vend", () => {
    const dir = write({ fr: { lac: `<Link href="/fr#galerie">x</Link>` }, en: {} });
    expect(auditBlogLinks(options(dir)).map((i) => i.kind)).toEqual(["unknown-anchor", "no-selling-link"]);
  });
});

describe("auditBlogLinks, cas limites", () => {
  it("ne rend qu'un écart par lien, même avec une ancre inconnue", () => {
    const dir = write({ fr: { lac: `${sells("fr")} <Link href="/fr/guide/inconnu#x">a</Link>` }, en: {} });
    expect(auditBlogLinks(options(dir)).map((i) => i.kind)).toEqual(["unknown-article"]);
  });

  it("accepte une page qui vend absente de pages", () => {
    const dir = write({ fr: { lac: `<Link href="/fr/promo">x</Link>` }, en: {} });
    const opts = options(dir, { sellingPages: (l) => [`/${l}/promo`] });
    expect(auditBlogLinks(opts)).toEqual([]);
  });

  it("nomme la langue dont le dossier manque", () => {
    const dir = write({ fr: { lac: sells("fr") } });
    expect(() => auditBlogLinks(options(dir))).toThrow(/« en »/);
  });
});

describe("formatBlogLinkIssues", () => {
  it("rend une ligne par écart", () => {
    expect(formatBlogLinkIssues([])).toBe("aucun écart");
    expect(
      formatBlogLinkIssues([
        { kind: "unknown-article", locale: "fr", slug: "lac", href: "/fr/guide/x" },
        { kind: "no-selling-link", locale: "en", slug: "ski" },
      ]),
    ).toBe(
      "2 écart(s) dans les liens des articles :\n- unknown-article · fr/lac · /fr/guide/x\n- no-selling-link · en/ski",
    );
  });
});
