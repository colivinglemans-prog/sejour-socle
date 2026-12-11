/**
 * v4.2.0 : les contrôles qui interrogent Beds24 sont sautés quand l'environnement du
 * déploiement est fourni et n'est pas la production (quota de 5 min partagé).
 */
import { describe, expect, it, vi } from "vitest";
import { runChecks } from "../../testing/deploy/run";
import { BASE, site } from "./fake-web";

const only = ["calendar.matchesBeds24"];
const secrets = { beds24MonitorToken: "refresh-invente" };

describe("DEPLOY_ENVIRONMENT / RunOptions.environment", () => {
  it("Preview : contrôle Beds24 sauté, aucune requête", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const [r] = await runChecks(site(), { level: "full", baseUrl: BASE, only, secrets, fetchImpl, environment: "Preview" });
    expect(r.status).toBe("skip");
    expect(r.detail).toContain("Beds24");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("Production (casse indifférente) : le contrôle tourne", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const [r] = await runChecks(site(), {
      level: "full", baseUrl: BASE, only, secrets, fetchImpl, environment: "production", sleep: async () => {},
    });
    expect(r.detail ?? "").not.toContain("sauté hors production");
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("environnement non fourni : comportement d'avant", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const [r] = await runChecks(site(), { level: "full", baseUrl: BASE, only, secrets, fetchImpl, sleep: async () => {} });
    expect(r.detail ?? "").not.toContain("sauté hors production");
  });
});
