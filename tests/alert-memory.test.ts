import { describe, expect, it } from "vitest";
import { createAlertMemory, notifyTransition, type AlertMemoryStore, type TrackedAlert } from "../lib/alert-memory";

/** Magasin en mémoire avec expiration simulée. */
function memory(clock: { now: number } = { now: 0 }) {
  const data = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => {
    const e = data.get(k);
    if (!e) return undefined;
    if (e.exp <= clock.now) {
      data.delete(k);
      return undefined;
    }
    return e;
  };
  const store: AlertMemoryStore & { broken: boolean; ttls: Map<string, number> } = {
    broken: false,
    ttls: new Map(),
    async get(k) {
      if (store.broken) throw new Error("hors ligne");
      return live(k)?.v ?? null;
    },
    async setEx(k, v, ttl) {
      if (store.broken) throw new Error("hors ligne");
      store.ttls.set(k, ttl);
      data.set(k, { v, exp: clock.now + ttl * 1000 });
    },
    async setIfAbsent(k, v, ttl) {
      if (store.broken) throw new Error("hors ligne");
      if (live(k)) return false;
      store.ttls.set(k, ttl);
      data.set(k, { v, exp: clock.now + ttl * 1000 });
      return true;
    },
    async del(k) {
      data.delete(k);
    },
  };
  return store;
}

const A: TrackedAlert = { id: "a", priority: 4, line: "ligne a" };
const opts = { title: () => "Alerte", recoveredTitle: "Rétabli" };

function sink() {
  const sent: { subject: string; body: string; priority: number }[] = [];
  return { sent, send: async (subject: string, body: string, priority: number) => void sent.push({ subject, body, priority }) };
}

describe("createAlertMemory — report", () => {
  it("2 passages KO de suite avant d'alerter, jamais répétée, retour une fois en priorité 1", async () => {
    const m = createAlertMemory(memory(), { prefix: "site" });
    const { sent, send } = sink();
    expect(await m.report("s", [A], send, opts)).toBe("none");
    expect(sent).toHaveLength(0);
    expect(await m.report("s", [A], send, opts)).toBe("open");
    expect(sent).toEqual([{ subject: "Alerte", body: "ligne a", priority: 4 }]);
    for (let i = 0; i < 5; i++) expect(await m.report("s", [{ ...A, line: `autre ${i}` }], send, opts)).toBe("persist");
    expect(sent).toHaveLength(1);
    expect(await m.report("s", [], send, opts)).toBe("recover");
    expect(sent[1]).toMatchObject({ subject: "Rétabli", priority: 1 });
    expect(await m.report("s", [], send, opts)).toBe("none");
    expect(sent).toHaveLength(2);
  });

  it("un échec isolé puis un vert : rien, ni alerte ni rétablissement", async () => {
    const m = createAlertMemory(memory(), { prefix: "site" });
    const { sent, send } = sink();
    await m.report("s", [A], send, opts);
    await m.report("s", [], send, opts);
    await m.report("s", [A], send, opts);
    expect(sent).toHaveLength(0);
  });

  it("une aggravation (nouvel identifiant) alerte de nouveau", async () => {
    const m = createAlertMemory(memory(), { prefix: "site" });
    const { sent, send } = sink();
    await m.report("s", [A], send, opts);
    await m.report("s", [A], send, opts);
    const B = { id: "b", priority: 5, line: "ligne b" };
    await m.report("s", [A, B], send, opts);
    expect(await m.report("s", [A, B], send, opts)).toBe("escalate");
    expect(sent).toHaveLength(2);
    expect(sent[1].priority).toBe(5);
  });

  it("confirmAfter: 1 alerte au premier passage", async () => {
    const m = createAlertMemory(memory(), { prefix: "site" });
    const { sent, send } = sink();
    expect(await m.report("s", [A], send, { ...opts, confirmAfter: 1 })).toBe("open");
    expect(sent).toHaveLength(1);
  });

  it("les scopes sont indépendants et préfixés", async () => {
    const store = memory();
    const m = createAlertMemory(store, { prefix: "site" });
    const { sent, send } = sink();
    await m.report("x", [A], send, opts);
    await m.report("y", [A], send, opts);
    expect(sent).toHaveLength(0);
    expect([...store.ttls.keys()].sort()).toEqual(["site:alert:x", "site:alert:y"]);
    expect([...store.ttls.values()][0]).toBe(90 * 24 * 3600);
  });

  it("envoi raté : l'état est remis, le passage suivant renvoie", async () => {
    const m = createAlertMemory(memory(), { prefix: "site" });
    const ok = sink();
    await m.report("s", [A], ok.send, opts);
    await expect(
      m.report("s", [A], async () => {
        throw new Error("ntfy en panne");
      }, opts),
    ).rejects.toThrow("ntfy en panne");
    expect(await m.report("s", [A], ok.send, opts)).toBe("open");
    expect(ok.sent).toHaveLength(1);
  });

  it("magasin illisible : la confirmation est levée, l'alerte part, aucune valeur dans le log", async () => {
    const store = memory();
    store.broken = true;
    const errors: string[] = [];
    const m = createAlertMemory(store, { prefix: "site", onError: (w, e) => errors.push(`${w}:${(e as Error).message}`) });
    const { sent, send } = sink();
    expect(await m.report("s", [A], send, opts)).toBe("open");
    expect(sent).toHaveLength(1);
    expect(errors.length).toBeGreaterThan(0);
  });

  it("préfixe vide refusé", () => {
    expect(() => createAlertMemory(memory(), { prefix: " " })).toThrow();
  });
});

