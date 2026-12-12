import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  BackupError,
  backupFloor,
  backupSummary,
  previousCount,
  runBeds24Backup,
  type BackupStore,
} from "../lib/beds24-backup";

function store(initial: string[] = []) {
  const files = new Map<string, Buffer>(initial.map((p) => [p, Buffer.from("")]));
  const s: BackupStore & { files: Map<string, Buffer>; broken: boolean; deleted: string[] } = {
    files,
    broken: false,
    deleted: [],
    async list(prefix) {
      if (s.broken) throw new Error("hors ligne");
      return [...files.keys()].filter((p) => p.startsWith(prefix));
    },
    async put(p, body) {
      files.set(p, body);
    },
    async del(ps) {
      for (const p of ps) files.delete(p);
      s.deleted.push(...ps);
    },
  };
  return s;
}

const bookings = (n: number, propertyId = 346417) =>
  Array.from({ length: n }, (_, i) => ({
    propertyId,
    arrival: `2027-01-${String(10 + (i % 18)).padStart(2, "0")}`,
    lastName: `Voyageur ${i}`,
    email: `v${i}@exemple.fr`,
  }));

const now = () => new Date("2026-12-13T02:00:00Z");

describe("garde-fou", () => {
  it("previousCount lit le nombre de la sauvegarde la plus récente", () => {
    expect(previousCount([])).toBeNull();
    expect(
      previousCount(["beds24-backup/2026-11-01_30.json.gz", "beds24-backup/2026-11-08_32.json.gz", "x/autre.txt"]),
    ).toBe(32);
  });

  it("backupFloor : 1 sans précédente, sinon la moitié arrondie au-dessus", () => {
    expect(backupFloor(null)).toBe(1);
    expect(backupFloor(32)).toBe(16);
    expect(backupFloor(5)).toBe(3);
  });
});

