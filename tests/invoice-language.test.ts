/**
 * Langue des factures : le français toujours, l'anglais **en plus** pour un client étranger.
 *
 * Même rendu HTML de substitution que `invoice-dates.test.ts` : seul le texte imprimé
 * intéresse ici, et un PDF l'encode en glyphes illisibles pour une assertion.
 */
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { InvoiceIssuerConfig, InvoiceTemplateConfig } from "../lib/invoice-config";
import {
  beds24ToPayload,
  defaultInvoiceLanguage,
  emptyPayload,
  validateInvoicePayload,
  type InvoicePayload,
} from "../lib/invoice-payload";
import { renderInvoicePdf } from "../lib/invoice-pdf";
import { beds24Booking } from "./fixtures";

vi.mock("@react-pdf/renderer", async () => {
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const tag =
    (name: string) =>
    ({ children }: { children?: ReactNode }) =>
      h(name, null, children);
  return {
    Document: tag("div"),
    Page: tag("section"),
    View: tag("div"),
    Text: tag("p"),
    Svg: () => null,
    Rect: () => null,
    Path: () => null,
    StyleSheet: { create: <T,>(s: T) => s },
    renderToBuffer: async (el: Parameters<typeof renderToStaticMarkup>[0]) =>
      Buffer.from(renderToStaticMarkup(el), "utf-8"),
  };
});

const ISSUER: InvoiceIssuerConfig = {
  legalName: "Entité Fictive",
  addressLine1: "1 rue de l'Exemple",
  addressLine2: "00000 Nulle-Part",
  email: "contact@example.invalid",
  phone: "",
  iban: "FR00 0000 0000 0000 0000 0000 000",
  bic: "XXXXXXXX",
  bankName: "Banque Fictive",
  website: "",
};

const TEMPLATE: InvoiceTemplateConfig = {
  branding: { name: "Entité Fictive", tagline: "", accentColor: "#336699" },
  mentions: {
    documentSubject: "Facture",
    subject: "Location saisonnière",
    vatNotice: "Mention de TVA fictive",
    footerPrefix: "",
    en: { subject: "Holiday rental", vatNotice: "Fictitious VAT notice" },
  },
};

/** Texte imprimé, sans balises ni séparateurs de React. */
async function printed(payload: InvoicePayload): Promise<string> {
  const html = (
    await renderInvoicePdf({
      payload,
      issuer: ISSUER,
      template: TEMPLATE,
      invoiceNumber: "2026-001",
      issuedAt: new Date("2026-11-30T12:00:00+01:00"),
    })
  ).toString("utf-8");
  return html
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&#x27;/g, "'");
}

function payload(overrides: Partial<InvoicePayload>): InvoicePayload {
  return {
    ...emptyPayload(),
    firstName: "Camille",
    lastName: "Exemple",
    arrival: "2026-07-26",
    departure: "2026-08-03",
    numAdult: 2,
    numChild: 8,
    amount: 1000,
    touristTax: 10,
    description: "Location",
    ...overrides,
  };
}

describe("defaultInvoiceLanguage", () => {
  it.each(["France", "france", "FR", "fr", "FRA", "  France ", "", "République française"])(
    "« %s » → français seul",
    (country) => {
      expect(defaultInvoiceLanguage(country)).toBe("fr");
    },
  );

  it.each(["French Republic", "France métropolitaine", "FX"])(
    "« %s » (autres écritures de la France) → français seul",
    (country) => {
      expect(defaultInvoiceLanguage(country)).toBe("fr");
    },
  );

  it.each(["Guadeloupe", "MQ", "Guyane française", "La Réunion", "RE", "Mayotte"])(
    "« %s » (département d'outre-mer) → français seul",
    (country) => {
      expect(defaultInvoiceLanguage(country)).toBe("fr");
    },
  );

  it.each(["Polynésie française", "Nouvelle-Calédonie", "Saint-Pierre-et-Miquelon", "Saint-Barthélemy"])(
    "« %s » (collectivité d'outre-mer, tirets et accents) → français seul",
    (country) => {
      expect(defaultInvoiceLanguage(country)).toBe("fr");
    },
  );

  it.each(["Russie", "Germany", "DE", "Belgique", "United Kingdom"])(
    "« %s » → bilingue",
    (country) => {
      expect(defaultInvoiceLanguage(country)).toBe("fr-en");
    },
  );
});