describe("createAlertMemory — confirmedIds, transition", () => {
  it("confirmedIds ne rend que les constats confirmés d'une alerte ouverte", async () => {
    const m = createAlertMemory(memory(), { prefix: "site" });
    const { send } = sink();
    await m.report("s", [A], send, opts);
    expect((await m.confirmedIds("s")).size).toBe(0);
    await m.report("s", [A], send, opts);
    expect([...(await m.confirmedIds("s"))]).toEqual(["a"]);
  });
  it("transition rend l'action sans rien envoyer", async () => {
    const m = createAlertMemory(memory(), { prefix: "site" });
    const input = [{ id: "a", status: "fail", severity: "blocking" }];
    expect((await m.transition("s", input, new Date(), { confirmAfter: 2 })).action).toBe("none");
    expect((await m.transition("s", input, new Date(), { confirmAfter: 2 })).action).toBe("open");
  });
});

describe("createAlertMemory — firstTime (NX 6 h)", () => {
  it("vrai une fois, faux pendant 6 h, vrai après expiration", async () => {
    const clock = { now: 0 };
    const m = createAlertMemory(memory(clock), { prefix: "site" });
    expect(await m.firstTime("k")).toBe(true);
    expect(await m.firstTime("k")).toBe(false);
    expect(await m.firstTime("autre")).toBe(true);
    clock.now = 6 * 3600 * 1000 - 1;
    expect(await m.firstTime("k")).toBe(false);
    clock.now = 6 * 3600 * 1000 + 1;
    expect(await m.firstTime("k")).toBe(true);
  });
  it("magasin illisible : vrai", async () => {
    const s = memory();
    s.broken = true;
    expect(await createAlertMemory(s, { prefix: "p", onError: () => {} }).firstTime("k")).toBe(true);
  });
});

describe("createAlertMemory — withPassLock (SET NX EX 60)", () => {
  it("un second passage simultané est refusé, puis libéré", async () => {
    const store = memory();
    const m = createAlertMemory(store, { prefix: "site" });
    let inner: unknown;
    const first = await m.withPassLock("messages", async () => {
      inner = await m.withPassLock("messages", async () => "jamais");
      return "fait";
    });
    expect(first).toEqual({ locked: false, value: "fait" });
    expect(inner).toEqual({ locked: true });
    expect(store.ttls.get("site:lock:messages")).toBe(60);
    expect(await m.withPassLock("messages", async () => 1)).toEqual({ locked: false, value: 1 });
  });
  it("libéré même si fn lève", async () => {
    const m = createAlertMemory(memory(), { prefix: "site" });
    await expect(m.withPassLock("x", async () => Promise.reject(new Error("boum")))).rejects.toThrow("boum");
    expect(await m.withPassLock("x", async () => "ok")).toEqual({ locked: false, value: "ok" });
  });
  it("n'efface pas le verrou d'un autre passage après expiration", async () => {
    const clock = { now: 0 };
    const store = memory(clock);
    const m = createAlertMemory(store, { prefix: "site" });
    let other: unknown;
    await m.withPassLock("x", async () => {
      clock.now = 61_000; // notre verrou a expiré
      other = await m.withPassLock("x", async () => {
        clock.now = 62_000;
        return "second";
      }, 60);
    });
    expect(other).toEqual({ locked: false, value: "second" });
    // Le second a libéré le sien ; le premier n'a rien supprimé en sortant.
    expect(await m.withPassLock("x", async () => "libre")).toEqual({ locked: false, value: "libre" });
  });
  it("magasin illisible : fn s'exécute sans verrou", async () => {
    const s = memory();
    s.broken = true;
    const m = createAlertMemory(s, { prefix: "p", onError: () => {} });
    expect(await m.withPassLock("x", async () => 7)).toEqual({ locked: false, value: 7 });
  });
});

describe("notifyTransition", () => {
  it("priorité personnalisée décidée sur les confirmés", async () => {
    const calls: number[] = [];
    await notifyTransition(
      { action: "open", failingIds: ["a"] },
      [A, { id: "b", priority: 2, line: "b" }],
      async (_s, _b, p) => void calls.push(p),
      { ...opts, priority: (c) => c.length + 10 },
    );
    expect(calls).toEqual([11]);
  });
});
