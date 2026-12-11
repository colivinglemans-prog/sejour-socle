/**
 * Gabarit React-PDF d'une facture de location saisonnière.
 *
 * **Rien de ce qui identifie l'émetteur n'est écrit ici.** Le nom, l'accroche, la couleur
 * d'accent, le logo, l'objet, la mention de TVA et le pied de page arrivent par
 * `InvoiceTemplateConfig` ; l'adresse, le contact et la banque par `InvoiceIssuerConfig`.
 *
 * Avant le socle, le nom de l'entité, sa couleur, la maison de son logo et surtout la
 * mention « TVA non applicable, art. 293B du CGI (location meublée non professionnelle) »
 * étaient en dur. Cette dernière est une mention **de régime fiscal**, pas de mise en page :
 * une SCI à l'IS assujettie ne porte pas la même, et l'imprimer quand même rendrait la
 * facture irrégulière. D'où son caractère obligatoire dans `InvoiceMentions`.
 *
 * La feuille de styles est donc construite **par appel**, à partir de la couleur d'accent,
 * et non plus figée au chargement du module. Le coût est nul à l'échelle d'un PDF.
 */
import {
  Document,
  Page,
  Text,
  View,
  StyleSheet,
  Svg,
  Rect,
  Path,
  renderToBuffer,
} from "@react-pdf/renderer";
import type { InvoiceLanguage, InvoicePayload } from "./invoice-payload";
import {
  computeNights,
  remainingAfter,
  staySharePercent,
  INVOICE_KIND_LABEL,
  INVOICE_KIND_LABEL_EN,
} from "./invoice-payload";
import {
  issuerFooterName,
  professionalTermsText,
  type InvoiceIssuerConfig,
  type InvoiceTemplateConfig,
} from "./invoice-config";
import { PREVIEW_NUMBER } from "./invoice-number";

function formatDateFr(iso: string): string {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  if (!y || !m || !d) return iso;
  return `${d}/${m}/${y}`;
}

/**
 * Le jour de Paris d'un instant, `AAAA-MM-JJ`. Copie de `parisDay` de `invoice-payload.ts`,
 * qui n'est pas exporté : tout fichier de `lib/` est public par le motif d'export `./lib/*`,
 * et un export ajouté pour un besoin interne deviendrait une API des sites.
 *
 * La date d'émission était le jour **UTC** de `issuedAt` : une facture faite entre minuit et
 * 1 h (2 h l'été) à Paris portait la date de la veille — et, le 1er janvier, une date de
 * l'année précédente sous un numéro de l'année nouvelle (`invoice-number.ts` lit l'année de
 * Paris).
 */