describe("runBeds24Backup", () => {
  it("écrit un gzip privé nommé par la date et le nombre, avec les données complètes", async () => {
    const s = store();
    const r = await runBeds24Backup({ fetchAll: async () => bookings(3), store: s, today: "2026-12-13", now });
    expect(r.dry).toBe(false);
    if (r.dry) return;
    expect(r.pathname).toBe("beds24-backup/2026-12-13_3.json.gz");
    const saved = JSON.parse(gunzipSync(s.files.get(r.pathname)!).toString("utf8"));
    expect(saved).toMatchObject({ takenAt: "2026-12-13T02:00:00.000Z", count: 3 });
    expect(saved.bookings[0].email).toBe("v0@exemple.fr");
    expect(r.byProperty).toEqual({ "346417": 3 });
  });

  it("ne laisse aucune donnée de réservation dans le résultat ni dans le résumé", async () => {
    const r = await runBeds24Backup({ fetchAll: async () => bookings(4), store: store(), today: "2026-12-13", now });
    if (r.dry) throw new Error("attendu : écriture");
    const visible = JSON.stringify(r) + backupSummary(r);
    expect(visible).not.toMatch(/Voyageur|exemple\.fr/);
    expect(backupSummary(r)).toBe("4 réservations (346417 : 4), 0 Ko. 1 sauvegarde(s) conservée(s).");
  });

  it("refuse une sauvegarde vide sans rien effacer", async () => {
    const s = store(["beds24-backup/2026-12-06_10.json.gz"]);
    await expect(runBeds24Backup({ fetchAll: async () => [], store: s, today: "2026-12-13" })).rejects.toThrow(
      /0 réservation\(s\) contre 10/,
    );
    expect(s.files.size).toBe(1);
    expect(s.deleted).toEqual([]);
  });

  it("refuse une sauvegarde tombée sous la moitié de la précédente", async () => {
    const s = store(["beds24-backup/2026-12-06_10.json.gz"]);
    const err = await runBeds24Backup({ fetchAll: async () => bookings(4), store: s, today: "2026-12-13" }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(BackupError);
    expect(err.counts).toEqual({ count: 4, previous: 10 });
    await expect(
      runBeds24Backup({ fetchAll: async () => bookings(5), store: s, today: "2026-12-13" }),
    ).resolves.toMatchObject({ dry: false, count: 5 });
  });

  it("garde les `keep` plus récentes et n'efface jamais un fichier étranger", async () => {
    const s = store([
      "beds24-backup/2026-11-29_10.json.gz",
      "beds24-backup/2026-12-06_10.json.gz",
      "beds24-backup/notes.txt",
    ]);
    const r = await runBeds24Backup({ fetchAll: async () => bookings(10), store: s, today: "2026-12-13", keep: 2 });
    if (r.dry) throw new Error("attendu : écriture");
    expect(r.deleted).toBe(1);
    expect(s.deleted).toEqual(["beds24-backup/2026-11-29_10.json.gz"]);
    expect([...s.files.keys()].sort()).toEqual([
      "beds24-backup/2026-12-06_10.json.gz",
      "beds24-backup/2026-12-13_10.json.gz",
      "beds24-backup/notes.txt",
    ]);
    expect(r.kept).toBe(2);
  });

  it("un second passage le même jour remplace le fichier du jour", async () => {
    const s = store(["beds24-backup/2026-12-13_10.json.gz"]);
    const r = await runBeds24Backup({ fetchAll: async () => bookings(10), store: s, today: "2026-12-13" });
    if (r.dry) throw new Error("attendu : écriture");
    expect(r.kept).toBe(1);
    expect(s.files.size).toBe(1);
  });

  it("deux passages le même jour avec un nombre différent : un seul fichier, le dernier", async () => {
    const s = store(["beds24-backup/2026-12-06_10.json.gz", "beds24-backup/2026-12-13_9.json.gz"]);
    const r = await runBeds24Backup({ fetchAll: async () => bookings(10), store: s, today: "2026-12-13" });
    if (r.dry) throw new Error("attendu : écriture");
    expect([...s.files.keys()].sort()).toEqual([
      "beds24-backup/2026-12-06_10.json.gz",
      "beds24-backup/2026-12-13_10.json.gz",
    ]);
    expect(r).toMatchObject({ kept: 2, deleted: 1 });
  });

  it("previousCount : par date, puis le plus grand nombre à date égale", () => {
    expect(previousCount(["beds24-backup/2026-12-13_9.json.gz", "beds24-backup/2026-12-13_10.json.gz"])).toBe(10);
    expect(previousCount(["beds24-backup/2026-12-06_40.json.gz", "beds24-backup/2026-12-13_9.json.gz"])).toBe(9);
  });

  it("ignore les fichiers hors format : sous-dossier, nom préfixé", async () => {
    const foreign = ["beds24-backup/archive/2026-11-01_3.json.gz", "beds24-backup/x2026-11-02_3.json.gz"];
    const s = store(foreign);
    const r = await runBeds24Backup({ fetchAll: async () => bookings(1), store: s, today: "2026-12-13", keep: 1 });
    expect(r).toMatchObject({ previous: null, deleted: 0 });
    for (const f of foreign) expect(s.files.has(f)).toBe(true);
  });

  it("compte vide sans sauvegarde précédente : message explicite", async () => {
    await expect(runBeds24Backup({ fetchAll: async () => [], store: store(), today: "2026-12-13" })).rejects.toThrow(
      /aucune sauvegarde précédente/,
    );
  });

  it("lecture Beds24 ou écriture en échec : BackupError nommant l'étape", async () => {
    await expect(
      runBeds24Backup({ fetchAll: async () => Promise.reject(new Error("429")), store: store(), today: "2026-12-13" }),
    ).rejects.toThrow(/lecture Beds24 en échec \(429\)/);
    const s = store();
    s.put = async () => {
      throw new Error("quota");
    };
    await expect(runBeds24Backup({ fetchAll: async () => bookings(1), store: s, today: "2026-12-13" })).rejects.toThrow(
      /écriture en échec \(quota\)/,
    );
  });

  it("dry : comptes et décision, sans écrire ni effacer", async () => {
    const s = store(["beds24-backup/2026-12-06_10.json.gz"]);
    const r = await runBeds24Backup({ fetchAll: async () => bookings(4), store: s, today: "2026-12-13", dry: true });
    expect(r).toMatchObject({ dry: true, count: 4, previous: 10, wouldWrite: false, backups: 1 });
    if (!r.dry) return;
    expect(r.arrivals).toEqual({ first: "2027-01-10", last: "2027-01-13" });
    expect(s.files.size).toBe(1);
  });

  it("stockage inaccessible : erreur explicite, rien d'écrit", async () => {
    const s = store();
    s.broken = true;
    await expect(
      runBeds24Backup({ fetchAll: async () => bookings(2), store: s, today: "2026-12-13" }),
    ).rejects.toThrow(/stockage inaccessible \(hors ligne\)/);
    expect(s.files.size).toBe(0);
  });

  it("refuse une date ou une rétention invalide avant de lire Beds24", async () => {
    let read = false;
    const fetchAll = async () => {
      read = true;
      return bookings(1);
    };
    await expect(runBeds24Backup({ fetchAll, store: store(), today: "13/12/2026" })).rejects.toThrow(/date/);
    await expect(runBeds24Backup({ fetchAll, store: store(), today: "2026-12-13", keep: 0 })).rejects.toThrow(
      /rétention/,
    );
    expect(read).toBe(false);
  });
});
