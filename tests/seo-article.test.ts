import { describe, expect, it } from "vitest";
import { createSeo, homePath } from "../lib/seo";

const { articleJsonLd } = createSeo({ siteUrl: "https://www.exemple.test", siteName: "Site témoin" });
const base = {
  locale: "fr" as const,
  pathFor: homePath,
  title: "Titre",
  description: "Description",
  imageUrl: "https://www.exemple.test/a.jpg",
  date: "2026-01-10",
};

describe("articleJsonLd — dateModified", () => {
  it("sans `updated`, reprend la date de publication (comportement d'avant)", () => {
    const j = articleJsonLd(base);
    expect(j.datePublished).toBe("2026-01-10");
    expect(j.dateModified).toBe("2026-01-10");
  });
  it("avec `updated`, dateModified le porte et datePublished reste inchangée", () => {
    const j = articleJsonLd({ ...base, updated: "2026-12-01" });
    expect(j.datePublished).toBe("2026-01-10");
    expect(j.dateModified).toBe("2026-12-01");
  });
  it("`updated` vide : repli sur la publication", () => {
    expect(articleJsonLd({ ...base, updated: "" }).dateModified).toBe("2026-01-10");
  });
});
