/**
 * v3.41.0 — renouvellement sur changement (`buildPriceGrid({ previous, renewal })`) : un site qui sait
 * quand ses prix changent ne redemande un prix que s'il est antérieur à la dernière écriture connue,
 * ou plus vieux que le filet `maxAgeHours`.
 */
import { describe, expect, it } from "vitest";
import type { AvailabilityResponse } from "../lib/availability";
import { addDays } from "../lib/dates";
import { buildPriceGrid, fixedStays, type PriceGrid } from "../lib/price-grid";
import type { RoomPrice, RoomPriceRequest } from "../lib/stay-price";
import type { StayQuoteConfig, StayQuoteDeps } from "../lib/stay-quote";

const TODAY = "2027-01-01";
const CFG: StayQuoteConfig = { roomId: 1, capacity: { maxTotal: 20 }, defaultMinStay: 2, maxHorizonDays: 400 };
const PARTIES = [
  { adults: 4, children: 0 },
  { adults: 6, children: 0 },
];
// Trois week-ends : 6 cellules.
const STAYS = ["2027-02-05", "2027-02-12", "2027-02-19"].map((d) => ({ checkIn: d, checkOut: addDays(d, 2) }));

const free = async (from: string, to: string): Promise<AvailabilityResponse> => {
  const dates: Record<string, boolean> = {};
  for (let d = from; d <= to; d = addDays(d, 1)) dates[d] = true;
  return { dates };
};

function ticking(start = 0) {
  let t = start;
  return () => (t += 1000);
}

const T0 = new Date("2027-01-01T10:00:00Z");
const hours = (h: number) => new Date(T0.getTime() + h * 3_600_000);

async function build(
  previous: PriceGrid | null,
  o: { base?: number; budget?: number; now: Date; renewal?: { changedAt: string | null; maxAgeHours: number } },
) {
  const calls: string[] = [];
  const price = async (r: RoomPriceRequest): Promise<RoomPrice> => {
    calls.push(`${r.checkIn}/${r.adults}`);
    const nightly: Record<string, number> = {};
    let total = 0;
    for (let d = r.checkIn; d < r.checkOut; d = addDays(d, 1)) {
      nightly[d] = (o.base ?? 100) + 10 * r.adults;
      total += nightly[d];
    }
    return { total, nightly, warn: "" };
  };
  const deps: StayQuoteDeps = { today: TODAY, availability: free, price };
  const grid = await buildPriceGrid(CFG, deps, {
    sources: [fixedStays(STAYS)],
    parties: PARTIES,
    previous,
    timeBudgetMs: o.budget,
    clock: ticking(),
    now: o.now,
    renewal: o.renewal,
  });
  return { grid, calls };
}

const totals = (g: PriceGrid) => g.rows.flatMap((r) => r.cells.map((c) => (c.status === "available" ? c.total : null)));

describe("buildPriceGrid({ previous, renewal })", () => {
  it("aucune écriture depuis le relevé : aucun prix redemandé, grille complète reprise telle quelle", async () => {
    const full = await build(null, { now: T0 });
    const next = await build(full.grid, { base: 200, now: hours(1), renewal: { changedAt: null, maxAgeHours: 30 } });
    expect(next.calls).toHaveLength(0);
    expect(next.grid.complete).toBe(true);
    expect(totals(next.grid)).toEqual(totals(full.grid));
  });

  it("écriture des prix après le relevé : toutes les cellules sont redemandées", async () => {
    const full = await build(null, { now: T0 });
    const next = await build(full.grid, {
      base: 200,
      now: hours(1),
      renewal: { changedAt: hours(0.5).toISOString(), maxAgeHours: 30 },
    });
    expect(next.calls).toHaveLength(6);
    expect(totals(next.grid).every((t) => t !== null && t > 400)).toBe(true);
  });

  it("écriture antérieure au relevé : rien à redemander", async () => {
    const full = await build(null, { now: T0 });
    const next = await build(full.grid, { now: hours(5), renewal: { changedAt: hours(-1).toISOString(), maxAgeHours: 30 } });
    expect(next.calls).toHaveLength(0);
  });

  it("filet : au-delà de maxAgeHours, le prix est redemandé même sans écriture connue", async () => {
    const full = await build(null, { now: T0 });
    const next = await build(full.grid, { now: hours(31), renewal: { changedAt: null, maxAgeHours: 30 } });
    expect(next.calls).toHaveLength(6);
  });

  it("une cellule « complet » ou en échec est toujours redemandée (une annulation rouvre la ligne)", async () => {
    const full = await build(null, { now: T0 });
    const prev: PriceGrid = structuredClone(full.grid);
    prev.rows[1].cells[0] = { status: "taken", pricedAt: hours(0.5).toISOString() };
    prev.rows[2].cells[1] = { status: "on-request", reason: "no-price", pricedAt: hours(0.5).toISOString() };
    const next = await build(prev, { now: hours(1), renewal: { changedAt: null, maxAgeHours: 30 } });
    expect(next.calls).toEqual([`${STAYS[1].checkIn}/4`, `${STAYS[2].checkIn}/6`]);
    expect(next.grid.rows[1].cells[0].status).toBe("available");
  });

  it("démarrage à froid : les cellules jamais demandées passent, avec ou sans écriture connue", async () => {
    const first = await build(null, { budget: 3500, now: T0, renewal: { changedAt: null, maxAgeHours: 30 } });
    expect(first.grid.complete).toBe(false);
    const second = await build(first.grid, { now: hours(0.2), renewal: { changedAt: null, maxAgeHours: 30 } });
    expect(second.calls.length).toBe(6 - first.calls.length);
    expect(second.grid.complete).toBe(true);
  });

  it("date d'écriture dans le futur : tout est redemandé jusqu'à cette heure", async () => {
    const full = await build(null, { now: T0 });
    const next = await build(full.grid, { now: hours(1), renewal: { changedAt: hours(2).toISOString(), maxAgeHours: 30 } });
    expect(next.calls).toHaveLength(6);
  });

  it("date d'écriture illisible : prudence, tout est redemandé", async () => {
    const full = await build(null, { now: T0 });
    const next = await build(full.grid, { now: hours(1), renewal: { changedAt: "pas une date", maxAgeHours: 30 } });
    expect(next.calls).toHaveLength(6);
  });
});
