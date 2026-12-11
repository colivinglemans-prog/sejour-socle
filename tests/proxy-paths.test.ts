import { createRequire } from "node:module";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../lib/auth";
import { classifyPath, createDashboardProxy, ENCODED_PATH_MATCHERS } from "../lib/proxy";

/**
 * Chemins encodés vers le dashboard (v4.2.0). Constaté en production le 2026-12-11 sur les deux
 * sites : `/dashboard%2Fstatistiques` servait la page sans cookie, parce que le proxy comparait
 * le chemin brut. Les cas ci-dessous sont ceux qui ont répondu 200, plus leurs cousins.
 */

const PROTECTED = ["/dashboard", "/api/dashboard"];
const PUBLIC = ["/dashboard/login"];

const classe = (p: string) => classifyPath(p, PROTECTED, PUBLIC);

describe("classifyPath — chemins fabriqués vers une zone protégée", () => {
  it.each([
    "/dashboard%2Fstatistiques",
    "/dashboard%2fstatistiques",
    "/dashboard%5Cstatistiques",
    "/dashboard%5cstatistiques",
    "/%64ashboard/statistiques",
    "/%44ashboard/statistiques",
    "/dashboard%2Fstatistiques.rsc",
    "/dashboard%252Fstatistiques",
    "/dashboard%25252Fstatistiques",
    "/dashboard/%2E%2E/statistiques",
    "/dashboard/%2e/statistiques",
    "/fr/..%2Fdashboard/statistiques",
    "/fr%2F..%2Fdashboard%2Fstatistiques",
    "/dashboard\\statistiques",
    "/dashboard//statistiques",
    "/dashboard/./statistiques",
    "/dashboard/login/../statistiques",
    "/dashboard/login%2F..%2Fstatistiques",
    "/dashboard/../fr",
  ])("%s est refusé comme page", (p) => {
    expect(classe(p)).toEqual({ zone: "ambiguous", api: false });
  });

  it.each([
    "/api/dashboard%2Fstats",
    "/api/dashboard%2fbookings",
    "/api%2Fdashboard/stats",
    "/%61pi/dashboard/stats",
    "/api/dashboard%5Cstats",
    "/api/%64ashboard/stats",
    "/api/dashboard%252Fstats",
    "/api/dashboard/calendrier%2F..%2Fstats",
  ])("%s est refusé comme API", (p) => {
    expect(classe(p)).toEqual({ zone: "ambiguous", api: true });
  });

  it("un encodage illisible est refusé, une imbrication sans fin aussi", () => {
    expect(classe("/dashboard%2")).toEqual({ zone: "invalid" });
    expect(classe("/dashboard%ZZ")).toEqual({ zone: "invalid" });
    expect(classe("/%C3/x")).toEqual({ zone: "invalid" });
    expect(classe("/dashboard%2525252525252Fx")).toEqual({ zone: "invalid" });
  });
});

