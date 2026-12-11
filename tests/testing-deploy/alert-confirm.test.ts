/**
 * Règle des alertes (hôte) pour les contrôles post-déploiement : deux passages KO de suite, y
 * compris quand des passages `vital` s'intercalent entre deux `full`.
 */
import { describe, expect, it } from "vitest";
import { nextAlertState } from "../../lib/alert-state";
import { alertInputs } from "../../testing/deploy/run";
import { confirmAfterFromEnv } from "../../testing/deploy/vitest-suite";

const t = (h: number) => new Date(Date.UTC(2026, 11, 11, h));
const fail = (id: string) => ({ id, status: "fail" as const, severity: "blocking" as const });
const pass = (id: string) => ({ id, status: "pass" as const, severity: "blocking" as const });
const step = (prev: ReturnType<typeof nextAlertState>["state"] | null, results: Parameters<typeof alertInputs>[1], h: number) =>
  nextAlertState(prev, alertInputs(prev, results), t(h), { confirmAfter: 2 });

describe("confirmAfter des contrôles de déploiement", () => {
  it("DEPLOY_CONFIRM_AFTER absente = 1 (v4.1.0), présente = sa valeur", () => {
    expect(confirmAfterFromEnv(undefined)).toBe(1);
    expect(confirmAfterFromEnv("")).toBe(1);
    expect(confirmAfterFromEnv("2")).toBe(2);
    expect(confirmAfterFromEnv(" 3 ")).toBe(3);
  });
  it("valeur invalide : repli sur 1", () => {
    for (const bad of ["0", "-2", "abc", "1.5", "2x", "NaN"]) expect(confirmAfterFromEnv(bad)).toBe(1);
  });
  it("sans la variable, le premier échec alerte aussitôt ; avec 2, il attend", () => {
    const input = [fail("x")];
    expect(nextAlertState(null, input, t(1), { confirmAfter: confirmAfterFromEnv(undefined) }).action).toBe("open");
    expect(nextAlertState(null, input, t(1), { confirmAfter: confirmAfterFromEnv("2") }).action).toBe("none");
  });

  it("un premier échec n'alerte pas ; le second ouvre ; le suivant se tait ; le retour est signalé", () => {
    const a = step(null, [fail("calendar.complete")], 8);
    expect(a.action).toBe("none");
    expect(a.state.pending).toEqual({ "calendar.complete": 1 });
    const b = step(a.state, [fail("calendar.complete")], 9);
    expect(b.action).toBe("open");
    const c = step(b.state, [fail("calendar.complete")], 10);
    expect(c.action).toBe("persist");
    const d = step(c.state, [pass("calendar.complete")], 11);
    expect(d.action).toBe("recover");
  });

  it("un échec isolé suivi d'un vert ne produit rien", () => {
    const a = step(null, [fail("calendar.complete")], 8);
    const b = step(a.state, [pass("calendar.complete")], 9);
    expect(b.action).toBe("none");
    expect(b.state.pending).toBeUndefined();
  });

  it("un passage vital intercalé conserve l'attente d'un contrôle full", () => {
    const full1 = step(null, [fail("llms.forbidden"), pass("calendar.complete")], 6);
    const vital = step(full1.state, [pass("calendar.complete")], 7);
    expect(vital.action).toBe("none");
    expect(vital.state.pending).toEqual({ "llms.forbidden": 1 });
    const full2 = step(vital.state, [fail("llms.forbidden"), pass("calendar.complete")], 8);
    expect(full2.action).toBe("open");
  });

  it("un `unchecked` ne fait pas avancer l'attente et un `pass` l'efface", () => {
    const prev = { open: false, since: null, updatedAt: "", failing: {}, pending: { x: 1 } };
    const kept = nextAlertState(prev, [{ id: "x", status: "unchecked", severity: "blocking" }], t(1), { confirmAfter: 2 });
    expect(kept.state.pending).toEqual({ x: 1 });
    const cleared = nextAlertState(prev, [pass("x")], t(1), { confirmAfter: 2 });
    expect(cleared.state.pending).toBeUndefined();
  });
});
