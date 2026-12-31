// Rechnungstext auswerten (ohne KI): Empfänger, IBAN (mit Prüfziffer), BIC, Betrag, Rechnungs-Nr., Fälligkeit.
// Ergebnis "ueberweisen" nur, wenn wir wirklich überweisen müssen (keine Lastschrift, PayPal, Karte, schon bezahlt, Gutschrift …).

export type Rech = { ueberweisen: boolean; grund: string; iban?: string; bic?: string; betrag?: number; nr?: string; kunde?: string; faellig?: string; datum?: string; empf?: string };

export function ibanOk(iban: string) {
  const s = iban.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const LEN: Record<string, number> = { DE: 22, AT: 20, CH: 21, LI: 21, NL: 18, BE: 16, FR: 27, IT: 27, ES: 24, LU: 20, DK: 18, PL: 28, CZ: 24, IE: 22, GB: 22 };
  if (LEN[s.slice(0, 2)] && s.length !== LEN[s.slice(0, 2)]) return false;
  const r = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let m = 0; for (const ch of r) m = (m * 10 + +ch) % 97;
  return m === 1;
}
const num = (s: string) => { let t = s.replace(/[€\sEUR]/g, ""); if (/,\d{2}$/.test(t)) t = t.replace(/\./g, "").replace(",", "."); else if (/\.\d{2}$/.test(t)) t = t.replace(/,/g, ""); else t = t.replace(/\./g, "").replace(",", "."); const n = parseFloat(t); return Number.isFinite(n) ? n : NaN; };
const isoD = (d: string) => { const m = d.match(/(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{2,4})/); if (!m) return ""; const y = m[3].length === 2 ? "20" + m[3] : m[3]; return `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`; };
const addDays = (iso: string, n: number) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

const NICHT: [RegExp, string][] = [
  [/sepa[- ]?lastschrift|lastschrift(verfahren|einzug|mandat)?|wird (von ihrem konto )?(abgebucht|eingezogen)|buchen (den betrag )?(von ihrem konto )?ab|ziehen den betrag|per bankeinzug|mandatsreferenz|gläubiger-?id/i, "Lastschrift"],
  [/\bpaypal\b/i, "PayPal"],
  [/(bereits|schon) (bezahlt|beglichen|erhalten)|betrag (dankend )?erhalten|zahlung erhalten|ist bezahlt|vollständig bezahlt|bezahlt am|paid in full|amount paid|zahlungsstatus:?\s*bezahlt/i, "schon bezahlt"],
  [/kreditkarte|kartenzahlung|ec[- ]?karte|girocard|maestro|visa|mastercard|apple pay|google pay|sumup|bar(zahlung| bezahlt)|barverkauf|\bbar\b.*gegeben|kassenbon/i, "Karte/Bar"],
  [/gutschrift|credit note|erstattung|rückerstattung|refund/i, "Gutschrift"],
  [/pay online|stripe|will be charged|has been charged|charged to your|automatisch abgebucht|auto-?pay|payment method|zahlungsmethode:|zahlungsart:\s*(karte|kredit|paypal|lastschrift)/i, "online/Karte bezahlt"],
];

export function parseRechnung(text: string, opts: { absender?: string; eigeneIbans?: string[]; heute?: string } = {}): Rech {
  const t = text.replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ");
  const low = t.toLowerCase();
  const out: Rech = { ueberweisen: false, grund: "" };
  // IBAN(s)
  const ibans: string[] = [];
  for (const m of t.matchAll(/\b([A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?)\b/g)) { const s = m[1].replace(/\s/g, ""); if (ibanOk(s) && !ibans.includes(s)) ibans.push(s); }
  const eigen = new Set((opts.eigeneIbans || []).map((x) => x.replace(/\s/g, "").toUpperCase()));
  const fremd = ibans.filter((x) => !eigen.has(x));
  if (fremd.length) out.iban = fremd[0];
  const bic = t.match(/\b(?:BIC|SWIFT)(?:[- ]?Code)?\s*:?\s*([A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?)\b/);
  if (bic) out.bic = bic[1];
  // Betrag: beschriftete Summen, größte nehmen
  const vals: number[] = [];
  const RE_SUM = /(gesamtbetrag|rechnungsbetrag|endbetrag|zahlbetrag|zu zahlen(?:der betrag)?|zahlbar|gesamtsumme|summe brutto|brutto(?:betrag|summe)?|gesamt(?: brutto)?|total(?: amount)?|amount due|offener betrag|forderungsbetrag)\s*(?:\(?eur\)?|in eur|€)?\s*:?\s*(?:eur|€)?\s*(-?\d{1,3}(?:[.\s]?\d{3})*(?:[.,]\d{2}))/gi;
  for (const m of t.matchAll(RE_SUM)) { const n = num(m[2]); if (n > 0 && n < 100000) vals.push(n); }
  if (vals.length) out.betrag = Math.max(...vals);
  // Rechnungs-Nr., Kunden-Nr., Datum
  const nr = t.match(/(?:rechnungs?[- ]?(?:nr|nummer|no)\.?|rechnung nr\.?|rechnung\s*#|invoice (?:no\.?|number|#))\s*:?\s*([A-Z0-9][A-Z0-9\-\/_.]{1,24})/i);
  if (nr && /\d/.test(nr[1])) out.nr = nr[1].replace(/[.]$/, "");
  const kd = t.match(/(?:kunden[- ]?(?:nr|nummer)\.?|kd\.?[- ]?nr\.?|customer (?:no\.?|number))\s*:?\s*([A-Z0-9][A-Z0-9\-\/]{1,20})/i);
  if (kd) out.kunde = kd[1];
  const rd = t.match(/(?:rechnungsdatum|datum|invoice date|date)\s*:?\s*(\d{1,2}\.\s?\d{1,2}\.\s?\d{2,4})/i);
  if (rd) out.datum = isoD(rd[1]);
  // Fälligkeit
  const fd = t.match(/(?:zahlbar bis|fällig (?:am|bis)?|fälligkeit(?:sdatum)?|zahlungsziel|bitte (?:bis|überweisen sie .* bis)|due date|spätestens (?:bis )?(?:zum )?)\s*:?\s*(\d{1,2}\.\s?\d{1,2}\.\s?\d{2,4})/i);
  if (fd) out.faellig = isoD(fd[1]);
  else { const tg = t.match(/(?:innerhalb|binnen)\s+(?:von\s+)?(\d{1,3})\s+tag/i); if (tg && out.datum) out.faellig = addDays(out.datum, +tg[1]); }
  // Empfänger: Kontoinhaber, sonst Absender
  const ki = t.match(/(?:kontoinhaber(?:in)?|empfänger|zahlungsempfänger|account holder)\s*:?\s*([^\n|]{3,60})/i);
  out.empf = (ki ? ki[1] : opts.absender || "").replace(/\s{2,}/g, " ").trim().slice(0, 60);
  // Entscheidung
  for (const [re, g] of NICHT) if (re.test(low)) { out.grund = g; return out; }
  const willUeberw = /überweis|ueberweis|bankverbindung|iban|zahlbar|zahlungsziel|fällig|bitte (zahlen|begleichen)|kontoverbindung/i.test(low);
  if (!out.iban) { out.grund = ibans.length ? "nur eigene IBAN" : willUeberw ? "keine gültige IBAN" : "keine Zahlungsaufforderung"; return out; }
  if (!out.betrag) { out.grund = "kein Betrag gefunden"; return out; }
  out.ueberweisen = true; out.grund = "überweisen";
  return out;
}