describe("classifyPath — chemins propres", () => {
  it.each([
    ["/dashboard", "/dashboard"],
    ["/dashboard/", "/dashboard"],
    ["/dashboard/statistiques", "/dashboard/statistiques"],
    ["/dashboard/statistiques.rsc", "/dashboard/statistiques"],
    ["/dashboard/statistiques.prefetch.rsc", "/dashboard/statistiques"],
    ["/dashboard/statistiques.segments/_tree.segment.rsc", "/dashboard/statistiques"],
    ["/dashboard.rsc", "/dashboard"],
    ["/_next/data/build-1/dashboard/statistiques.json", "/dashboard/statistiques"],
  ])("%s est protégé, lu %s", (p, canonical) => {
    expect(classe(p)).toEqual({ zone: "protected", path: canonical, api: false });
  });

  it("la casse ne fait pas sortir de la zone", () => {
    expect(classe("/Dashboard/statistiques")).toEqual({ zone: "protected", path: "/Dashboard/statistiques", api: false });
    expect(classe("/API/dashboard/stats")).toMatchObject({ zone: "protected", api: true });
  });

  it("un caractère réellement encodé (espace, accent) reste un chemin protégé ordinaire", () => {
    expect(classe("/api/dashboard/heating/salle%20de%20bain")).toEqual({
      zone: "protected",
      path: "/api/dashboard/heating/salle de bain",
      api: true,
    });
    expect(classe("/dashboard/r%C3%A9glages")).toEqual({ zone: "protected", path: "/dashboard/réglages", api: false });
  });

  it("la page de connexion reste publique, pas ce qui s'y greffe par un chemin fabriqué", () => {
    expect(classe("/dashboard/login")).toEqual({ zone: "public" });
    expect(classe("/dashboard/login.rsc")).toEqual({ zone: "public" });
    expect(classe("/dashboard/login%2F..%2Fstatistiques").zone).toBe("ambiguous");
  });

  it("un préfixe voisin n'est pas la zone", () => {
    expect(classe("/dashboards")).toEqual({ zone: "open" });
    expect(classe("/api/dashboardx")).toEqual({ zone: "open" });
  });

  it.each([
    "/",
    "/fr",
    "/fr/guide/ski-de-fond",
    "/fr/guide/r%C3%A9sidence",
    "/fr/blog/%C3%A9t%C3%A9-au-mans",
    "/de/gef%C3%BChrte-touren",
    "/fr/blog/100%25-direct",
    "/fr/blog/a%20b",
    "/fr/blog/x.rsc",
    "/fr/../fr/guide",
    "/fr//guide",
    "/fr%2Fguide",
    "/%66r/guide",
    "/images/photo.webp",
    "/robots.txt",
    "/sitemap.xml",
    "/_next/static/chunks/main.js",
    "/api/disponibilites",
    "/api/agent/quote",
  ])("%s n'est pas touché", (p) => {
    expect(classe(p)).toEqual({ zone: "open" });
  });

  it("une page publique mal encodée n'est pas devinée : refus", () => {
    // Décision assumée : on ne sait pas où mène un chemin qu'on ne sait pas lire.
    expect(classe("/fr/%E9t%E9")).toEqual({ zone: "invalid" });
  });
});

// ---------------------------------------------------------------------------------------------
// Le proxy de bout en bout
// ---------------------------------------------------------------------------------------------

const SECRET = "secret-de-test-assez-long-pour-hs256-0123456789";

const auth = createAuth<"admin" | "viewer">({
  adminRole: "admin",
  restrictedRole: "viewer",
  fallbackRole: "viewer",
  roles: ["admin", "viewer"],
  restrictedPasswordPrefixes: ["DASHBOARD_PASSWORD_VIEWER"],
});

const proxy = createDashboardProxy({
  auth,
  restrictedRole: "viewer",
  allowedPaths: ["/dashboard/calendrier", "/api/dashboard/calendrier"],
  protectedPaths: PROTECTED,
  publicPaths: PUBLIC,
  loginPath: "/dashboard/login",
  restrictedHome: "/dashboard/calendrier",
  localeRedirect: { path: "/", negotiate: () => "fr" },
});

beforeEach(() => {
  vi.stubEnv("DASHBOARD_SECRET", SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function token(role: string): Promise<string> {
  return new SignJWT({ role })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}

function req(path: string, cookie?: string): NextRequest {
  return new NextRequest(`https://site.example${path}`, {
    headers: cookie ? { cookie: `dashboard_token=${cookie}` } : {},
  });
}

/** `next()` de Next pose cet en-tête : c'est la seule réponse qui laisse passer. */
const passes = (res: Response) => res.headers.get("x-middleware-next") === "1";

describe("createDashboardProxy — anonyme", () => {
  it.each([
    "/dashboard%2Fstatistiques",
    "/dashboard%5Cstatistiques",
    "/%64ashboard/statistiques",
    "/dashboard%2Fstatistiques.rsc",
    "/dashboard%252Fstatistiques",
  ])("%s : 400 texte, jamais servi", async (p) => {
    const res = await proxy(req(p));
    expect(passes(res)).toBe(false);
    expect(res.status).toBe(400);
  });

  it.each(["/api/dashboard%2Fstats", "/api%2Fdashboard/stats", "/%61pi/dashboard/stats", "/api/dashboard%2"])(
    "%s : 400 JSON",
    async (p) => {
      const res = await proxy(req(p));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "BadRequest" });
    },
  );

  it("un chemin propre redirige vers la connexion avec le retour canonique", async () => {
    const res = await proxy(req("/dashboard/statistiques.rsc"));
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname).toBe("/dashboard/login");
    expect(loc.searchParams.get("retour")).toBe("/dashboard/statistiques");
  });

  it("l'API propre répond 401 JSON", async () => {
    const res = await proxy(req("/api/dashboard/stats"));
    expect(res.status).toBe(401);
  });

  it.each(["/fr/guide/r%C3%A9sidence", "/fr/blog/%C3%A9t%C3%A9", "/fr%2Fguide", "/dashboard/login"])(
    "%s passe",
    async (p) => {
      expect(passes(await proxy(req(p)))).toBe(true);
    },
  );
});