describe("langue portée par le payload", () => {
  const base = {
    firstName: "Camille",
    lastName: "Exemple",
    arrival: "2026-07-26",
    departure: "2026-08-03",
    amount: 100,
    description: "Location",
    paymentDueDate: "2026-07-20",
  };

  it("absente : déduite du pays", () => {
    const fr = validateInvoicePayload({ ...base, country: "France" });
    const ru = validateInvoicePayload({ ...base, country: "Russie" });
    expect(fr.ok && fr.payload.language).toBe("fr");
    expect(ru.ok && ru.payload.language).toBe("fr-en");
  });

  it("explicite : respectée, même contre le pays", () => {
    const r = validateInvoicePayload({ ...base, country: "Belgique", language: "fr" });
    expect(r.ok && r.payload.language).toBe("fr");
  });

  it("inconnue (« en » seul n'existe pas) : retombe sur le pays", () => {
    const r = validateInvoicePayload({ ...base, country: "France", language: "en" });
    expect(r.ok && r.payload.language).toBe("fr");
  });

  it("réservation Beds24 d'un client étranger : bilingue proposé", () => {
    expect(beds24ToPayload(beds24Booking({ country: "Germany" })).language).toBe("fr-en");
  });

  it("facture vierge : français", () => {
    expect(emptyPayload().language).toBe("fr");
  });
});

describe("rendu", () => {
  it("français : aucun mot d'anglais", async () => {
    const text = await printed(payload({ language: "fr" }));
    expect(text).toContain("FACTURE");
    expect(text).toContain("Total TTC");
    expect(text).toContain("2 adultes, 8 enfants");
    expect(text).not.toMatch(/Invoice|INVOICE|Arrival|Total incl. taxes|Holiday rental|Fictitious/);
  });

  it("bilingue : le français d'abord, l'anglais à côté", async () => {
    const text = await printed(payload({ language: "fr-en" }));
    expect(text).toContain("FACTURE");
    expect(text).toContain("INVOICE");
    expect(text).toContain("Arrivée / Arrival");
    expect(text).toContain("Total TTC / Total incl. taxes");
    expect(text).toContain("Taxe de séjour / Tourist tax");
    expect(text).toContain("2 adultes, 8 enfants / 2 adults, 8 children");
    expect(text).toContain("Location saisonnière / Holiday rental");
  });

  it("bilingue : la mention de TVA garde le français et ajoute sa traduction", async () => {
    const text = await printed(payload({ language: "fr-en" }));
    expect(text).toContain("Mention de TVA fictive\nFictitious VAT notice");
  });

  it("bilingue, facture acquittée", async () => {
    const text = await printed(
      payload({
        language: "fr-en",
        paid: true,
        paidAt: "2026-07-24",
        paidMethod: "Carte bancaire",
        paidReference: "REF-FICTIVE",
      }),
    );
    expect(text).toContain("Paiement reçu / Payment received");
    expect(text).toContain("Merci de votre paiement / Thank you for your payment");
  });

  it("bilingue, virement attendu", async () => {
    const text = await printed(payload({ language: "fr-en", paymentDueDate: "2026-07-20" }));
    expect(text).toContain("Paiement par virement bancaire / Payment by bank transfer");
    expect(text).toContain("Paiement attendu avant le / Payment due by 20/07/2026");
  });

  it("un seul enfant, au singulier dans les deux langues", async () => {
    const text = await printed(payload({ language: "fr-en", numAdult: 1, numChild: 1 }));
    expect(text).toContain("1 adulte, 1 enfant / 1 adult, 1 child");
  });
});