function parisDayOf(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function formatEur(n: number): string {
  const [intPart, decPart] = Math.abs(n).toFixed(2).split(".");
  const withSep = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  const sign = n < 0 ? "-" : "";
  return `${sign}${withSep},${decPart} €`;
}

function formatIban(iban: string): string {
  return iban.replace(/\s+/g, "").replace(/(.{4})/g, "$1 ").trim();
}

/**
 * Libellé dans la langue de la facture : le français seul, ou « français / English ».
 *
 * Le français vient toujours en premier et n'est jamais remplacé : c'est lui que la loi
 * exige sur une facture (voir `InvoiceLanguage`). Les montants et les dates gardent le
 * format français dans les deux cas — « 2 687,48 € » et « 26/07/2026 » se lisent partout.
 */
function labeler(language: InvoiceLanguage) {
  return (fr: string, en: string): string => (language === "fr-en" ? `${fr} / ${en}` : fr);
}

function plural(n: number, singular: string, pluralForm: string): string {
  return `${n} ${n > 1 ? pluralForm : singular}`;
}

/** « 2 adultes, 8 enfants » dans une langue, sans enfant affiché s'il n'y en a pas. */
function travellers(numAdult: number, numChild: number, lang: "fr" | "en"): string {
  const [adult, adults, child, children] =
    lang === "fr"
      ? ["adulte", "adultes", "enfant", "enfants"]
      : ["adult", "adults", "child", "children"];
  const parts = [plural(numAdult, adult, adults)];
  if (numChild > 0) parts.push(plural(numChild, child, children));
  return parts.join(", ");
}

/**
 * Largeur de la colonne des libellés (détails du séjour, paiement). Les libellés bilingues
 * sont deux fois plus longs : à 110 pt, « Libellé virement / Transfer reference » passerait
 * sur deux lignes et décalerait sa valeur.
 */
const LABEL_WIDTH: Record<InvoiceLanguage, number> = { fr: 110, "fr-en": 175 };

function buildStyles(accent: string, labelWidth: number) {
  return StyleSheet.create({
  page: {
    paddingTop: 32,
    paddingHorizontal: 32,
    // Le pied de page est en position absolue : sans réserve en bas, le flux
    // passe dessous et le bandeau Total TTC se retrouve barré par son filet.
    paddingBottom: 46,
    fontSize: 10,
    fontFamily: "Helvetica",
    color: "#111827",
    lineHeight: 1.3,
  },
  brandBanner: {
    marginBottom: 14,
    paddingBottom: 10,
    borderBottom: `2px solid ${accent}`,
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "space-between",
  },
  brandLeft: {
    flexDirection: "row",
    alignItems: "center",
  },
  brandLogo: {
    marginRight: 10,
  },
  brandName: {
    fontSize: 22,
    fontFamily: "Helvetica-Bold",
    color: accent,
    letterSpacing: 1,
    lineHeight: 1,
    marginBottom: 6,
  },
  brandTagline: {
    fontSize: 9,
    color: "#6b7280",
    lineHeight: 1.2,
  },
  brandWebsite: {
    fontSize: 10,
    color: accent,
    fontFamily: "Helvetica-Bold",
  },
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 16,
  },
  issuer: { maxWidth: "55%" },
  issuerName: { fontSize: 12, fontFamily: "Helvetica-Bold", marginBottom: 4 },
  issuerLine: { fontSize: 9, color: "#4b5563" },
  invoiceBox: { textAlign: "right" },
  invoiceTitle: { fontSize: 20, fontFamily: "Helvetica-Bold", color: accent },
  // Ligne à part avec sa propre marge : en `invoiceDate` (9 pt, sans marge), React-PDF la
  // posait sous la ligne de base du titre de 20 pt et elle chevauchait « FACTURE ».
  invoiceTitleEn: {
    fontSize: 10,
    fontFamily: "Helvetica-Bold",
    color: accent,
    letterSpacing: 1,
    marginTop: 6,
  },
  invoiceNumber: { fontSize: 11, marginTop: 4 },
  invoiceDate: { fontSize: 9, color: "#4b5563" },
  billToLabel: {
    fontSize: 9,
    textTransform: "uppercase",
    color: "#6b7280",
    marginBottom: 4,
    letterSpacing: 1,
  },
  billTo: {
    border: "1px solid #e5e7eb",
    borderRadius: 4,
    padding: 10,
    marginBottom: 12,
    backgroundColor: "#f9fafb",
  },
  clientCompany: { fontFamily: "Helvetica-Bold", fontSize: 11, marginBottom: 2 },
  clientName: { fontSize: 11, marginBottom: 4 },
  clientLine: { fontSize: 9, color: "#374151" },
  subject: { marginBottom: 10, fontSize: 10 },
  subjectLabel: { fontFamily: "Helvetica-Bold" },
  detailsBlock: {
    backgroundColor: "#f9fafb",
    padding: 8,
    borderRadius: 4,
    marginBottom: 10,
  },
  detailsRow: { flexDirection: "row", marginBottom: 1 },
  detailsLabel: { width: labelWidth, color: "#6b7280", fontSize: 9 },
  detailsValue: { fontSize: 9, flex: 1 },
  commentsBox: {
    marginTop: 6,
    paddingTop: 6,
    borderTop: "1px solid #e5e7eb",
  },
  commentsLabel: { fontSize: 9, color: "#6b7280", marginBottom: 2 },
  commentsText: { fontSize: 9, fontStyle: "italic" },
  table: {
    border: "1px solid #e5e7eb",
    borderRadius: 4,
    overflow: "hidden",
    marginBottom: 6,
  },
  tableHead: {
    flexDirection: "row",
    backgroundColor: accent,
    color: "#ffffff",
    padding: 8,
    fontFamily: "Helvetica-Bold",
    fontSize: 9,
  },
  tableRow: {
    flexDirection: "row",
    padding: 8,
    borderTop: "1px solid #e5e7eb",
  },
  colDesc: { flex: 3 },
  colQty: { flex: 1, textAlign: "center" },
  colUnit: { flex: 1, textAlign: "right" },
  colTotal: { flex: 1, textAlign: "right" },
  totalsRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    marginTop: 8,
  },
  totalsBlock: { width: 280 },
  recapBlock: {
    marginBottom: 6,
    paddingBottom: 6,
    borderBottomWidth: 1,
    borderBottomColor: "#e5e7eb",
  },
  recapLine: {
    flexDirection: "row",
    justifyContent: "space-between",
    fontSize: 9,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  recapLabel: { flex: 1, paddingRight: 10, color: "#4b5563" },
  recapStrong: { fontFamily: "Helvetica-Bold", color: "#111827" },
  totalsLine: {
    flexDirection: "row",
    justifyContent: "space-between",
    padding: 4,
  },
  totalTtcLine: {
    flexDirection: "row",
    justifyContent: "space-between",
    padding: 8,
    backgroundColor: "#111827",
    color: "#ffffff",
    borderRadius: 4,
    fontFamily: "Helvetica-Bold",
    fontSize: 11,
  },
  vatNotice: {
    fontSize: 9,
    color: "#6b7280",
    fontStyle: "italic",
    marginTop: 8,
    marginBottom: 10,
  },
  paymentBox: {
    border: `1px solid ${accent}`,
    borderRadius: 4,
    padding: 10,
    marginBottom: 8,
  },
  paymentTitle: {
    fontFamily: "Helvetica-Bold",
    fontSize: 11,
    color: accent,
    marginBottom: 6,
  },
  paidBox: {
    border: "1px solid #059669",
    borderRadius: 4,
    padding: 10,
    marginBottom: 8,
    backgroundColor: "#ecfdf5",
  },
  paidTitle: {
    fontFamily: "Helvetica-Bold",
    fontSize: 11,
    color: "#059669",
    marginBottom: 6,
  },
  paidThanks: {
    marginTop: 8,
    padding: 8,
    backgroundColor: "#d1fae5",
    borderRadius: 4,
    fontSize: 10,
    color: "#065f46",
    fontFamily: "Helvetica-Bold",
    textAlign: "center",
  },
  paymentRow: { flexDirection: "row", marginBottom: 2 },
  paymentLabel: { width: labelWidth, color: "#6b7280", fontSize: 9 },
  paymentValue: { fontSize: 10 },
  paymentValueBold: { fontSize: 10, fontFamily: "Helvetica-Bold" },
  dueNotice: {
    marginTop: 8,
    padding: 8,
    backgroundColor: "#fef2f2",
    borderRadius: 4,
    fontSize: 10,
    color: "#991b1b",
    textAlign: "center",
  },
  footer: {
    position: "absolute",
    bottom: 18,
    left: 32,
    right: 32,
    textAlign: "center",
    fontSize: 8,
    color: "#9ca3af",
    borderTop: "1px solid #e5e7eb",
    paddingTop: 6,
  },
  });
}