describe("createDashboardProxy — connecté", () => {
  it("même l'admin ne passe pas par un chemin fabriqué", async () => {
    const admin = await token("admin");
    expect((await proxy(req("/dashboard%2Fstatistiques", admin))).status).toBe(400);
    expect(passes(await proxy(req("/dashboard/statistiques", admin)))).toBe(true);
  });

  it("le viewer garde son calendrier, y compris en .rsc, et rien d'autre", async () => {
    const viewer = await token("viewer");
    expect(passes(await proxy(req("/dashboard/calendrier", viewer)))).toBe(true);
    expect(passes(await proxy(req("/dashboard/calendrier.rsc", viewer)))).toBe(true);
    expect(passes(await proxy(req("/api/dashboard/calendrier", viewer)))).toBe(true);
    expect((await proxy(req("/api/dashboard/stats", viewer))).status).toBe(403);
    expect((await proxy(req("/api/dashboard/calendrier%2F..%2Fstats", viewer))).status).toBe(400);
    const page = await proxy(req("/dashboard/statistiques.rsc", viewer));
    expect(new URL(page.headers.get("location")!).pathname).toBe("/dashboard/calendrier");
  });
});

// ---------------------------------------------------------------------------------------------
// Le matcher recommandé, compilé par Next lui-même
// ---------------------------------------------------------------------------------------------

describe("ENCODED_PATH_MATCHERS", () => {
  /**
   * Le compilateur interne de Next (celui du build) : c'est lui, et non une imitation, qui dit ce
   * que le proxy verra. Chemin interne, donc susceptible de bouger d'une version à l'autre.
   */
  const { getMiddlewareMatchers } = createRequire(import.meta.url)(
    "next/dist/build/analysis/get-page-static-info.js",
  ) as {
    getMiddlewareMatchers: (m: readonly string[], c: Record<string, unknown>) => { regexp: string }[];
  };
  const SITE = ["/", "/dashboard/:path*", "/api/dashboard/:path*", ...ENCODED_PATH_MATCHERS];
  const regexps = getMiddlewareMatchers(SITE, {}).map((m) => new RegExp(m.regexp));
  const runs = (p: string) => regexps.some((r) => r.test(p));

  it.each([
    "/dashboard%2Fstatistiques",
    "/dashboard%2fstatistiques",
    "/dashboard%5Cstatistiques",
    "/dashboard\\statistiques",
    "/%64ashboard/statistiques",
    "/dashboard%2Fstatistiques.rsc",
    "/dashboard%252Fstatistiques",
    "/dashboard%2F%2E%2Fstatistiques",
    "/api/dashboard%2Fstats",
    "/api%2Fdashboard/stats",
    "/%61pi/dashboard/stats",
    "/_next/image%2F..%2Fdashboard",
    "/fr/../dashboard/statistiques",
    "/./dashboard",
    "//dashboard/statistiques",
  ])("%s fait tourner le proxy", (p) => {
    expect(runs(p)).toBe(true);
  });

  it.each([
    "/fr",
    "/fr/guide/ski-de-fond",
    "/images/photo.webp",
    "/robots.txt",
    "/.well-known/security.txt",
    "/_next/static/chunks/main.js",
    "/_next/static/chunks/app/%5Blocale%5D/page.js",
    "/_next/image",
  ])("%s ne le fait pas tourner (trafic ordinaire)", (p) => {
    expect(runs(p)).toBe(false);
  });
});
