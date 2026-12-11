/**
 * Mentions légales des factures (v4.3.0) : identité de l'émetteur (EI, SIREN) dans le pied de
 * page, mentions « client professionnel » seulement quand la facture vise une société.
 * Données inventées.
 */
import { describe, expect, it } from "vitest";
import { issuerFooterName, professionalTermsText } from "../lib/invoice-config";

const TERMS = { fr: "Pénalités : 3 fois le taux légal ; indemnité 40 €.", en: "Penalties: 3 times the legal rate; €40 fee." };

describe("issuerFooterName", () => {
  it("ajoute l'identité légale après la raison sociale", () => {
    expect(issuerFooterName("Jean TEST", { legalIdentity: "Entrepreneur individuel (EI) — SIREN 123 456 789" })).toBe(
      "Jean TEST — Entrepreneur individuel (EI) — SIREN 123 456 789",
    );
  });

  it("sans identité posée, la raison sociale seule (comportement d'avant v4.3.0)", () => {
    expect(issuerFooterName("Jean TEST", {})).toBe("Jean TEST");
  });
});

describe("professionalTermsText", () => {
  it("société renseignée : le français seul", () => {
    expect(professionalTermsText({ professionalTerms: TERMS }, "Club Test", false)).toBe(TERMS.fr);
  });

  it("facture bilingue : l'anglais sous le français", () => {
    expect(professionalTermsText({ professionalTerms: TERMS }, "Club Test", true)).toBe(`${TERMS.fr}\n${TERMS.en}`);
  });

  it("particulier (pas de société) : rien", () => {
    expect(professionalTermsText({ professionalTerms: TERMS }, "", false)).toBeNull();
    expect(professionalTermsText({ professionalTerms: TERMS }, "   ", false)).toBeNull();
  });

  it("site qui n'a pas posé les mentions : rien", () => {
    expect(professionalTermsText({}, "Club Test", false)).toBeNull();
  });
});