type InvoiceStyles = ReturnType<typeof buildStyles>;

/**
 * Côté du carré de fond du logo, lu dans le `viewBox` — un `<Rect>` se dessine dans les
 * unités du `viewBox`, pas dans celles de la page.
 */
function logoSide(viewBox: string): number {
  const parts = viewBox.trim().split(/\s+/).map(Number);
  const side = parts[2];
  return Number.isFinite(side) && side > 0 ? side : 32;
}

interface InvoiceDocProps {
  payload: InvoicePayload;
  issuer: InvoiceIssuerConfig;
  template: InvoiceTemplateConfig;
  invoiceNumber: string;
  issuedAt: Date;
}

function InvoiceDocument({
  payload,
  issuer,
  template,
  invoiceNumber,
  issuedAt,
}: InvoiceDocProps) {
  const { branding, mentions } = template;
  const language = payload.language;
  const bilingual = language === "fr-en";
  // Client professionnel : pénalités, indemnité de 40 €, escompte (L.441-9 C. com.).
  const proTerms = professionalTermsText(mentions, payload.company ?? "", bilingual);
  const t = labeler(language);
  const styles: InvoiceStyles = buildStyles(branding.accentColor, LABEL_WIDTH[language]);
  const logo = branding.logo;
  const nights = computeNights(payload);
  // En aperçu, aucun numéro n'est alloué : tout ce qui en dérive (titre du
  // document, libellé de virement) doit le dire plutôt qu'afficher la sentinelle.
  const preview = invoiceNumber === PREVIEW_NUMBER;
  const partial = payload.kind !== "standard";
  // Une facture d'acompte ou de solde porte sur un forfait, pas sur des nuits :
  // afficher « 6 nuits à 337,65 € » pour un acompte de 30 % ferait lire au client
  // un séjour à 2 025,90 € au lieu de 6 753 €.
  const quantity = partial ? "1" : String(nights);
  // La taxe de séjour a sa ligne et sort du Total HT : elle n'est pas le prix du séjour.
  const touristTax = partial ? 0 : payload.touristTax;
  const stayAmount = payload.amount - touristTax;
  const unitPrice = partial ? payload.amount : nights > 0 ? stayAmount / nights : stayAmount;
  const sharePercent = staySharePercent(payload);
  const percentText = sharePercent !== null ? ` ${sharePercent} %` : "";
  const remaining = remainingAfter(payload);
  const cityLine = [payload.postcode, payload.city].filter(Boolean).join(" ");

  return (
    <Document
      title={preview ? "Aperçu de facture" : `Facture ${invoiceNumber}`}
      author={issuer.legalName}
      subject={mentions.documentSubject}
    >
      <Page size="A4" style={styles.page}>
        <View style={styles.brandBanner}>
          <View style={styles.brandLeft}>
            {logo ? (
              <Svg
                width={logo.size}
                height={logo.size}
                viewBox={logo.viewBox}
                style={styles.brandLogo}
              >
                <Rect
                  width={logoSide(logo.viewBox)}
                  height={logoSide(logo.viewBox)}
                  rx={logo.radius}
                  ry={logo.radius}
                  fill={logo.background}
                />
                <Path d={logo.path} fill={logo.pathColor} />
              </Svg>
            ) : null}
            <View>
              <Text style={styles.brandName}>{branding.name}</Text>
              {branding.tagline ? (
                <Text style={styles.brandTagline}>{branding.tagline}</Text>
              ) : null}
            </View>
          </View>
          {issuer.website ? (
            <Text style={styles.brandWebsite}>{issuer.website}</Text>
          ) : null}
        </View>

        <View style={styles.headerRow}>
          <View style={styles.issuer}>
            <Text style={styles.issuerName}>{issuer.legalName}</Text>
            {mentions.legalIdentity ? (
              <Text style={styles.issuerLine}>{mentions.legalIdentity}</Text>
            ) : null}
            <Text style={styles.issuerLine}>{issuer.addressLine1}</Text>
            <Text style={styles.issuerLine}>{issuer.addressLine2}</Text>
            <Text style={styles.issuerLine}>Email : {issuer.email}</Text>
            {issuer.phone ? (
              <Text style={styles.issuerLine}>{t("Tél", "Phone")} : {issuer.phone}</Text>
            ) : null}
          </View>
          <View style={styles.invoiceBox}>
            <Text style={styles.invoiceTitle}>
              {INVOICE_KIND_LABEL[payload.kind].toUpperCase()}
            </Text>
            {/* Le titre anglais va sur sa propre ligne, en plus petit : « FACTURE D'ACOMPTE /
                DEPOSIT INVOICE » en 20 pt déborderait sur le bloc de l'émetteur. */}
            {bilingual ? (
              <Text style={styles.invoiceTitleEn}>
                {INVOICE_KIND_LABEL_EN[payload.kind].toUpperCase()}
              </Text>
            ) : null}
            <Text style={styles.invoiceNumber}>
              {preview
                ? t("APERÇU — numéro non attribué", "PREVIEW — no number assigned")
                : `N° ${invoiceNumber}`}
            </Text>
            <Text style={styles.invoiceDate}>
              {t("Émise le", "Issued on")} {formatDateFr(parisDayOf(issuedAt))}
            </Text>
          </View>
        </View>

        <Text style={styles.billToLabel}>{t("Facturé à", "Bill to")}</Text>
        <View style={styles.billTo}>
          {payload.company ? (
            <Text style={styles.clientCompany}>{payload.company}</Text>
          ) : null}
          <Text style={payload.company ? styles.clientLine : styles.clientName}>
            {payload.firstName} {payload.lastName}
          </Text>
          {payload.address ? (
            <Text style={styles.clientLine}>{payload.address}</Text>
          ) : null}
          {cityLine ? <Text style={styles.clientLine}>{cityLine}</Text> : null}
          {payload.state && payload.state !== payload.city ? (
            <Text style={styles.clientLine}>{payload.state}</Text>
          ) : null}
          {payload.country ? (
            <Text style={styles.clientLine}>{payload.country}</Text>
          ) : null}
          {payload.email ? (
            <Text style={styles.clientLine}>Email : {payload.email}</Text>
          ) : null}
          {payload.phone ? (
            <Text style={styles.clientLine}>{t("Tél", "Phone")} : {payload.phone}</Text>
          ) : null}
        </View>

        <Text style={styles.subject}>
          <Text style={styles.subjectLabel}>{t("Objet", "Subject")} : </Text>
          {mentions.subject}
          {bilingual ? ` / ${mentions.en.subject}` : ""}
        </Text>

        <View style={styles.detailsBlock}>
          <View style={styles.detailsRow}>
            <Text style={styles.detailsLabel}>{t("Arrivée", "Arrival")}</Text>
            <Text style={styles.detailsValue}>
              {formatDateFr(payload.arrival)}
              {payload.arrivalTime ? ` — ${payload.arrivalTime}` : ""}
            </Text>
          </View>
          <View style={styles.detailsRow}>
            <Text style={styles.detailsLabel}>{t("Départ", "Departure")}</Text>
            <Text style={styles.detailsValue}>{formatDateFr(payload.departure)}</Text>
          </View>
          <View style={styles.detailsRow}>
            <Text style={styles.detailsLabel}>{t("Nombre de nuits", "Nights")}</Text>
            <Text style={styles.detailsValue}>{nights}</Text>
          </View>
          <View style={styles.detailsRow}>
            <Text style={styles.detailsLabel}>{t("Voyageurs", "Guests")}</Text>
            <Text style={styles.detailsValue}>
              {t(
                travellers(payload.numAdult, payload.numChild, "fr"),
                travellers(payload.numAdult, payload.numChild, "en"),
              )}
            </Text>
          </View>
          {payload.reference ? (
            <View style={styles.detailsRow}>
              <Text style={styles.detailsLabel}>{t("Réf. réservation", "Booking ref.")}</Text>
              {/* Une référence purement numérique vient de Beds24 ; une référence
                  saisie à la main (bon de commande, dossier client) reste telle quelle. */}
              <Text style={styles.detailsValue}>
                {/^\d+$/.test(payload.reference)
                  ? `Beds24 #${payload.reference}`
                  : payload.reference}
              </Text>
            </View>
          ) : null}
          {payload.comments ? (
            <View style={styles.commentsBox}>
              <Text style={styles.commentsLabel}>
                {t("Demandes du client", "Guest requests")}
              </Text>
              <Text style={styles.commentsText}>{payload.comments}</Text>
            </View>
          ) : null}
        </View>

        <View style={styles.table}>
          <View style={styles.tableHead}>
            <Text style={styles.colDesc}>Description</Text>
            <Text style={styles.colQty}>{t("Quantité", "Qty")}</Text>
            <Text style={styles.colUnit}>{t("Prix unitaire", "Unit price")}</Text>
            <Text style={styles.colTotal}>Total</Text>
          </View>
          <View style={styles.tableRow}>
            <Text style={styles.colDesc}>{payload.description}</Text>
            <Text style={styles.colQty}>{quantity}</Text>
            <Text style={styles.colUnit}>{formatEur(unitPrice)}</Text>
            <Text style={styles.colTotal}>{formatEur(stayAmount)}</Text>
          </View>
          {touristTax > 0 ? (
            <View style={styles.tableRow}>
              <Text style={styles.colDesc}>
                {t(
                  "Taxe de séjour (collectée pour la collectivité)",
                  "Tourist tax (collected on behalf of the local authority)",
                )}
              </Text>
              <Text style={styles.colQty}>1</Text>
              <Text style={styles.colUnit}>{formatEur(touristTax)}</Text>
              <Text style={styles.colTotal}>{formatEur(touristTax)}</Text>
            </View>
          ) : null}
        </View>
        {payload.touristTaxNote ? (
          <Text style={styles.vatNotice}>{payload.touristTaxNote}</Text>
        ) : null}

        {/* wrap={false} : sans ça le bandeau Total TTC se coupe en deux au saut de page. */}
        <View wrap={false}>
          <View style={styles.totalsRow}>
          <View style={styles.totalsBlock}>
            {partial && (
              <View style={styles.recapBlock}>
                <View style={styles.recapLine}>
                  <Text style={styles.recapLabel}>{t("Total du séjour", "Stay total")}</Text>
                  <Text>{formatEur(payload.stayTotal)}</Text>
                </View>

                {payload.kind === "acompte" ? (
                  <>
                    <View style={styles.recapLine}>
                      <Text style={styles.recapLabel}>
                        {t(
                          `Acompte${percentText} (cette facture)`,
                          `Advance payment${percentText} (this invoice)`,
                        )}
                      </Text>
                      <Text>{formatEur(payload.amount)}</Text>
                    </View>
                    <View style={styles.recapLine}>
                      <Text style={[styles.recapLabel, styles.recapStrong]}>
                        {t("Reste à régler", "Balance due")}
                      </Text>
                      <Text style={styles.recapStrong}>{formatEur(remaining)}</Text>
                    </View>
                  </>
                ) : (
                  <>
                    <View style={styles.recapLine}>
                      <Text style={styles.recapLabel}>
                        {t(
                          `Acompte facture n° ${payload.priorInvoiceNumber}${
                            payload.priorInvoiceDate
                              ? ` du ${formatDateFr(payload.priorInvoiceDate)}`
                              : ""
                          }`,
                          `Advance payment invoice no. ${payload.priorInvoiceNumber}${
                            payload.priorInvoiceDate
                              ? ` of ${formatDateFr(payload.priorInvoiceDate)}`
                              : ""
                          }`,
                        )}
                      </Text>
                      {/* Tiret ASCII : le vrai signe moins U+2212 n'a pas de glyphe en Helvetica
                          et disparaîtrait silencieusement du PDF. */}
                      <Text>-{formatEur(payload.priorInvoiceAmount)}</Text>
                    </View>
                    <View style={styles.recapLine}>
                      <Text style={[styles.recapLabel, styles.recapStrong]}>
                        {t("Solde (cette facture)", "Balance (this invoice)")}
                      </Text>
                      <Text style={styles.recapStrong}>{formatEur(payload.amount)}</Text>
                    </View>
                  </>
                )}
              </View>
            )}
            <View style={styles.totalsLine}>
              <Text>{t("Total HT", "Total excl. taxes")}</Text>
              <Text>{formatEur(stayAmount)}</Text>
            </View>
            <View style={styles.totalsLine}>
              <Text>{t("TVA (0%)", "VAT (0%)")}</Text>
              <Text>{formatEur(0)}</Text>
            </View>
            {touristTax > 0 ? (
              <View style={styles.totalsLine}>
                <Text>{t("Taxe de séjour", "Tourist tax")}</Text>
                <Text>{formatEur(touristTax)}</Text>
              </View>
            ) : null}
              <View style={styles.totalTtcLine}>
                <Text>{t("Total TTC", "Total incl. taxes")}</Text>
                <Text>{formatEur(payload.amount)}</Text>
              </View>
            </View>
          </View>

          {/* Mention de régime fiscal, jamais devinée : voir `InvoiceMentions`. */}
          <Text style={styles.vatNotice}>
            {bilingual ? `${mentions.vatNotice}\n${mentions.en.vatNotice}` : mentions.vatNotice}
          </Text>
          {/* Client professionnel : pénalités, indemnité de 40 €, escompte (L.441-9). */}
          {proTerms ? <Text style={styles.vatNotice}>{proTerms}</Text> : null}
        </View>

        {payload.paid ? (
          <View wrap={false}>
            <View style={styles.paidBox}>
              <Text style={styles.paidTitle}>✓ {t("Paiement reçu", "Payment received")}</Text>
              <View style={styles.paymentRow}>
                <Text style={styles.paymentLabel}>{t("Montant payé", "Amount paid")}</Text>
                <Text style={styles.paymentValueBold}>{formatEur(payload.amount)}</Text>
              </View>
              <View style={styles.paymentRow}>
                <Text style={styles.paymentLabel}>{t("Méthode", "Method")}</Text>
                <Text style={styles.paymentValue}>{payload.paidMethod || "Carte bancaire"}</Text>
              </View>
              <View style={styles.paymentRow}>
                <Text style={styles.paymentLabel}>{t("Date de paiement", "Payment date")}</Text>
                <Text style={styles.paymentValue}>{formatDateFr(payload.paidAt)}</Text>
              </View>
              {payload.paidReference ? (
                <View style={styles.paymentRow}>
                  <Text style={styles.paymentLabel}>{t("Référence", "Reference")}</Text>
                  <Text style={styles.paymentValueBold}>{payload.paidReference}</Text>
                </View>
              ) : null}
            </View>

            <Text style={styles.paidThanks}>
              {t("Merci de votre paiement", "Thank you for your payment")}
            </Text>
          </View>
        ) : (
          <View wrap={false}>
            <View style={styles.paymentBox}>
              <Text style={styles.paymentTitle}>
                {t("Paiement par virement bancaire", "Payment by bank transfer")}
              </Text>
              <View style={styles.paymentRow}>
                <Text style={styles.paymentLabel}>{t("Bénéficiaire", "Beneficiary")}</Text>
                <Text style={styles.paymentValue}>{issuer.legalName}</Text>
              </View>
              <View style={styles.paymentRow}>
                <Text style={styles.paymentLabel}>{t("Banque", "Bank")}</Text>
                <Text style={styles.paymentValue}>{issuer.bankName}</Text>
              </View>
              <View style={styles.paymentRow}>
                <Text style={styles.paymentLabel}>IBAN</Text>
                <Text style={styles.paymentValueBold}>{formatIban(issuer.iban)}</Text>
              </View>
              <View style={styles.paymentRow}>
                <Text style={styles.paymentLabel}>BIC / SWIFT</Text>
                <Text style={styles.paymentValueBold}>{issuer.bic}</Text>
              </View>
              <View style={styles.paymentRow}>
                <Text style={styles.paymentLabel}>
                  {t("Libellé virement", "Transfer reference")}
                </Text>
                <Text style={preview ? styles.paymentValue : styles.paymentValueBold}>
                  {preview
                    ? t("numéro attribué à la génération", "number assigned on generation")
                    : invoiceNumber}
                </Text>
              </View>
            </View>

            <Text style={styles.dueNotice}>
              {t("Paiement attendu avant le", "Payment due by")}{" "}
              {formatDateFr(payload.paymentDueDate)}
            </Text>
          </View>
        )}

        <Text style={styles.footer} fixed>
          {mentions.footerPrefix ? `${mentions.footerPrefix} — ` : ""}
          {issuerFooterName(issuer.legalName, mentions)} — {issuer.addressLine2}
          {issuer.website ? ` — ${issuer.website}` : ""} — {issuer.email}
        </Text>
      </Page>
    </Document>
  );
}

export async function renderInvoicePdf(args: {
  payload: InvoicePayload;
  issuer: InvoiceIssuerConfig;
  template: InvoiceTemplateConfig;
  invoiceNumber: string;
  issuedAt?: Date;
}): Promise<Buffer> {
  const doc = (
    <InvoiceDocument
      payload={args.payload}
      issuer={args.issuer}
      template={args.template}
      invoiceNumber={args.invoiceNumber}
      issuedAt={args.issuedAt ?? new Date()}
    />
  );
  return renderToBuffer(doc);
}
