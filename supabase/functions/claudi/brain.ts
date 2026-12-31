// Claudi – eigene kleine KI ohne fremden Anbieter (Mathis 31.12.: „keine andere KI nutzen“).
// Versteht Fragen über die Firmendaten der App: Absichten erkennen (mit Tippfehler-Toleranz und Synonymen),
// Events, Personen, Zeiträume und Merkmale herausziehen, Rückfragen auf das zuletzt besprochene Event beziehen,
// und die Antwort direkt aus den Daten bauen. Dazu App-Hilfe (wo ist was) und die geführte Einführung.
// Reine Logik ohne Datenbankzugriff, damit sie lokal mit Testfragen „trainiert“ (geprüft) werden kann.

export type Data = { today: string; get: (k: string) => any; rows: { k: string; v: any }[] };
export type Run = (name: string, args: any) => Promise<string>;
export type Out = { a: string; tools: string[]; act?: string; ev?: string };

// ---------------- Grundbausteine ----------------
const WD = ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"];
const MON = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const isD = (x: unknown) => /^\d{4}-\d\d-\d\d$/.test(String(x || ""));
export const addD = (d: string, n: number) => { const t = new Date(Date.parse(d + "T12:00:00Z") + n * 864e5); return t.toISOString().slice(0, 10); };
const dm = (d: string) => (d ? d.slice(8, 10) + "." + d.slice(5, 7) + "." : "");
const dmy = (d: string) => (d ? dm(d) + d.slice(0, 4) : "");
const wdOf = (d: string) => new Date(d + "T12:00:00Z").getUTCDay();
const eur = (n: number) => new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 }).format(Math.round(n)) + " €";
const rng = (a: string, b: string) => (!a ? "" : !b || a === b ? dmy(a) : a.slice(0, 4) === b.slice(0, 4) ? `${dm(a)}–${dmy(b)}` : `${dmy(a)}–${dmy(b)}`);
const plural = (n: number, s: string, p: string) => `${n} ${n === 1 ? s : p}`;

export const fold = (s: string) => String(s || "").toLowerCase().replace(/ß/g, "ss").replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/[’'`´]/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const toks = (s: string) => fold(s).split(" ").filter(Boolean);
function dl(a: string, b: string, max = 2) { // Damerau-Levenshtein mit Abbruch
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d: number[][] = []; for (let i = 0; i <= a.length; i++) { d[i] = [i]; }
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) { let rowMin = 99; for (let j = 1; j <= b.length; j++) {
    const c = a[i - 1] === b[j - 1] ? 0 : 1; d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    rowMin = Math.min(rowMin, d[i][j]); } if (rowMin > max) return max + 1; }
  return d[a.length][b.length];
}
// passt ein Wort der Frage zu einem Stichwort? (Präfix, Tippfehler)
function wm(w: string, k: string) {
  if (w === k) return true;
  if (k.length >= 4 && w.startsWith(k)) return true;            // „bewerbungen“ ~ „bewerb“
  if (k.length >= 5 && w.length >= k.length + 3 && w.endsWith(k)) return true; // Komposita: „bewerbungsfristen“ ~ „fristen“
  if (w.length >= 5 && k.length >= 5 && k.startsWith(w) && w.length >= k.length * 0.7) return true;
  const L = Math.min(w.length, k.length); if (L < 5 || w[0] !== k[0]) return false;
  return dl(w, k, L >= 8 ? 2 : 1) <= (L >= 8 ? 2 : 1);
}
const has = (T: string[], ...keys: string[]) => keys.some((k) => { const kt = k.split(" "); return kt.length === 1 ? T.some((w) => wm(w, k)) : phr(T, kt); });
function phr(T: string[], kt: string[]) { for (let i = 0; i + kt.length <= T.length; i++) if (kt.every((k, j) => wm(T[i + j], k))) return true; return false; }

// ---------------- Daten aufbereiten ----------------
const MARKETS: Record<string, { n: string; al: string[] }> = {
  lev: { n: "Weihnachtsmarkt Leverkusen", al: ["leverkusen", "lev"] },
  man: { n: "Weihnachtsmarkt Mannheim", al: ["mannheim", "wasserturm"] },
  lin: { n: "Weihnachtsmarkt Lindau", al: ["lindau", "hafenweihnacht"] },
};
const STAT: Record<string, string> = { recherche: "noch nicht beworben – steht unter „Bewerben möglich“", zugesagt: "zugesagt", beworben: "beworben, Antwort offen", warte: "auf der Warteliste", abgesagt: "abgesagt", verzichtet: "nicht beworben (bewusst verzichtet)", idee: "Idee – noch nicht beworben", gestrichen: "gestrichen" };
const GENERIC = new Set(["festival", "fest", "open", "air", "openair", "weihnachtsmarkt", "markt", "stadtfest", "events", "event", "der", "die", "das", "und", "von", "am", "im", "in", "auf", "musik", "+"]);
const CH = /(schweiz|zuerich|zurich|winterthur|basel|bern|luzern|schaffhausen|bischofszell|st gallen|thurgau|\(ch\))/;
const AT = /(oesterreich|lustenau|bregenz|dornbirn|wien|salzburg|innsbruck|feldkirch|vorarlberg|\(at\))/;

export type Ev = { id: string; n: string; ort: string; from: string; to: string; yr: number; stat: string; est: boolean; need: number; mk: boolean; K: any; I: any; key: string[]; full: string };
export function events(D: Data): Ev[] {
  const evk = D.get("evk") || {}, evi = D.get("evinfo") || {};
  const L: Ev[] = [];
  for (const e of D.get("events")?.list || []) {
    if (!e?.id) continue; const mk = !!MARKETS[e.id];
    const n = mk ? MARKETS[e.id].n : String(e.n || e.id);
    const key = [...new Set([...toks(n).filter((w) => w.length > 2 && !GENERIC.has(w)), ...(mk ? MARKETS[e.id].al : [])])];
    L.push({ id: e.id, n, ort: String(e.ort || ""), from: isD(e.from) ? e.from : "", to: isD(e.to) ? e.to : (isD(e.from) ? e.from : ""), yr: +e.yr || (isD(e.from) ? +e.from.slice(0, 4) : 0), stat: mk ? "zugesagt" : String(e.stat || "zugesagt"), est: !!e.est, need: +e.need || 0, mk, K: evk[e.id] || {}, I: evi[e.id] || {}, key, full: fold(n) });
  }
  for (const r of D.get("bewrecherche")?.list || []) {
    if (!r?.n || r.status === "gestrichen") continue;
    const n = String(r.n); if (L.some((e) => fold(e.n) === fold(n))) continue;
    const key = [...new Set(toks(n).filter((w) => w.length > 2 && !GENERIC.has(w)).concat(toks(String(r.ort || "")).filter((w) => w.length > 3 && w !== "ch" && w !== "at")))];
    const fl = [["Termin", r.termin], ["Größe", r.groesse], ["Ablauf", r.ablauf], ["Hinweis", r.hinweis], ["Unterlagen", (r.unterlagen || []).join(", ")], ["Fristinfo", r.fristinfo]].filter((x) => x[1]).map(([k, v]) => ({ k, v }));
    L.push({ id: String(r.id || n), n, ort: String(r.ort || ""), from: "", to: "", yr: 0, stat: r.status === "beworben" ? "beworben" : "recherche", est: false, need: 0, mk: false, K: { frist: r.frist || r.fristinfo || "", weg: r.weg, web: r.link, km: r.km }, I: { felder: fl }, key, full: fold(n) });
  }
  for (const [id, m] of Object.entries(MARKETS)) if (!L.some((e) => e.id === id)) L.push({ id, n: m.n, ort: m.al[0], from: "", to: "", yr: 0, stat: "zugesagt", est: false, need: 0, mk: true, K: evk[id] || {}, I: evi[id] || {}, key: m.al, full: fold(m.n) });
  return L;
}
// Event in einem Text finden. Liefert alle Treffer mit Punkten.
export function findEvents(L: Ev[], text: string, today: string) {
  const T = toks(text), f = " " + fold(text) + " ";
  const out: { e: Ev; s: number }[] = [];
  for (const e of L) {
    let s = 0;
    if (e.full.length > 3 && f.includes(" " + e.full + " ")) s += 100;
    else if (e.full.length > 6 && f.replace(/ /g, "").includes(e.full.replace(/ /g, ""))) s += 60;
    for (const k of e.key) {
      if (k.length <= 3) { if (T.includes(k) && (k !== "lev" || true)) s += 6; continue; }
      if (T.some((w) => w === k)) s += 10 + k.length; else if (T.some((w) => wm(w, k))) s += 6 + k.length / 2;
    }
    // Ort nur als schwacher Hinweis („in Lindau“)
    const o = fold(e.ort).split(" ")[0]; if (o.length > 3 && s === 0 && T.some((w) => w === o)) s += 4;
    if (s > 0) {
      if (e.to && e.to >= today) s += 1.5;          // laufend/kommend vor Vergangenem
      if (e.stat === "abgesagt" || e.stat === "gestrichen" || e.stat === "verzichtet") s -= 1;
      out.push({ e, s });
    }
  }
  return out.sort((a, b) => b.s - a.s);
}

// ---------------- Zeit aus dem Text ----------------
function monthIn(T: string[]) { const M = ["januar", "februar", "maerz", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "dezember"]; const ab = ["jan", "feb", "mrz", "apr", "mai", "jun", "jul", "aug", "sep", "okt", "nov", "dez"];
  for (const w of T) { let i = M.findIndex((m) => wm(w, m)); if (i < 0) i = ab.indexOf(w); if (i >= 0) return i; } return -1; }
export function range(text: string, today: string): { from: string; to: string; label: string } | null {
  const T = toks(text), f = fold(text), y0 = +today.slice(0, 4);
  if (/\bheute\b/.test(f)) return { from: today, to: today, label: "heute" };
  if (/\buebermorgen\b/.test(f)) { const d = addD(today, 2); return { from: d, to: d, label: "übermorgen" }; }
  if (/\bmorgen\b/.test(f) && !/\bmorgens\b/.test(f)) { const d = addD(today, 1); return { from: d, to: d, label: "morgen" }; }
  if (/\bgestern\b/.test(f)) { const d = addD(today, -1); return { from: d, to: d, label: "gestern" }; }
  if (/naechste[nr]? woche/.test(f)) { const n = (8 - wdOf(today)) % 7 || 7; const a = addD(today, n); return { from: a, to: addD(a, 6), label: "nächste Woche" }; }
  if (/(diese[rn]? woche|die woche|meine woche|unsere woche|7 tage|woche)/.test(f)) return { from: today, to: addD(today, 6), label: "die nächsten 7 Tage" };
  if (/naechste[nrs]? monat/.test(f)) { const d = new Date(today + "T12:00:00Z"); const a = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10); const b = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).toISOString().slice(0, 10); return { from: a, to: b, label: MON[+a.slice(5, 7) - 1] }; }
  if (/(diese[rn]? monat|mein monat|30 tage|naechsten wochen|monat)/.test(f)) return { from: today, to: addD(today, 30), label: "die nächsten 30 Tage" };
  const wd = ["sonntag", "montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag"].findIndex((w) => T.includes(w));
  if (wd >= 0) { let n = (wd - wdOf(today) + 7) % 7; if (n === 0) n = 7; const d = addD(today, n); return { from: d, to: d, label: WD[wd] + " " + dm(d) }; }
  const m = text.match(/(\d{1,2})\.\s?(\d{1,2})\.(\s?(\d{2,4}))?/);
  if (m) { let y = m[4] ? +m[4] : y0; if (y < 100) y += 2000; let d = `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`; if (!m[4] && d < addD(today, -60)) d = `${y + 1}-${d.slice(5)}`; if (isD(d)) return { from: d, to: d, label: dmy(d) }; }
  const mi = monthIn(T);
  if (mi >= 0) { const ym = text.match(/20\d\d/); let y = ym ? +ym[0] : y0; if (!ym && `${y}-${String(mi + 1).padStart(2, "0")}-31` < today) y++; const a = `${y}-${String(mi + 1).padStart(2, "0")}-01`; const b = new Date(Date.UTC(y, mi + 1, 0)).toISOString().slice(0, 10); return { from: a, to: b, label: MON[mi] + " " + y }; }
  const yy = text.match(/\b(20\d\d)\b/); if (yy) return { from: `${yy[1]}-01-01`, to: `${yy[1]}-12-31`, label: yy[1] };
  if (/(sommer|saison|festivalsaison)/.test(f)) { const y = +today.slice(5, 7) >= 10 ? y0 + 1 : y0; return { from: `${y}-04-01`, to: `${y}-10-31`, label: "Sommer " + y }; }
  return null;
}
function whoIn(text: string, me: string) { const f = " " + fold(text) + " "; if (/ (beide|zusammen|uns beide|alle) /.test(f)) return "beide"; if (/ (flo|florian|flos) /.test(f)) return "Flo"; if (/ (mathis|mathi) /.test(f)) return "Mathis"; if (/ (mir|mich|ich|meine?n?) /.test(f)) return me; return ""; }

// ---------------- Plan (ToDos, Termine, Events, Fristen) ----------------
type PI = { d: string; t: string; k: string };
export function plan(D: Data, L: Ev[], from: string, to: string, who: string): PI[] {
  const out: PI[] = [], add = (d: string, t: string, k: string) => { if (d >= from && d <= to) out.push({ d, t, k }); };
  const mine = (t: any) => who === "beide" || !t.who || t.who === "beide" || t.who === who;
  for (const t of (D.get("todos")?.list || []).filter((t: any) => t && !t.done && !t.del && mine(t))) {
    if (isD(t.am)) add(t.am < D.today && !t.due ? D.today : t.am, `${t.am < D.today && !t.due ? "War geplant am " + dm(t.am) + ": " : "ToDo: "}${t.title}`, "todo");
    if (isD(t.due) && t.due !== t.am) add(t.due < D.today ? D.today : t.due, `${t.due < D.today ? "Überfällig seit " + dm(t.due) : "Spätestens"}: ${t.title}`, "todo");
  }
  for (const x of D.get("termine")?.list || []) if (isD(x.d)) add(x.d, `${x.t ? x.t + " Uhr " : ""}${x.s}${x.ort ? " (" + x.ort + ")" : ""}`, "termin");
  for (const e of L) if (e.from && e.stat === "zugesagt" && !(e.to < from || e.from > to)) { add(e.from >= from ? e.from : from, `${e.n}${e.from >= from ? " beginnt" : " läuft"}${e.est ? " (Datum geschätzt)" : ""}`, "event"); }
  for (const e of L) for (const f of e.I.fristen || []) if (!f.erledigt && isD(f.bis)) add(f.bis < D.today ? D.today : f.bis, `Frist ${e.n}: ${f.was}${f.bis < D.today ? " (überfällig)" : ""}`, "frist");
  for (const e of L) if (isD(e.K.frist) && e.stat === "idee") add(e.K.frist, `Bewerbungsfrist ${e.n}`, "frist");
  for (const r of D.get("bewrecherche")?.list || []) if (r && !["gestrichen", "beworben", "uebernommen"].includes(r.status) && isD(r.frist)) add(r.frist, `Bewerbungsfrist ${r.n}`, "frist");
  for (const z of (D.get("zahlungen")?.list || []).filter((z: any) => z && !z.del && z.status !== "bezahlt")) add(D.today, `Überweisen: ${z.empf} (${String(z.betrag).replace(".", ",")} €)`, "zahl");
  return out.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
}
const dayName = (d: string, today: string) => (d === today ? "Heute" : d === addD(today, 1) ? "Morgen" : WD[wdOf(d)] + " " + dm(d));
function planText(it: PI[], today: string, max = 12) {
  const g: Record<string, string[]> = {}; for (const x of it) (g[x.d] = g[x.d] || []).push(x.t);
  const L: string[] = []; let n = 0;
  for (const d of Object.keys(g).sort()) { if (n >= max) break; const s = g[d].slice(0, max - n); L.push(`${dayName(d, today)}: ${s.join("; ")}`); n += s.length; }
  return L.join("\n") + (it.length > max ? `\n… und ${it.length - max} weitere – alles unter Übersicht → „Meine Woche“.` : "");
}

// ---------------- Umsätze ----------------
function dayRows(D: Data, id?: string) {
  const out: { st: string; d: string; s: number; bar: number; karte: number }[] = [];
  for (const r of D.rows) if (r.k.startsWith("days:") && (!id || r.k === "days:" + id)) for (const [d, x] of Object.entries<any>(r.v || {})) if (x && isD(d)) {
    const s = x.sum != null ? +x.sum : (+x.bar || 0) + (+x.karte || 0) + (+x.gut || 0); if (s > 0) out.push({ st: r.k.slice(5), d, s, bar: +x.bar || 0, karte: +x.karte || 0 });
  }
  return out;
}


// ---------------- Kennzahlen aus der Saison (Umsatz, Stunden, Einkauf, Ware) – 31.12. ----------------
const MINLOHN: Record<string, number> = { "2026": 13.9, "2027": 14.6 };
const hm = (t: string) => { const m = /^(\d{1,2}):(\d\d)$/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : NaN; };
const fmtH = (h: number) => new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 }).format(Math.round(h * 4) / 4) + " Std.";
function hoursRows(D: Data) {
  const team = (D.get("team")?.list || []) as any[]; const nm: Record<string, string> = {}; for (const t of team) nm[t.id] = t.n;
  const out: { name: string; st: string; d: string; h: number }[] = []; const seen = new Set<string>();
  for (const r of D.rows) if (r.k.startsWith("days:")) for (const [d, x] of Object.entries<any>(r.v || {})) for (const h of (x?.hours || [])) if (h?.name && isD(d)) {
    const hh = h.h != null ? +h.h : (() => { let a = hm(h.b), b = hm(h.e); if (b < a) b += 1440; return (b - a - (+h.pa || 0)) / 60; })();
    if (hh > 0) { out.push({ name: h.name, st: r.k.slice(5), d, h: hh }); seen.add(fold(h.name) + "|" + d); }
  }
  for (const r of D.rows) if (r.k.startsWith("zeit:")) { const name = nm[r.k.slice(5)] || r.k.slice(5); for (const [d, x] of Object.entries<any>(r.v?.e || {})) if (x && isD(d) && !seen.has(fold(name) + "|" + d)) {
    let a = hm(x.b), b = hm(x.e); if (b < a) b += 1440; const hh = (b - a - (+x.pa || 0)) / 60; if (hh > 0) out.push({ name, st: x.st || "", d, h: hh }); } }
  return out;
}
function rechRows(D: Data) { const out: any[] = []; for (const r of D.rows) if (r.k.startsWith("rech:")) for (const x of (r.v?.list || [])) out.push({ ...x, st: r.k.slice(5) }); return out; }
const ART: Record<string, [string, string]> = { kaese: ["Käse", "kg"], speck: ["Speck", "kg"], schmand: ["Schmand", "l"], hefe: ["Hefe", "Würfel"], teller: ["Teller", "Stk."], servietten: ["Servietten", "Stk."], zwiebeln: ["Zwiebeln", "kg"], kartoffeln: ["Kartoffeln", "kg"], zucchini: ["Zucchini", "kg"], karotten: ["Karotten", "kg"], semola: ["Semola", "kg"], rollmehl: ["Rollmehl", "kg"], vegan: ["veganer Schmand", "l"], dill: ["Dill", "g"], knoblauch: ["Knoblauch", "g"], petersilie: ["Petersilie", "g"], handschuhe: ["Handschuhe", "Stk."], zewa: ["Zewa", "Rollen"], tomaten: ["Tomaten", "kg"], salz: ["Salz", "kg"], pfeffer: ["Pfeffer", "g"] };
function kennzahl(D: Data, raw: string, T: string[], f: string, L: Ev[], ev: Ev | null, rg: any, today: string): string | null {
  const nm = (id: string) => L.find((e) => e.id === id)?.n || id;
  const n1 = (x: number) => new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 }).format(x);
  // Personen
  const H = hoursRows(D); const names = [...new Set([...H.map((x) => x.name), ...((D.get("team")?.list || []) as any[]).filter((t) => !t.del).map((t) => t.n)])];
  const person = names.find((n) => { const p = fold(n).split(" "); return T.some((w) => w.length > 2 && (wm(w, p[0]) || (p[1] && wm(w, p[p.length - 1])))); });
  const yr = (ev?.from || rg?.from || today).slice(0, 4);
  const inR = (d: string) => (!rg || (d >= rg.from && d <= rg.to));
  // Stunden / wer hat gearbeitet / Personalkosten
  if (has(T, "stunden", "gearbeitet", "arbeitszeit", "personalkosten", "lohnkosten", "lohn", "schichten") || /wer (hat|war) .*(gearbeitet|da|dabei|im einsatz)/.test(f)) {
    let X = H.filter((x) => inR(x.d)); if (ev) X = X.filter((x) => x.st === ev.id); if (person) X = X.filter((x) => x.name === person);
    if (!X.length) return person ? `Für ${person} sind${ev ? " bei " + ev.n : ""} keine Stunden eingetragen.` : ev ? `Für ${ev.n} sind keine Mitarbeiterstunden eingetragen.` : null;
    const sum = X.reduce((a, x) => a + x.h, 0); const by: Record<string, number> = {}; for (const x of X) by[person ? nm(x.st) : x.name] = (by[person ? nm(x.st) : x.name] || 0) + x.h;
    const lohn = MINLOHN[yr] || 13.9; const cost = has(T, "personalkosten", "lohnkosten", "kosten", "lohn");
    const det = Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${fmtH(v)}`).join(", ");
    const tage = new Set(X.map((x) => x.d)).size;
    return (`${person ? person : ev ? ev.n : "Alle"}${rg ? " (" + rg.label + ")" : ""}: ${fmtH(sum)} an ${tage} Tagen` + (Object.keys(by).length > 1 || !person ? ` – ${det}` : "") + ".").replace(/\.\.$/, ".") +
      (cost ? ` Kosten geschätzt: ca. ${eur(sum * lohn)} (Mindestlohn ${n1(lohn)} €/Std., ohne Abgaben – Schätzung).` : "") +
      (ev ? " Hinweis: Eure eigenen Stunden sind nicht drin." : "");
  }
  // Einkauf / Wareneinsatz / Metro
  const artK = Object.keys(ART).find((k) => T.some((w) => wm(w, fold(ART[k][0]).split(" ").pop()!) || w === k));
  if (has(T, "wareneinsatz", "einkauf", "eingekauft", "ausgegeben", "metro", "edeka", "warenkosten", "einkaeufe") && !artK && !has(T, "offen", "offene", "ueberweisung", "ueberweisungen", "bezahlen", "zahlen")) {
    let X = rechRows(D).filter((x) => inR(x.d)); if (ev) X = X.filter((x) => x.st === ev.id); if (has(T, "metro")) X = X.filter((x) => x.store === "metro"); if (has(T, "edeka")) X = X.filter((x) => x.store === "edeka");
    if (!X.length) return `Keine Einkaufsrechnungen${ev ? " für " + ev.n : ""} in der App.`;
    const net = X.reduce((a, x) => a + (+x.net || 0), 0), br = X.reduce((a, x) => a + (+x.brutto || 0), 0), by: Record<string, number> = {}; for (const x of X) by[x.st] = (by[x.st] || 0) + (+x.net || 0);
    let t = `Einkauf${has(T, "metro") ? " bei Metro" : ""}${ev ? " " + ev.n : ""}: ${eur(net)} netto (${eur(br)} brutto) aus ${X.length} Rechnungen`;
    if (!ev && Object.keys(by).length > 1) t += " – " + Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${nm(k)} ${eur(v)}`).join(", ");
    if (ev) { const U = dayRows(D, ev.id).reduce((a, x) => a + x.s, 0); if (U > 0) t += `. Das sind ${n1(net / U * 100)} % vom Umsatz (${eur(U)})`; }
    return t + ". Nur Rechnungen, die in der App erfasst sind (Holz, Mehl usw. separat).";
  }
  // Artikel: gekauft / verbraucht
  if (artK && has(T, "verbraucht", "verbrauch", "gekauft", "eingekauft", "brauchen", "gebraucht", "wie viel", "wieviel", "menge")) {
    const [an, un] = ART[artK]; let X = rechRows(D); if (ev) X = X.filter((x) => x.st === ev.id);
    const by: Record<string, number> = {}; for (const x of X) { const v = +(x.items || {})[artK] || 0; if (v) by[x.st] = (by[x.st] || 0) + v; }
    const ids = ev ? [ev.id] : Object.keys(by); if (!ids.length) return `Für ${an} finde ich keine Einkäufe${ev ? " bei " + ev.n : ""}.`;
    return `${an}${ev ? " " + ev.n : ""}: ` + ids.map((id) => { const c = D.get("counts:" + id)?.items?.[artK]; const rest = typeof c === "number" ? c : 0; const b = by[id] || 0; const U = dayRows(D, id).reduce((a, x) => a + x.s, 0);
      return `${ev ? "" : nm(id) + " – "}gekauft ${n1(b)} ${un}${typeof c === "number" ? `, Rest bei der letzten Zählung ${n1(rest)} ${un}, also ca. ${n1(b - rest)} ${un} verbraucht` : ""}${U > 0 && b - rest > 0 ? ` (≈ ${n1((b - rest) / U * 1000)} ${un} je 1.000 € Umsatz)` : ""}`; }).join("; ") + ". Grundlage: erfasste Rechnungen + Zählung (Schätzung, Anfangsbestand nicht drin).";
  }
  // Bar / Karte
  if (has(T, "karte", "kartenzahlung", "ec", "bar", "bargeld", "sumup")) {
    let X = dayRows(D).filter((x) => inR(x.d)); if (ev) X = X.filter((x) => x.st === ev.id); if (!X.length) return null;
    const b = X.reduce((a, x) => a + x.bar, 0), k = X.reduce((a, x) => a + x.karte, 0);
    return `${ev ? ev.n : "Alle Märkte"}${rg ? " " + rg.label : ""}: bar ${eur(b)}, Karte ${eur(k)} (${n1(k / (b + k) * 100)} % Karte).`;
  }
  // Umsatz an einem Tag
  const dm1 = raw.match(/\b(\d{1,2})\.(\d{1,2})\.?(\d{2,4})?\b/);
  if (dm1 && has(T, "umsatz", "umsaetze", "eingenommen", "verkauft", "kasse", "gemacht", "lief")) {
    const y = dm1[3] ? (dm1[3].length === 2 ? "20" + dm1[3] : dm1[3]) : today.slice(0, 4); let d = `${y}-${dm1[2].padStart(2, "0")}-${dm1[1].padStart(2, "0")}`; if (!dm1[3] && d > today) d = `${+y - 1}${d.slice(4)}`;
    let X = dayRows(D).filter((x) => x.d === d); if (ev) X = X.filter((x) => x.st === ev.id);
    if (!X.length) return `Am ${dm(d)} ist${ev ? " für " + ev.n : ""} kein Umsatz eingetragen.`;
    return X.map((x) => `${nm(x.st)} am ${WD[wdOf(d)]} ${dm(d)}: ${eur(x.s)} (bar ${eur(x.bar)}, Karte ${eur(x.karte)})`).join("\n");
  }
  // Ranking / Vergleich
  if ((/(welche[rs]?|was fuer ein) .*(beste|besten|meisten|staerkste|schlechteste|lohnt|gelohnt)|am besten gelaufen|vergleich|ranking|rangliste/.test(f)) && (has(T, "markt", "maerkte", "weihnachtsmarkt", "weihnachtsmaerkte", "stand", "event", "events", "standort") || /vergleich|ranking|rangliste/.test(f))) {
    const by: Record<string, { s: number; n: number }> = {}; for (const x of dayRows(D).filter((x) => inR(x.d))) { by[x.st] = by[x.st] || { s: 0, n: 0 }; by[x.st].s += x.s; by[x.st].n++; }
    const E = Object.entries(by); if (!E.length) return null; const ein: Record<string, number> = {}; for (const x of rechRows(D)) ein[x.st] = (ein[x.st] || 0) + (+x.net || 0);
    const hrs: Record<string, number> = {}; for (const x of H) hrs[x.st] = (hrs[x.st] || 0) + x.h;
    return "Vergleich (Umsatz):\n" + E.sort((a, b) => b[1].s - a[1].s).map(([k, v], i) => `${i + 1}. ${nm(k)}: ${eur(v.s)} an ${v.n} Tagen (${eur(v.s / v.n)}/Tag)${ein[k] ? `, Einkauf ${eur(ein[k])} netto` : ""}${hrs[k] ? `, ${fmtH(hrs[k])} Personal` : ""}`).join("\n") + "\nStandmiete und Fahrtkosten fehlen hier noch – die vollständige Auswertung steht unter Zahlen.";
  }
  // Durchschnitt pro Tag (Event)
  if (ev && has(T, "durchschnitt", "schnitt", "pro tag", "je tag", "taeglich")) { const X = dayRows(D, ev.id); if (X.length) { const s = X.reduce((a, x) => a + x.s, 0); return `${ev.n}: im Schnitt ${eur(s / X.length)} pro Tag (${X.length} Tage, gesamt ${eur(s)}).`; } }
  return null;
}

// ---------------- Event-Merkmale ----------------
type Attr = { k: string; w: string[]; f?: string[] };
const ATTR: Attr[] = [
  { k: "datum", w: ["wann", "datum", "termin", "tage", "zeitraum", "welchem tag", "welchen tagen", "von wann", "bis wann", "wie lange", "dauer"] },
  { k: "ort", w: ["wo", "ort", "adresse", "gelaende", "location", "anschrift", "navi", "navigation", "stadt"] },
  { k: "status", w: ["status", "stand der dinge", "wie ist der stand", "stand bei", "neuigkeiten", "beworben", "bewerbung", "zusage", "zugesagt", "absage", "abgesagt", "antwort", "rueckmeldung", "warteliste", "sicher", "dabei", "angenommen", "bestaetigt", "fix"] },
  { k: "kontakt", w: ["kontakt", "ansprechpartner", "ansprechpartnerin", "telefon", "nummer", "handy", "mail", "email", "anrufen", "erreichen", "wer ist", "zustaendig"] },
  { k: "besucher", w: ["besucher", "gaeste", "leute", "gross", "groesse", "publikum", "zuschauer"] },
  { k: "kosten", w: ["miete", "standmiete", "kosten", "kostet", "gebuehr", "gebuehren", "pacht", "preis", "umsatzbeteiligung", "zahlen wir", "bezahlen"], f: ["miete", "gebuehr", "kosten", "pacht", "umsatzbeteiligung", "beteiligung"] },
  { k: "strom", w: ["strom", "kw", "ampere", "cee", "anschluss", "stromanschluss"], f: ["strom", "kw", "ampere", "cee", "anschluss"] },
  { k: "wasser", w: ["wasser", "abwasser", "frischwasser"], f: ["wasser"] },
  { k: "aufbau", w: ["aufbau", "aufbauen", "anreise", "anlieferung", "einfahrt", "ankommen", "anfahrt", "zufahrt"], f: ["aufbau", "anreise", "anliefer", "einfahrt", "zufahrt", "anfahrt"] },
  { k: "abbau", w: ["abbau", "abbauen", "abreise", "ausfahrt"], f: ["abbau", "abreise", "ausfahrt"] },
  { k: "zeiten", w: ["oeffnungszeiten", "verkaufszeiten", "offen", "oeffnet", "uhrzeit", "uhr"], f: ["verkauf", "oeffnung", "zeiten", "uhr"] },
  { k: "schlafen", w: ["uebernachtung", "uebernachten", "camping", "schlafen", "hotel", "zelt", "wohnmobil"], f: ["uebernacht", "camping", "schlaf", "hotel", "zelt"] },
  { k: "parken", w: ["parken", "stellplatz", "fahrzeug", "anhaenger", "auto"], f: ["park", "stellplatz", "fahrzeug", "anhaenger"] },
  { k: "personal", w: ["mitarbeiter", "personal", "leute brauchen", "wie viele leute", "helfer", "schicht", "team"] },
  { k: "umsatz", w: ["umsatz", "geld", "gemacht", "bester tag", "umsaetze", "verdient", "eingenommen", "einnahmen", "wie lief", "lief es", "gelaufen", "verkauft", "bilanz"] },
  { k: "frist", w: ["frist", "deadline", "spaetestens", "bis wann bewerben", "anmeldeschluss"] },
  { k: "km", w: ["entfernung", "weit", "km", "kilometer", "fahrzeit", "fahren"] },
  { k: "web", w: ["website", "webseite", "homepage", "link", "url", "seite"] },
  { k: "veranstalter", w: ["veranstalter", "agentur", "organisator", "gastro agentur", "wer organisiert", "wer macht"] },
  { k: "produkte", w: ["produkte", "was verkaufen", "bieten", "anbieten", "verkaufen wir", "angebot", "konzept", "standkonzept", "speisen"] },
  { k: "naechster", w: ["naechster schritt", "was muessen wir", "was ist zu tun", "todo", "naechstes", "als naechstes"] },
  { k: "verlauf", w: ["verlauf", "letzte mail", "mails", "geschrieben", "kommunikation", "historie"] },
  { k: "doku", w: ["unterlagen", "dokumente", "genehmigung", "brandschutz", "hygiene", "versicherung", "nachweis"], f: ["unterlag", "dokument", "genehmig", "brandschutz", "hygiene", "versicher", "nachweis"] },
];
export function attrsOf(T: string[]) { return ATTR.filter((a) => has(T, ...a.w)).map((a) => a.k); }
function infoLines(e: Ev) {
  const L: { k: string; v: string }[] = [];
  for (const f of e.I.felder || []) L.push({ k: String(f.k), v: String(f.v) });
  for (const f of e.I.fakten || []) L.push({ k: String(f.k), v: String(f.v) });
  if (e.I.adresse) L.push({ k: "Adresse", v: e.I.adresse });
  const K = e.K; for (const [a, b] of [["miete", "Standmiete"], ["frist", "Bewerbungsfrist"], ["weg", "Bewerbungsweg"], ["next", "Nächster Schritt"], ["memo", "Notiz"], ["org", "Veranstalter"], ["bes", "Besucher"], ["km", "Entfernung"]]) if (K[a]) L.push({ k: b, v: String(K[a]) + (a === "km" && /^\d+$/.test(String(K[a])) ? " km" : "") });
  return L;
}
const cut = (s: string, n = 220) => (s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, "") + " …" : s);
function evDate(e: Ev) {
  const fact = (e.I.felder || []).concat(e.I.fakten || []).find((f: any) => /^(termin|tage|datum)/i.test(f.k));
  if (!e.from) return fact ? `${e.n}: ${fact.v} (laut Event-Infos).` : `Für ${e.n} steht noch kein Termin fest.`;
  const past = e.to < todayG;
  return `${e.n}${e.ort ? " in " + e.ort : ""}: ${rng(e.from, e.to)}${e.est ? " – das Datum ist geschätzt (Vorjahr), noch nicht bestätigt" : ""}${past ? " (schon vorbei)" : ""}.${e.est && fact ? ` Laut Event-Infos: ${fact.v}.` : ""}`;
}
let todayG = "";
function evStatus(e: Ev) {
  const b = e.I.bew || {};
  let s = `${e.n}: ${STAT[e.stat] || e.stat}.`;
  if (b.kurz) s += " " + cut(b.kurz, 260).replace(/\.+$/, ".");
  else if (e.K.rueck) s += " " + cut(String(e.K.rueck), 200);
  if (b.offen) s += " Wir müssen noch antworten.";
  if ((b.next || e.K.next) && e.stat !== "abgesagt" && e.stat !== "verzichtet") s += ` Nächster Schritt: ${String(b.next || e.K.next).replace(/\.+$/, "")}.`;
  return s;
}
function evContact(e: Ev) {
  const C: string[] = [];
  if (e.K.kon || e.K.tel || e.K.mail) C.push([e.K.kon || e.K.org, e.K.tel, e.K.mail].filter(Boolean).join(", "));
  for (const c of e.I.kontakte || []) { const s = [c.n, c.rolle ? "(" + c.rolle + ")" : "", c.tel, c.mail].filter(Boolean).join(" "); if (s && !C.some((x) => c.mail && x.includes(c.mail))) C.push(s); }
  return C.length ? `${e.n} – Kontakt: ${C.slice(0, 3).join(" | ")}` : `Für ${e.n} ist noch kein Kontakt gespeichert.`;
}
function evOverview(e: Ev) {
  const p = [evDate(e).replace(/\.$/, ""), `Status: ${STAT[e.stat] || e.stat}`];
  if (e.I.bew?.kurz) p.push(cut(e.I.bew.kurz, 180));
  const nx = e.I.bew?.next || e.K.next; if (nx && e.stat !== "abgesagt" && e.stat !== "verzichtet") p.push("Nächster Schritt: " + nx);
  if (e.need) p.push(`Mitarbeiter: ${e.need}`);
  return p.map((x) => String(x).replace(/[.\s]+$/, "")).join(". ") + ".";
}
function evAttr(D: Data, e: Ev, k: string, T: string[]): string | null {
  const I = infoLines(e);
  const pick = (keys: string[]) => I.filter((x) => keys.some((q) => fold(x.k).includes(q) || fold(x.v).includes(q)));
  switch (k) {
    case "datum": return evDate(e);
    case "status": return evStatus(e);
    case "kontakt": return evContact(e);
    case "ort": { const a = e.I.adresse || pick(["adresse", "gelaende"]).map((x) => x.v)[0]; return `${e.n}: ${a || e.ort || "Ort noch unbekannt"}${e.K.km ? ` (ca. ${e.K.km} km von uns)` : ""}.`; }
    case "besucher": { const b = e.K.bes || pick(["besucher"]).map((x) => x.v)[0]; return b ? `${e.n}: ${b}${/besucher/i.test(String(b)) ? "" : " Besucher"}.` : `Zu den Besucherzahlen von ${e.n} habe ich nichts.`; }
    case "km": return e.K.km ? `${e.n}: ca. ${e.K.km} km von Herdwangen-Schönach.` : (pick(["entfernung"])[0] ? `${e.n}: ${pick(["entfernung"])[0].v}.` : `Die Entfernung zu ${e.n} ist nicht eingetragen.`);
    case "web": { const w = e.K.web || (e.I.web || [])[0]?.url || pick(["website"])[0]?.v; return w ? `${e.n}: ${w}` : `Für ${e.n} ist keine Website gespeichert.`; }
    case "veranstalter": { const v = pick(["veranstalter", "agentur"]).map((x) => `${x.k}: ${x.v}`); return v.length ? `${e.n} – ${v.slice(0, 2).join(" | ")}` : (e.K.org ? `${e.n}: ${e.K.org}` : `Veranstalter von ${e.n} ist nicht eingetragen.`); }
    case "produkte": { const p = e.I.bew?.produkte; return p?.length ? `Für ${e.n} angeboten: ${p.join(", ")}.` : (e.I.bew?.staende ? `${e.n}: ${e.I.bew.staende} Stände angefragt.` : null); }
    case "naechster": { const nx = e.I.bew?.next || e.K.next; return nx ? `${e.n} – nächster Schritt: ${nx}.` : null; }
    case "verlauf": { const v = (e.I.bew?.verlauf || []).slice(-3); return v.length ? `${e.n} – zuletzt: ` + v.map((x: any) => `${dm(x.d)} ${x.art === "wir" ? "wir" : x.von || "Antwort"}: ${x.kurz}`).join(" | ") : null; }
    case "personal": return e.need ? `Für ${e.n} sind ${e.need} Mitarbeiter eingeplant (ohne euch beide).` : `Für ${e.n} ist noch kein Mitarbeiterbedarf eingetragen – stell ihn auf der Event-Seite unter „Mitarbeiter gebraucht“ ein (3–5 pro Stand).`;
    case "umsatz": { const R = dayRows(D, e.id); if (!R.length) return `Für ${e.n} sind noch keine Umsätze eingetragen.`; const s = R.reduce((a, x) => a + x.s, 0), best = R.reduce((a, x) => (x.s > a.s ? x : a)); return `${e.n}: ${eur(s)} an ${R.length} Tagen, im Schnitt ${eur(s / R.length)} pro Tag. Bester Tag: ${WD[wdOf(best.d)]} ${dm(best.d)} mit ${eur(best.s)}.`; }
    case "frist": { const F = (e.I.fristen || []).filter((f: any) => !f.erledigt).map((f: any) => `${f.was} bis ${dm(f.bis)}`); if (e.K.frist) F.unshift(`Bewerbung bis ${isD(e.K.frist) ? dmy(e.K.frist) : e.K.frist}`); return F.length ? `${e.n} – Fristen: ${F.join("; ")}.` : `Für ${e.n} ist keine offene Frist eingetragen.`; }
    default: {
      const a = ATTR.find((x) => x.k === k); const keys = a?.f || a?.w || [k];
      const hit = pick(keys); return hit.length ? `${e.n} – ` + hit.slice(0, 3).map((x) => `${x.k}: ${cut(x.v, 200)}`).join(" | ") : null;
    }
  }
}

// ---------------- App-Hilfe ----------------
type Help = { w: string[]; a: string };
const HELP: Help[] = [
  { w: ["einfuehrung", "tour", "rundgang", "zeig mir die app", "erklaer mir die app", "durch die app", "wie funktioniert die app", "app erklaeren", "tutorial", "anleitung"], a: "TOUR" },
  { w: ["dateien", "onedrive", "ordner", "dokument finden", "datei"], a: "Dateien findest du unter Mehr → „Dateien“. Dort siehst du alle Ordner der GbR aus OneDrive und kannst oben suchen. Antippen öffnet die Datei in OneDrive." },
  { w: ["todo", "to do", "aufgabe", "aufgaben", "erinnerung"], a: "ToDos: Übersicht → „Heute“ oder Mehr → „ToDo“. Mit „+ Neues ToDo“ legst du eins an: „Fester Tag“ = an genau dem Tag, „Bis spätestens“ = Erinnerung 1 Monat, 1 Woche, 1 Tag vorher und am Tag. M / F / M+F legt fest, wer es macht. Oder sag mir einfach: „Erinnere mich Freitag an Holz bestellen“." },
  { w: ["woche", "monat", "wochenuebersicht", "meine woche", "kalender ansicht"], a: "Deine Woche: Übersicht → „Meine Woche“. Oben wechselst du zwischen 7 und 30 Tagen und zwischen Mathis, Flo und Alles. Drin sind ToDos, Outlook-Termine, Events und Fristen." },
  { w: ["kalender", "abonnieren", "handy kalender", "outlook"], a: "Mehr → „Kalender“ zeigt alle Events. Dort kannst du den Kalender im Handy abonnieren. Outlook-Termine kommen jeden Morgen automatisch in „Meine Woche“." },
  { w: ["vorschlag", "vorschlaege", "ideen", "optimierung"], a: "Vorschläge von Claude: Übersicht → „Vorschläge“. „Ins ToDo“ übernimmt einen Vorschlag mit einem Tipp, „Nicht nötig“ blendet ihn aus." },
  { w: ["mitteilung", "mitteilungen", "nachricht an alle", "anheften", "info an stand"], a: "Mitteilungen an die Stände: Reiter „Chat“ → oben „Mitteilungen“. Text schreiben, Stand wählen, „Anheften und senden“." },
  { w: ["chat", "nachricht schreiben", "schreiben"], a: "Reiter „Chat“ unten: Jedes Event hat einen eigenen Chat, dazu gibt es Chats mit dem Team. Das Event-Logo ist das Profilbild." },
  { w: ["benachrichtigung", "push", "benachrichtigungen", "mitteilungen einschalten", "glocke"], a: "Benachrichtigungen: Auf der Übersicht erscheint oben „Mitteilungen einschalten“ – antippen und erlauben. Falls nichts kommt: Handy-Einstellungen → Mitteilungen → Event Kitchen erlauben. Auf dem iPhone geht das nur, wenn die App über Teilen → „Zum Home-Bildschirm“ installiert ist." },
  { w: ["event anlegen", "neues event", "event hinzufuegen", "event erstellen"], a: "Neues Event: Events → „Bewerben möglich“ → Eintrag antippen → „Als Event übernehmen“. Oder auf der Saison-Seite ganz unten „Neues Event“." },
  { w: ["bewerben moeglich", "neue events", "neue maerkte", "recherche"], a: "Events → „Bewerben möglich“: Hier sammelt Claude neue Festivals und Märkte mit Frist und Bewerbungsweg. Antippen zeigt Details, „Als Event übernehmen“ legt es an." },
  { w: ["sortieren", "sortierung", "filter"], a: "Auf Events → Saison kannst du nach Datum, Größe, Frist oder A–Z sortieren. Die Zahlen oben (zugesagt, beworben …) antippen zeigt nur diese Events." },
  { w: ["logo", "profilbild", "bild aendern"], a: "Event-Logo ändern: Event öffnen → oben auf das Logo tippen → Bild wählen. Neue Events bekommen nachts automatisch das Logo ihrer Website." },
  { w: ["stand der dinge", "event chat", "fragen zum event", "event info"], a: "Auf jeder Event-Seite steht „Stand der Dinge“ (aus den Mails, von Claude gepflegt). Darunter kannst du direkt Fragen zum Event stellen. „Infos & Kontakte“ zeigt alles aus Mails und Verträgen." },
  { w: ["team", "mitarbeiter anlegen", "neuer mitarbeiter", "lege ich einen mitarbeiter", "mitarbeiter an", "zugang", "zugaenge", "mitarbeiter hinzufuegen", "lohn", "lohnabrechnung"], a: "Team: Mehr → „Team“. Dort legst du Mitarbeiter an, vergibst Zugänge, siehst Stunden, Hygiene-Nachweise und lädst Lohnabrechnungen hoch." },
  { w: ["mitarbeiterbedarf", "mitarbeiter gebraucht", "personalbedarf"], a: "Mitarbeiterbedarf: Event öffnen → „Mitarbeiter gebraucht“ mit + und – einstellen (3–5 pro Stand). Die Summe siehst du auf Events → Saison bei „Personal“." },
  { w: ["schichtplan", "schichtplaner", "schichten", "dienstplan"], a: "Schichten: Mehr → „Schichtplaner“ (Wochenplan für alle Events) oder auf der Event-Seite die Kachel „Schichtplan“." },
  { w: ["zahlen", "umsatz", "umsaetze", "gewinn", "statistik", "finanzen", "kennzahlen", "auswertung"], a: "Reiter „Zahlen“: Umsatz & Statistik, Finanzen (Gewinn, Steuern, Rücklagen), Kennzahlen (Bedarf pro Dinnele) und Entsorgt. Jede Zahl lässt sich antippen." },
  { w: ["ueberweisung", "ueberweisen", "qr", "qr code", "bezahlen", "rechnung bezahlen"], a: "Überweisungen: Übersicht → „Heute“. Dort steht jede offene Rechnung mit QR-Code – in der Banking-App scannen. Bezahlt wird nur von euch selbst." },
  { w: ["instamaterial", "fotos", "videos", "instagram"], a: "Fotos und Videos von den Events: Mehr → „Instamaterial“ (Mitarbeiter: Reiter „Instamaterial“)." },
  { w: ["bestand", "zaehlen", "inventur", "einkauf", "einkaufsliste", "vorbereitung", "tagesabschluss", "abschluss"], a: "Am Stand: Oben den Stand wählen. Dann „Bestand“ zählen, „Vorbereitung“, „Einkauf“ (Einkaufsliste) und abends „Tagesabschluss“ mit Umsatz. Fehlt der Abschluss, erinnert die App um 23 Uhr." },
  { w: ["stunden", "arbeitszeit", "zeiten eintragen", "zeiterfassung"], a: "Arbeitszeit: Mitarbeiter tragen ihre Stunden in ihrem Zugang ein. Chefs sehen sie unter Mehr → Team → Person." },
  { w: ["passwort", "anmelden", "login", "zwei faktor", "2fa", "code"], a: "Anmelden mit E-Mail und Passwort, Chefs zusätzlich mit dem 6-stelligen Code aus der Authenticator-App. Passwort ändern: Mehr → Team → dein Name → Zugang." },
  { w: ["claudi", "was kannst du", "wer bist du", "hilfe", "was kann ich fragen"], a: "HELP" },
  { w: ["zurueck", "pfeil", "navigation", "reiter"], a: "Unten sind die Reiter (Übersicht, Chat, Events, Zahlen, Mehr). Ein Tipp auf einen Reiter bringt dich immer zu seiner Startseite. Zurück geht es mit dem Pfeil oben links." },
];
const HELPTXT = "Ich bin Claudi und kenne alles, was in der App steht. Frag mich zum Beispiel:\n• „Was steht heute an?“ / „Meine Woche“ / „Flos Monat“\n• „Wann ist Summer Breeze?“ / „Kontakt Open Flair“ / „Wie ist der Stand bei Rock am Ring?“\n• „Welche Events sind zugesagt?“ / „Was ist im August los?“ / „Saisonplan 2027“\n• „Welche Fristen laufen?“ / „Wo können wir uns bewerben?“\n• „Wie viel Umsatz hatte Leverkusen?“\n• „Erinnere mich Freitag an Holz bestellen“ / „Holz bestellen ist erledigt“\n• „Wo finde ich die Dateien?“ – oder „Einführung“ für einen Rundgang durch die App.";

// ---------------- Gelerntes Wissen (Mathis 31.12.: „die KI soll immer mehr können und lernen“) ----------------
// kv „claudi_wissen“ = {list:[{id,q,a,von,ts}]}: Fragen/Fakten, die Mathis, Flo oder Claude Claudi beigebracht haben.
const STOP = new Set(["wann", "wer", "was", "wie", "wo", "ist", "sind", "der", "die", "das", "den", "dem", "ein", "eine", "einen", "und", "oder", "fuer", "mit", "bei", "von", "zum", "zur", "wir", "ich", "du", "ihr", "uns", "mir", "mich", "haben", "hat", "habe", "kann", "koennen", "soll", "sollen", "muss", "muessen", "bitte", "mal", "denn", "noch", "schon", "auch", "nicht", "kein", "keine", "unser", "unsere", "unseren", "welche", "welcher", "welches", "gibt", "es"]);
const keyw = (s: string) => toks(s).filter((w) => w.length > 2 && !STOP.has(w));
export function wissen(D: Data, text: string) {
  const L = D.get("claudi_wissen")?.list || [], T = keyw(text); if (!T.length) return null;
  let best: any = null, bs = 0;
  for (const x of L) { const K = keyw(x.q); if (!K.length) continue;
    const hit = K.filter((k) => T.some((w) => wm(w, k))).length, back = T.filter((w) => K.some((k) => wm(w, k))).length;
    const sc = (hit / K.length) * 0.6 + (back / T.length) * 0.4; if (sc > bs) { bs = sc; best = x; } }
  return best ? { x: best, s: bs } : null;
}

// ---------------- Hauptfunktion ----------------
export async function answer(D: Data, text: string, who: string, hist: { role: string; content: string }[], run: Run, role = "admin", forceEv = ""): Promise<Out> {
  todayG = D.today;
  const tools: string[] = [], today = D.today, raw = text.trim(), T = toks(raw), f = " " + fold(raw) + " ";
  const L = events(D);
  const R = (a: string, x: Partial<Out> = {}): Out => ({ a, tools, ...x });

  // Beibringen: „Wenn ich frage …, antworte …“ / „Frage: … Antwort: …“
  const mL = raw.match(/^wenn (?:ich|man|jemand|flo|mathis)(?: dich)? (?:frag(?:e|t)?|wissen will)[,:]?\s*[„"]?(.+?)[“"]?[,;:]?\s*(?:dann )?(?:sag|antworte|antwort|ist die antwort)\w*[,:]?\s*[„"]?(.+?)[“"]?\.?$/i) || raw.match(/^frage\s*:\s*(.+?)\s*antwort\s*:\s*(.+)$/i);
  if (mL && role === "admin") { tools.push(await run("wissen_lernen", { q: mL[1].trim(), a: mL[2].trim() })); return R(`Gelernt! Auf „${mL[1].trim()}“ antworte ich ab jetzt: ${mL[2].trim()}`); }
  if (role === "admin" && !/^(merk|notier|speicher|wenn |frage\s*:)/i.test(raw)) { const W = wissen(D, raw); if (W && W.s >= 0.8 && keyw(W.x.q).length >= 2) return R(W.x.a); }
  // Smalltalk
  if (/^ *(hallo|hi|hey|servus|moin|guten (morgen|tag|abend)|gruess gott|na) *$/.test(f)) return R(`Hallo ${who}! Was kann ich für dich tun? Zum Beispiel „Was steht heute an?“`);
  if (/^ *(danke|merci|super|top|perfekt|passt|ok|okay|alles klar|cool)( dir| schoen| sehr)? *$/.test(f)) return R("Gerne! 👍");
  // App-Hilfe & Einführung (auch für Mitarbeiter)
  const helpAsk = /\b(wo finde|wo ist|wo sind|wo kann ich|wo sehe|wo seh|wo steht|wo stehen|wo gibt|wo trage|wo stelle|wie kann ich|wie geht|wie funktioniert|wie mache ich|wie lege ich|wie stelle ich|wie aendere|wie trage|wie schalte|wie sehe|wie finde|wie oeffne|wie loesche|wie fuege|was bedeutet|erklaer|zeig mir|wie benutze|wie nutze|hilfe|einfuehrung|tour|rundgang|tutorial|anleitung)\b/.test(f) || /^ (wie|wo) .* (ich|man) /.test(f);
  let bestH: Help | null = null, bs = 0;
  for (const h of HELP) { const s = h.w.reduce((a, w) => a + (has(T, w) ? (w.includes(" ") ? 3 : 1) : 0), 0); if (s > bs) { bs = s; bestH = h; } }
  if (bestH && (bestH.a === "TOUR" || bestH.a === "HELP") && bs > 0 && (helpAsk || bestH.a === "HELP" || bestH.a === "TOUR") && !(bestH.a === "HELP" && T.length > 6 && !helpAsk)) {
    if (bestH.a === "TOUR") return R("Gern! Ich zeige dir die App Schritt für Schritt. Tippe unten auf „Weiter“, um zum nächsten Schritt zu kommen.", { act: "tour" });
    return R(HELPTXT);
  }
  if (bestH && helpAsk && bs > 0 && !findEvents(L, raw, today).some((x) => x.s >= 10)) return R(bestH.a);
  if (role !== "admin") {
    if (bestH && bs > 0) return R(bestH.a === "TOUR" ? "Ich starte die Einführung." : bestH.a === "HELP" ? "Frag mich, wie die App funktioniert, z. B. „Wie trage ich meine Stunden ein?“ oder „Einführung“." : bestH.a, bestH.a === "TOUR" ? { act: "tour" } : {});
    return R("Ich helfe dir mit Fragen zur App, z. B. „Wo trage ich meine Stunden ein?“ oder „Einführung“ für einen Rundgang.");
  }

  // Rechnen
  const calc = raw.replace(/,/g, ".").match(/^(?:was ist|wie viel ist|rechne|berechne)?\s*([\d.\s+\-*/()%]+?)\s*(?:von\s+([\d.]+))?\s*\??$/i);
  if (calc && /\d/.test(calc[1]) && /[+\-*/%]/.test(calc[1] + (calc[2] ? "%" : ""))) {
    try { let ex = calc[1].trim(); if (calc[2] && /%$/.test(ex)) ex = `(${ex.replace(/%$/, "")}/100)*${calc[2]}`; ex = ex.replace(/(\d+(?:\.\d+)?)%/g, "($1/100)"); if (/^[\d.\s+\-*/()]+$/.test(ex)) { const v = Function(`"use strict";return (${ex})`)(); if (Number.isFinite(v)) return R(`= ${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 }).format(v)}`); } } catch (_) { /* */ }
  }
  // Datum/Uhrzeit
  if (/(welcher tag|welches datum|der wievielte|welche kw|kalenderwoche|welche woche)/.test(f)) { const d = new Date(today + "T12:00:00Z"); const th = new Date(d); th.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7)); const kw = 1 + Math.round(((+th - +new Date(Date.UTC(th.getUTCFullYear(), 0, 4))) / 864e5 - 3 + ((new Date(Date.UTC(th.getUTCFullYear(), 0, 4)).getUTCDay() + 6) % 7)) / 7); return R(`Heute ist ${WD[wdOf(today)]}, der ${dmy(today)} (KW ${kw}).`); }

  // ToDo anlegen
  const mT = raw.match(/^(?:bitte\s+)?(?:(?:leg|lege|mach|mache|schreib|setz|setze|trag|trage)\s+(?:mir\s+|uns\s+|dem\s+flo\s+|flo\s+)?(?:bitte\s+)?(?:eine?n?\s+)?(?:neue?s?\s+)?(?:aufgabe|todo|to-do|to do|erinnerung)\s*(?:an|ein|auf)?|neue?s?\s+(?:aufgabe|todo|to-do)|(?:aufgabe|todo|to-do|erinnerung)\s*[:,-]|erinnere?\s+(?:mich|uns|flo|mathis)(?:\s+daran)?|nicht vergessen\s*[:,-]?|merk(?:e)?\s+dir\s*[:,-]?\s*(?:ich muss|wir müssen|flo muss|mathis muss))\s*[:,-]?\s*(.+)$/i);
  if (mT && mT[1] && mT[1].trim().length > 2 && !/^(merk|merke)/i.test(raw.trim()) || (mT && /ich muss|wir müssen|flo muss|mathis muss/i.test(raw))) {
    let title = mT![1].trim(), am = "", bis = "";
    const r0 = range(title, today); const isBis = /\b(bis|spätestens|spaetestens|deadline)\b/i.test(title);
    if (r0 && r0.from === r0.to) { if (isBis) bis = r0.from; else am = r0.from; }
    let w = whoIn(" " + raw + " ", who); if (/erinnere?\s+mich|mir\s/i.test(raw)) w = who; if (/\b(flo|florian)\b/i.test(raw) && !/erinnere?\s+mich/i.test(raw)) w = "Flo";
    title = title.replace(/\b(bis\s+)?(spätestens\s+)?(am\s+|ab\s+|nächsten\s+)?(übermorgen|morgen|heute|nächste woche|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)\b/gi, " ")
      .replace(/\b(bis\s+)?(spätestens\s+)?(am\s+)?\d{1,2}\.\s?\d{1,2}\.(\s?\d{2,4})?/g, " ")
      .replace(/\b(für|an)\s+(flo|mathis|beide|mich|uns)\b/gi, " ").replace(/^\s*(daran|an|dass|,|zu)\s+/i, "").replace(/\s+(zu|machen)\s*$/i, (m) => m).replace(/\s+/g, " ").replace(/[.!,]+$/, "").trim() || mT![1].trim();
    const prak = /(holz|ofen|öfen|hütte|anhänger|lager|aufräumen|putzen|reparier|tüv|werkstatt|einkauf|abholen|laden|streichen|auto|reifen|kaufen|besorgen)/i.test(title);
    tools.push(await run("aufgabe_anlegen", { titel: title.charAt(0).toUpperCase() + title.slice(1), bereich: prak ? "Praktisch" : "Büro", wer: w, am, bis }));
    return R(`Ist drin: „${title.charAt(0).toUpperCase() + title.slice(1)}“${am ? " am " + dayName(am, today).replace(/^Heute$/, "heute").replace(/^Morgen$/, "morgen") : ""}${bis ? ", spätestens " + dm(bis) : ""}${w ? " – für " + (w === "beide" ? "euch beide" : w === who ? "dich" : w) : ""}. Du findest es unter ToDo.`);
  }
  const mT2 = raw.match(/^(.+?)[,.]?\s*(?:-|–)?\s*(?:bitte\s+)?(?:mach|leg|schreib|trag)\w*\s+(?:mir\s+|uns\s+)?(?:ein(?:en)?\s+|das\s+als\s+)?(?:todo|to-do|aufgabe|erinnerung)(?:\s+(?:draus|daraus|an|ein))?\.?$/i);
  if (mT2 && mT2[1].trim().length > 3) {
    let title = mT2[1].replace(/^(wir|ich)\s+(müssen|muss|sollten|sollen|wollen)\s+/i, "").replace(/^(flo|mathis)\s+(muss|soll)\s+/i, "").trim(), am = "", bis = "";
    const r0 = range(title, today); if (r0) { if (r0.from === r0.to) am = r0.from; else bis = r0.to; }
    title = title.replace(/\b(bis\s+)?(spätestens\s+)?(am\s+|ab\s+)?(nächste woche|übermorgen|morgen|heute|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)\b/gi, " ").replace(/\s+/g, " ").trim();
    const w2 = /^(flo)\b/i.test(mT2[1]) ? "Flo" : /^(mathis)\b/i.test(mT2[1]) ? "Mathis" : /^wir\b/i.test(mT2[1]) ? "beide" : "";
    const prak = /(holz|ofen|öfen|hütte|anhänger|lager|aufräumen|putzen|reparier|tüv|werkstatt|einkauf|abholen|streichen|mehl|bestellen|kaufen|besorgen)/i.test(title);
    const T2 = title.charAt(0).toUpperCase() + title.slice(1);
    tools.push(await run("aufgabe_anlegen", { titel: T2, bereich: prak ? "Praktisch" : "Büro", wer: w2, am, bis }));
    return R(`Ist drin: „${T2}“${am ? " am " + dayName(am, today) : ""}${bis ? ", spätestens " + dm(bis) : ""}${w2 ? " – für " + (w2 === "beide" ? "euch beide" : w2) : ""}.`);
  }
  // Event-Info merken: „Merk dir: Summer Breeze Strom 32A“
  const mM = raw.match(/^(?:merk(?:e)?\s+dir|notier(?:e)?|speicher(?:e)?)\s*[:,-]?\s*(.+)$/i);
  if (mM) { const hit = findEvents(L, mM[1], today)[0]; if (hit && hit.s >= 8) { const rest = mM[1]; const a = attrsOf(toks(rest))[0]; const was = a ? (ATTR.find((x) => x.k === a)!.w[0]).replace(/^\w/, (c) => c.toUpperCase()) : "Notiz"; tools.push(await run("event_info_ergaenzen", { event_id: hit.e.id, was, info: rest })); return R(`Gespeichert bei ${hit.e.n} unter „${was}“.`, { ev: hit.e.id }); } }
  if (mM && role === "admin") { tools.push(await run("wissen_lernen", { q: mM[1].trim(), a: mM[1].trim() })); return R(`Gemerkt: „${mM[1].trim()}“. Frag mich einfach danach.`); }
  // ToDo erledigt
  const mDone = raw.match(/^(?:hak|haken|markier)\w*\s+(.+?)\s+(?:ab|als erledigt)\.?$|^(.+?)\s+(?:ist|sind|hab ich|haben wir)\s+(?:erledigt|gemacht|fertig|abgehakt)\.?$|^(?:erledigt|fertig)[:,]?\s+(.+)$/i);
  if (mDone) {
    const q = toks(mDone[1] || mDone[2] || mDone[3] || "").filter((w) => w.length > 2 && !["das", "die", "der", "todo", "aufgabe"].includes(w));
    const TL = (D.get("todos")?.list || []).filter((x: any) => !x.done && !x.del);
    const sc = TL.map((x: any) => ({ x, s: q.filter((w) => toks(x.title).some((t) => wm(t, w))).length / Math.max(1, q.length) })).sort((a: any, b: any) => b.s - a.s);
    if (sc[0] && sc[0].s >= 0.6) { tools.push(await run("aufgabe_aendern", { id: sc[0].x.id, erledigt: true })); return R(`Erledigt: „${sc[0].x.title}“. 👍`); }
    if (q.length) return R(`Ich finde kein offenes ToDo zu „${q.join(" ")}“. Sag mir den Titel etwas genauer.`);
  }
  // ToDo verschieben/zuteilen: „Steuerberater auf Freitag verschieben“, „gib Holz bestellen an Flo“
  const mMv = raw.match(/^(.+?)\s+(?:auf|zu|an)\s+(.+?)\s+(?:verschieben|verlegen|legen|geben|zuteilen|übergeben)\.?$|^(?:verschieb|verschiebe|gib|gebe|teil|teile)\s+(.+?)\s+(?:auf|an|zu)\s+(.+?)\.?$/i);
  if (mMv) {
    const what = mMv[1] || mMv[3], to = mMv[2] || mMv[4];
    const q = toks(what).filter((w) => w.length > 2 && !["das", "die", "der", "todo", "aufgabe", "mein", "meine"].includes(w));
    const TL = (D.get("todos")?.list || []).filter((x: any) => !x.done && !x.del);
    const sc = TL.map((x: any) => ({ x, s: q.filter((w) => toks(x.title).some((t) => wm(t, w))).length / Math.max(1, q.length) })).sort((a: any, b: any) => b.s - a.s);
    if (sc[0] && sc[0].s >= 0.6) {
      const w2 = whoIn(" " + to + " ", who), r2 = range(to, today); const ch: any = { id: sc[0].x.id };
      if (w2 && !r2) ch.wer = w2; if (r2) { if (sc[0].x.due && !sc[0].x.am) ch.bis = r2.from; else ch.am = r2.from; }
      if (ch.wer !== undefined || ch.am || ch.bis) { tools.push(await run("aufgabe_aendern", ch)); return R(`„${sc[0].x.title}“ ${ch.wer !== undefined ? "ist jetzt bei " + (ch.wer === "beide" ? "euch beiden" : ch.wer) : "liegt jetzt auf " + dayName(ch.am || ch.bis, today)}.`); }
    }
  }

  // Bezug auf vorheriges Event (Rückfragen)
  let hits = findEvents(L, raw, today);
  const followUp = !hits.some((h) => h.s >= 8) && (attrsOf(T).length > 0 || /\b(da|dort|dem|denen|dafuer|davon|das event|der markt|die|und)\b/.test(f)) && T.length <= 9;
  let ctxEv: Ev | null = null;
  if (followUp) for (const m of [...hist].reverse().slice(0, 6)) { const h = findEvents(L, m.content, today); if (h[0] && h[0].s >= 8) { ctxEv = h[0].e; break; } }
  if (forceEv && !hits.some((h) => h.s >= 10)) ctxEv = L.find((x) => x.id === forceEv) || null;

  const at = attrsOf(T);
  const evNoun = has(T, "events", "event", "festival", "festivals", "maerkte", "markt", "weihnachtsmaerkte", "veranstaltungen", "zusagen", "absagen", "bewerbungen", "saison", "saisonplan", "mitarbeiter", "personal");
  const listWords = has(T, "welche", "alle", "liste", "uebersicht", "zeig", "zeige", "nenn", "saisonplan", "saison", "events", "festivals", "maerkte") || (has(T, "wie viele", "wieviele", "anzahl") && evNoun);

  // Globale Fragen (nur wenn kein bestimmtes Event gemeint ist)
  const rg = range(raw, today);
  { const evK = hits[0] && hits[0].s >= 8 ? hits[0].e : ctxEv; const k = kennzahl(D, raw, T, f, L, evK, rg, today); if (k) return R(k, evK ? { ev: evK.id } : {}); }
  const w = /\b(flo|flos|florian)\b/.test(f) ? "Flo" : /\b(mathis)\b/.test(f) ? "Mathis" : /\b(wir|uns|alles|beide|gesamt|alle)\b/.test(f) ? "beide" : who;
  const strongEv = !!(hits[0] && hits[0].s >= 10);
  const taskVerb = /^ (bitte )?(schreib|entwirf|recherchier|such|finde|pruef|check|beantworte|antworte|frag|kontaktier|bewirb|schick|organisier|kuemmer)\w*/.test(f) && raw.length > 12;
  if (taskVerb) { tools.push(await run("auftrag_an_claude", { auftrag: raw })); return R("Das gebe ich an Claude weiter (Mails, Dateien, Recherche). Die Antwort kommt beim nächsten Lauf hier in der App – ohne eure Freigabe wird nichts verschickt."); }
  if (!strongEv && !ctxEv) {
  if (has(T, "frist", "fristen", "deadline", "deadlines", "ablaufen", "laeuft ab")) {
    const it = plan(D, L, today, addD(today, rg && rg.to > today ? Math.max(30, Math.round((Date.parse(rg.to) - Date.parse(today)) / 864e5)) : 90), "beide").filter((x) => x.k === "frist");
    return R(it.length ? "Fristen:\n" + planText(it, today, 12) : "In den nächsten 90 Tagen läuft keine Frist ab.");
  }
  if (has(T, "ueberweis", "ueberweisung", "ueberweisungen", "zahlung", "zahlungen", "bezahlen", "offene rechnung", "offene rechnungen")) {
    const Z = (D.get("zahlungen")?.list || []).filter((z: any) => z && !z.del && z.status !== "bezahlt");
    return R(Z.length ? "Offen zum Überweisen: " + Z.map((z: any) => `${z.empf} ${String(z.betrag).replace(".", ",")} €${z.faellig ? " (fällig " + dm(z.faellig) + ")" : ""}`).join("; ") + ". QR-Codes unter Übersicht → „Heute“." : "Gerade ist nichts zu überweisen.");
  }
  if (has(T, "bewerben", "bewerbungsmoeglichkeit", "neue events", "neue maerkte", "neue festivals", "recherche") && !/beworben/.test(f)) {
    const RL = (D.get("bewrecherche")?.list || []).filter((r: any) => r && !["gestrichen", "beworben", "uebernommen"].includes(r.status)).sort((a: any, b: any) => ((a.frist || "9") < (b.frist || "9") ? -1 : 1));
    const idee = L.filter((e) => e.stat === "idee");
    return R((RL.length ? "Bewerben möglich: " + RL.slice(0, 8).map((r: any) => `${r.n}${r.ort ? " (" + r.ort + ")" : ""}${r.frist ? " – Frist " + dm(r.frist) : r.fristinfo ? " – " + r.fristinfo : ""}`).join("; ") + "." : "In der Recherche-Liste steht gerade nichts Neues.") + (idee.length ? ` Angelegt, aber noch nicht beworben: ${idee.slice(0, 8).map((x) => x.n).join(", ")}.` : "") + " Alles unter Events → „Bewerben möglich“.");
  }
  if (has(T, "naechste event", "naechstes event", "naechsten event", "was kommt als naechstes", "naechster markt", "naechstes festival")) {
    const E = L.filter((x) => x.from && x.to >= today && x.stat === "zugesagt").sort((a, b) => (a.from < b.from ? -1 : 1));
    return R(E[0] ? `Nächstes Event: ${E[0].n}${E[0].ort ? " in " + E[0].ort : ""}, ${rng(E[0].from, E[0].to)}${E[0].est ? " (geschätzt)" : ""}${E[0].from <= today ? " – läuft gerade" : ` – in ${Math.round((Date.parse(E[0].from) - Date.parse(today)) / 864e5)} Tagen`}.` : "Gerade ist kein zugesagtes Event geplant.");
  }
  if (has(T, "vorschlag", "vorschlaege", "idee von claude", "optimierung", "verbessern")) {
    const V = (D.get("vorschlaege")?.list || []).filter((v: any) => v && !v.done && !v.no && v.status !== "nein" && v.status !== "ja");
    return R(V.length ? "Vorschläge von Claude:\n" + V.slice(0, 6).map((v: any) => `• ${v.t || v.title}${v.w ? " – " + cut(String(v.w), 120) : ""}`).join("\n") + "\nÜbernehmen: Übersicht → „Vorschläge“ → „Ins ToDo“." : "Gerade gibt es keine offenen Vorschläge.");
  }
  if (has(T, "claude gemacht", "was hat claude", "meldungen", "neuigkeiten", "was gibt es neues", "was ist neu", "news")) {
    const C = (D.get("claude_log")?.list || []).slice(0, 5);
    return R(C.length ? "Zuletzt:\n" + C.map((c: any) => `• ${String(c.ts || "").slice(8, 10)}.${String(c.ts || "").slice(5, 7)}. ${cut(String(c.text || ""), 140)}`).join("\n") : "Noch keine Meldungen.");
  }
  if (has(T, "umsatz", "umsaetze", "eingenommen", "verdient", "einnahmen", "bester tag", "kasse")) {
    const Rw = dayRows(D); if (!Rw.length) return R("Es sind noch keine Umsätze eingetragen.");
    let rg2 = rg; if (rg2 && rg2.from > today) rg2 = { from: (+rg2.from.slice(0, 4) - 1) + rg2.from.slice(4), to: (+rg2.to.slice(0, 4) - 1) + rg2.to.slice(4), label: rg2.label.replace(/\d{4}/, (y) => String(+y - 1)) };
    let X = Rw; if (rg2) X = Rw.filter((x) => x.d >= rg2!.from && x.d <= rg2!.to);
    if (!X.length) return R(`Für ${rg2?.label} sind keine Umsätze eingetragen.`);
    const sum = X.reduce((a, x) => a + x.s, 0), by: Record<string, number> = {}; for (const x of X) by[x.st] = (by[x.st] || 0) + x.s;
    const best = X.reduce((a, x) => (x.s > a.s ? x : a)); const nm = (id: string) => L.find((e) => e.id === id)?.n || id;
    return R(`Umsatz${rg2 ? " " + rg2.label : " gesamt"}: ${eur(sum)}` + (Object.keys(by).length > 1 ? " – " + Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${nm(k)} ${eur(v)}`).join(", ") : "") + `. Bester Tag: ${nm(best.st)} am ${dm(best.d)} mit ${eur(best.s)}.`);
  }
  if (has(T, "todo", "todos", "to dos", "aufgaben", "aufgabe", "zu tun", "erledigen") || /(was ist|was sind|was muss|was muessen).*(offen|erledigen)|offene? (sachen|punkte)/.test(f)) {
    const TL = (D.get("todos")?.list || []).filter((x: any) => !x.done && !x.del && (w === "beide" || !x.who || x.who === "beide" || x.who === w));
    const over = TL.filter((x: any) => (x.due && x.due < today) || (!x.due && x.am && x.am < today));
    return R(TL.length ? `${plural(TL.length, "offenes ToDo", "offene ToDos")}${w !== "beide" ? " für " + (w === who ? "dich" : w) : ""}${over.length ? ", davon " + over.length + " überfällig" : ""}:\n` + TL.sort((a: any, b: any) => ((a.due || a.am || "9") < (b.due || b.am || "9") ? -1 : 1)).slice(0, 10).map((x: any) => `• ${x.title}${x.am ? " (am " + dm(x.am) + ")" : ""}${x.due ? " (bis " + dm(x.due) + ")" : ""}${x.who ? " – " + x.who : ""}`).join("\n") + (TL.length > 10 ? `\n… und ${TL.length - 10} weitere.` : "") : "Keine offenen ToDos. 🎉");
  }
  }
  // Listen & Auswertungen über alle Events
  const stWant = /nicht beworben|noch nicht beworben|\bideen?\b/.test(f) ? "idee" : has(T, "zugesagt", "zusagen", "fix", "bestaetigt") ? "zugesagt" : /warteliste/.test(f) ? "warte" : has(T, "abgesagt", "absagen", "absage") ? "abgesagt" : (/beworben|bewerbungen laufen|ausstehend|warten wir|antwort offen|auf antwort|(stehen|steht|laufen|offen).*bewerbungen|bewerbungen.*(stehen|laufen|offen|stand)/.test(f)) ? "beworben" : "";
  const overlapAsk = has(T, "ueberschneid", "ueberschneiden", "gleichzeitig", "parallel", "kollision") || (has(T, "reichen", "reicht") && has(T, "staende", "stand"));
  const longRange = !!(rg && (Date.parse(rg.to) - Date.parse(rg.from)) / 864e5 >= 27 && !has(T, "termin", "termine", "todo", "todos", "aufgaben", "frist", "fristen"));
  const explicitList = has(T, "welche", "welchen", "alle", "liste", "saisonplan") || overlapAsk;
  if ((listWords || stWant || overlapAsk || longRange) && (!(strongEv || ctxEv) || explicitList)) {
    const inCH = has(T, "schweiz", "ch"), inAT = has(T, "oesterreich", "at");
    const mkAsk = has(T, "weihnachtsmarkt", "weihnachtsmaerkte", "maerkte", "markt");
    let E = L.filter((e) => e.stat !== "recherche" && !e.mk);
    if (mkAsk) E = L.filter((e) => e.mk || (/weihnacht/i.test(e.n) && e.stat !== "recherche"));
    if (stWant) E = E.filter((e) => e.stat === stWant);
    else if (!has(T, "alle")) E = E.filter((e) => e.stat !== "abgesagt" && e.stat !== "gestrichen" && e.stat !== "verzichtet");
    if (rg && !/(heute|morgen|gestern)/.test(rg.label)) E = E.filter((e) => e.from && !(e.to < rg.from || e.from > rg.to));
    else if (!has(T, "alle", "vergangen", "letzte") && !mkAsk) { const y = +today.slice(5, 7) >= 10 ? +today.slice(0, 4) + 1 : +today.slice(0, 4); if (!stWant || has(T, "saison", "saisonplan")) E = E.filter((e) => !e.from || e.to >= today || e.yr >= y); else E = E.filter((e) => !e.to || e.to >= today); }
    if (inCH) E = E.filter((e) => CH.test(fold(e.ort + " " + e.n)));
    if (inAT) E = E.filter((e) => AT.test(fold(e.ort + " " + e.n)));
    E.sort((a, b) => (a.from || "9999") < (b.from || "9999") ? -1 : (a.from || "9999") > (b.from || "9999") ? 1 : a.n.localeCompare(b.n));
    // Personalbedarf
    if (has(T, "mitarbeiter", "personal", "leute", "helfer")) {
      const Z = E.filter((e) => e.stat === "zugesagt" || stWant); const sum = Z.reduce((a, e) => a + e.need, 0); const ohne = Z.filter((e) => !e.need);
      return R(`Mitarbeiterbedarf${rg ? " " + rg.label : ""}: ${sum} Personen für ${plural(Z.length, "Event", "Events")}` + (Z.filter((e) => e.need).length ? " – " + Z.filter((e) => e.need).map((e) => `${e.n} ${e.need}`).join(", ") : "") + (ohne.length ? `. Noch ohne Angabe: ${ohne.slice(0, 6).map((e) => e.n).join(", ")}.` : "."));
    }
    // Überschneidungen
    if (overlapAsk) {
      const Z = E.filter((e) => e.from && (e.stat === "zugesagt" || e.stat === "beworben" || e.stat === "warte"));
      const days: Record<string, Ev[]> = {}; for (const e of Z) for (let d = e.from; d <= e.to; d = addD(d, 1)) (days[d] = days[d] || []).push(e);
      const crit = Object.entries(days).filter(([, v]) => v.length >= 2).sort();
      if (!crit.length) return R("Keine Überschneidungen – an keinem Tag sind zwei Events gleichzeitig.");
      const over3 = crit.filter(([, v]) => v.filter((e) => e.stat === "zugesagt").length > 3);
      const grp: string[] = []; let last = ""; for (const [d, v] of crit) { const key = v.map((e) => e.n).join(" + "); if (key !== last) grp.push(`${dm(d)}: ${v.map((e) => e.n + (e.stat !== "zugesagt" ? " (" + (e.stat === "warte" ? "Warteliste" : "beworben") + ")" : "")).join(" + ")}`); last = key; }
      return R(`Gleichzeitig (zugesagt, beworben oder Warteliste):\n${grp.slice(0, 10).join("\n")}${over3.length ? `\n⚠️ An ${over3.length} Tagen mehr als 3 zugesagte Events – ihr habt nur 3 Stände.` : "\nMit 3 Ständen passt das, solange nicht mehr als 3 gleichzeitig zugesagt sind."}`);
    }
    // Zählen
    if (has(T, "wie viele", "wieviele", "anzahl")) {
      const c: Record<string, number> = {}; for (const e of E) c[e.stat] = (c[e.stat] || 0) + 1;
      if (stWant) return R(`${plural(E.length, "Event", "Events")} ${STAT[stWant].split(",")[0]}${rg ? " " + rg.label : ""}${E.length ? ": " + E.map((e) => e.n).join(", ") : ""}.`);
      return R(`${plural(E.length, "Event", "Events")}${rg ? " " + rg.label : ""}: ` + Object.entries(c).map(([k, v]) => `${v} ${STAT[k]?.split(",")[0] || k}`).join(", ") + ".");
    }
    if (!E.length) return R(`Da finde ich keine Events${stWant ? " mit Status „" + STAT[stWant].split(",")[0] + "“" : ""}${rg ? " " + rg.label : ""}.`);
    // Saisonplan nach Monaten
    if (has(T, "saisonplan", "saison", "jahresplan", "nach monaten") || (rg && +rg.to.slice(5, 7) - +rg.from.slice(5, 7) > 2)) {
      const g: Record<string, string[]> = {}; const no: string[] = [];
      for (const e of E) { if (!e.from) { no.push(e.n); continue; } const k = e.from.slice(0, 7); (g[k] = g[k] || []).push(`${e.n} ${dm(e.from)}${e.est ? "*" : ""} (${e.stat === "zugesagt" ? "✓" : e.stat === "beworben" ? "beworben" : e.stat === "warte" ? "Warteliste" : e.stat === "idee" ? "Idee" : e.stat})`); }
      const out = Object.keys(g).sort().map((k) => `${MON[+k.slice(5, 7) - 1]}: ${g[k].join(", ")}`);
      const z = E.filter((e) => e.stat === "zugesagt").length;
      return R(`Saisonplan${rg ? " " + rg.label : ""} – ${z} zugesagt, ${E.length - z} weitere:\n${out.join("\n")}${no.length ? `\nOhne Datum: ${no.join(", ")}` : ""}${E.some((e) => e.est) ? "\n* Datum geschätzt" : ""}`);
    }
    const lines = E.slice(0, 14).map((e) => `• ${e.n}${e.from ? " – " + rng(e.from, e.to) + (e.est ? "*" : "") : ""}${stWant ? "" : " (" + (STAT[e.stat] || e.stat).split(",")[0] + ")"}`);
    return R(`${stWant ? STAT[stWant].split(",")[0].replace(/^\w/, (c) => c.toUpperCase()) : "Events"}${rg ? " " + rg.label : ""} (${E.length}):\n${lines.join("\n")}${E.length > 14 ? `\n… und ${E.length - 14} weitere (Events → Saison).` : ""}${E.some((e) => e.est) ? "\n* Datum geschätzt" : ""}`);
  }

  // Ein bestimmtes Event
  let e: Ev | null = hits[0] && hits[0].s >= 6 ? hits[0].e : ctxEv;
  if (e && hits.length > 1 && hits[1].s === hits[0].s && hits[0].s < 100) {
    const tied = hits.filter((h) => h.s === hits[0].s).map((h) => h.e);
    if (tied.length > 1 && !at.length) return R(`Meinst du ${tied.slice(0, 4).map((x) => x.n).join(" oder ")}?`);
  }
  if (e) {
    const parts: string[] = [];
    const want = at.includes("frist") ? at.filter((k) => k !== "datum") : at;
    for (const k of want.slice(0, 3)) { const s = evAttr(D, e, k, T); if (s && !parts.includes(s)) parts.push(s); }
    if (!parts.length && want.length) {
      // Stichwortsuche in allen Infos des Events
      const I = infoLines(e); const q = T.filter((w) => w.length > 3 && !e!.key.includes(w));
      const hit = I.map((x) => ({ x, s: q.filter((w) => toks(x.k + " " + x.v).some((t) => wm(t, w))).length })).filter((y) => y.s > 0).sort((a, b) => b.s - a.s).slice(0, 3);
      if (hit.length) parts.push(`${e.n} – ` + hit.map((y) => `${y.x.k}: ${cut(y.x.v)}`).join(" | "));
      else { const LB: Record<string, string> = { kosten: "Standmiete/Kosten", strom: "Strom", wasser: "Wasser", aufbau: "Aufbau/Anreise", abbau: "Abbau", zeiten: "Öffnungszeiten", schlafen: "Übernachtung", parken: "Stellplätze", doku: "Unterlagen", produkte: "Angebot", naechster: "nächsten Schritt", verlauf: "Verlauf" }; parts.push(`Zu ${want.map((k) => LB[k] || k).join(" / ")} habe ich bei ${e.n} nichts gespeichert. Wenn du es weißt, sag „Merk dir: ${e.n} …“.`); }
    }
    if (!parts.length) {
      const I = infoLines(e); const q = T.filter((w) => w.length > 3 && !e!.key.some((k) => wm(w, k)) && !["infos", "info", "alles", "erzaehl", "event", "ueber", "sag", "wissen", "weisst"].includes(w));
      const hit = q.length ? I.map((x) => ({ x, s: q.filter((w) => toks(x.k + " " + x.v).some((t) => wm(t, w))).length })).filter((y) => y.s > 0).sort((a, b) => b.s - a.s).slice(0, 3) : [];
      parts.push(hit.length ? `${e.n} – ` + hit.map((y) => `${y.x.k}: ${cut(y.x.v)}`).join(" | ") : evOverview(e));
    }
    return R(parts.join("\n"), { ev: e.id });
  }

  if (rg || has(T, "termin", "termine", "plan", "ansteht", "steht an", "was steht", "was ist los", "was liegt an", "was gibt es", "was haben wir", "was hab ich", "was muss ich", "programm", "tagesplan")) {
    const r = rg || { from: today, to: today, label: "heute" };
    const it = plan(D, L, r.from, r.to, w);
    const br = r.from === today && r.to === today ? D.get("brief:" + today) : null;
    if (!it.length && br) { const x = [...(br.termine || []), ...(br.buero || []), ...(br.praktisch || [])]; if (x.length) return R(`Heute: ${x.slice(0, 8).join("; ")}`); }
    return R(it.length ? planText(it, today, r.from === r.to ? 10 : 14) : `${r.label.replace(/^\w/, (c) => c.toUpperCase())} steht nichts an${w !== "beide" && w !== who ? " für " + w : ""}. 🎉`);
  }

  // App-Hilfe auch ohne „wo/wie“
  if (bestH && bs > 0 && bestH.a !== "HELP" && bestH.a !== "TOUR") return R(bestH.a);
  { const W = wissen(D, raw); if (W && W.s >= 0.5) return R(W.x.a); }
  if (raw.length > 6) { tools.push(await run("frage_offen", { q: raw })); return R(`Das weiß ich noch nicht – ich habe mir die Frage gemerkt, Claude bringt mir die Antwort bei. Frag mich solange z. B. „Wann ist Summer Breeze?“, „Meine Woche“, „Wo finde ich die Dateien?“.`); }
  return R(`Das habe ich nicht verstanden. ${raw.length > 40 ? "Versuch es kürzer, z. B." : "Frag mich z. B."} „Wann ist Summer Breeze?“, „Welche Events sind zugesagt?“, „Meine Woche“ oder „Wo finde ich die Dateien?“. Wenn Claude etwas erledigen soll, fang mit „Such …“, „Schreib …“ oder „Prüf …“ an.`);
}

// ======================================================================
// Claudi für Mitarbeiter (Mathis 31.12.): nur Einsatz-Infos zu den eigenen Events
// (Ort, Zeiten, Aufbau, Anreise, Parken, Übernachtung, wer arbeitet mit, eigene Schichten, was mitnehmen),
// App-Hilfe, Verbesserungsvorschläge und Fragen/fehlende Unterlagen an Mathis & Flo. KEINE Zahlen, Mieten, Verträge.
// ======================================================================
const MA_OK = /aufbau|abbau|anfahrt|anliefer|einfahrt|zufahrt|park|fahrzeug|öffnungszeit|oeffnungszeit|verkaufszeit|übernacht|uebernacht|bändchen|baendchen|check-in|personal|müll|muell|standplatz|strom|wasser|termin|auflagen|mitbring|mitnehm|kleidung|sonst|ablauf|anreise|camping|duschen|essen|verpflegung/i;
const MA_NO = /miete|abrechnung|bezahl|kasse|steuer|angebot|vertrag|einkauf|umsatz|preis|gebühr|gebuehr|kosten|rechnung|beteiligung/i;
export async function answerMa(D: Data & { me: { name: string; uid: string; evs: string[]; mine?: string[] } }, text: string, hist: { role: string; content: string }[], run: Run): Promise<Out> {
  todayG = D.today;
  const tools: string[] = [], today = D.today, raw = text.trim(), T = toks(raw), f = " " + fold(raw) + " ";
  const R = (a: string, x: Partial<Out> = {}): Out => ({ a, tools, ...x });
  const first = String(D.me.name || "").split(" ")[0] || "du";
  const L = events(D).filter((e) => D.me.evs.includes(e.id));
  // Smalltalk
  if (/^ *(hallo|hi|hey|servus|moin|guten (morgen|tag|abend)|gruess gott|na) *$/.test(f)) return R(`Hallo ${first}! Frag mich zu deinem Einsatz – z. B. „Wo ist das Festival?“, „Wann muss ich da sein?“ oder „Wer arbeitet noch mit?“`);
  if (/^ *(danke|merci|super|top|perfekt|passt|ok|okay|alles klar|cool)( dir| schoen| sehr)? *$/.test(f)) return R("Gerne! 👍");
  // Einführung
  if (/\b(einfuehrung|tour|rundgang|tutorial)\b/.test(f)) return R("Gern! Ich zeige dir die App Schritt für Schritt.", { act: "tour" });
  // Verbesserungsvorschlag
  if (/\b(vorschlag|verbesserungsvorschlag|idee|verbesser\w*|waere (cool|gut|schoen|praktisch|super)|faend\w* (es )?(gut|cool)|wuensch\w*|koennte man|feature|app (sollte|soll|koennte))\b/.test(f) && raw.length > 12) {
    tools.push(await run("vorschlag_senden", { text: raw }));
    return R(`Danke, ${first}! Ich habe deinen Vorschlag an Mathis und Flo geschickt. Du bekommst eine Mitteilung, sobald sie entschieden haben.`);
  }
  // Fehlende Unterlagen / Frage an die Chefs
  const unterl = /\b(unterlage\w*|dokument\w*|vertrag|arbeitsvertrag|lohnabrechnung\w*|gehaltsabrechnung\w*|abrechnung|bescheinigung\w*|nachweis\w*|gesundheitszeugnis|belehrung|formular\w*|sozialversicherung\w*|steuer-?id|fehlt mir|fehlen mir|fehlt noch|nicht bekommen|nicht erhalten)\b/.test(f);
  const anChef = /\b(frag\w* (mathis|flo|florian|die chefs|den chef)|an (mathis|flo|florian|die chefs|den chef)|sag (mathis|flo|florian)|weiterleiten|nachricht an)\b/.test(f);
  if ((unterl || anChef) && raw.length > 8) {
    tools.push(await run("frage_an_chef", { text: raw, art: unterl ? "unterlagen" : "frage" }));
    return R(unterl ? "Ich habe Mathis und Flo Bescheid gegeben, dass dir etwas fehlt. Sie kümmern sich darum und melden sich bei dir." : "Ist weitergeleitet – Mathis und Flo melden sich bei dir.");
  }
  // App-Hilfe
  const helpAsk = /\b(wo finde|wo ist (der|die|das) (knopf|button|seite|bereich)|wo kann ich|wo sehe|wo trage|wie kann ich|wie geht|wie funktioniert|wie mache ich|wie trage|wie schalte|wie lade|was bedeutet|hilfe|app)\b/.test(f);
  let bestH: Help | null = null, bs = 0;
  for (const h of HELP) { const s = h.w.reduce((a, w) => a + (has(T, w) ? (w.includes(" ") ? 3 : 1) : 0), 0); if (s > bs) { bs = s; bestH = h; } }
  if (/stunde|arbeitszeit/.test(f) && /(wie|wo|eintrag|trage)/.test(f)) return R("Deine Stunden trägst du in deinem Event ein: auf der Startseite dein Event antippen → „Arbeitszeit“ → Beginn, Ende und Pause eintragen → Speichern. Vergessen? Du kannst auch den Vortag nachtragen.");
  if (/mitteilung|benachrichtig|push/.test(f) && /(wie|wo|aus|an|kommen)/.test(f)) return R("Mitteilungen schaltest du beim ersten Öffnen der App ein. Falls keine kommen: iPhone-Einstellungen → Mitteilungen → Event Kitchen → „Mitteilungen erlauben“.");
  if (MA_NO.test(f) || /\b(gewinn|verdienen wir|einnahmen|lohn der anderen|was verdient)\b/.test(f)) return R("Zahlen, Kosten und Verträge sehen nur Mathis und Flo. Bei Fragen zu deinem eigenen Lohn oder deinen Unterlagen schreib einfach z. B. „Mir fehlt meine Lohnabrechnung“ – ich gebe es weiter.");
  if (helpAsk && bestH && bs > 0 && bestH.a !== "TOUR" && bestH.a !== "HELP" && !/\b(festival|markt|event|stand)\b/.test(f)) return R(bestH.a);
  // Event bestimmen
  const mine = D.me.mine || D.me.evs;
  if (/\b(bewerb\w*|wo kann ich (mit)?machen|welche events (gibt|sind)|wo werden leute gesucht|mitarbeiter gesucht|freie plaetze|wo kann ich arbeiten)\b/.test(f)) return R(L.length ? `Du kannst dich für diese Events bewerben (${L.length}):\n` + L.filter((e) => !mine.includes(e.id)).sort((a, b) => ((a.from || "9") < (b.from || "9") ? -1 : 1)).slice(0, 15).map((e) => `• ${e.n}${e.from ? " – " + rng(e.from, e.to) + (e.est ? " (ca.)" : "") : ""}${e.ort ? " (" + e.ort + ")" : ""}${e.stat && e.stat !== "zugesagt" ? " – noch unsicher" : ""}`).join("\n") + "\nZum Bewerben auf der Startseite „Mitarbeiter gesucht“ antippen, Event wählen, „Jetzt bewerben“ – du bewirbst dich immer fürs ganze Event." : "Gerade sind keine Events ausgeschrieben. Du bekommst eine Mitteilung, sobald es neue gibt.");
  if (!L.length) return R("Gerade sind noch keine Events für dich da. Sobald Events ausgeschrieben sind, siehst du sie auf der Startseite unter „Mitarbeiter gesucht“. Fragen zur App beantworte ich dir gern.");
  let hit = findEvents(L, raw, today)[0]; let ev: Ev | null = hit && hit.s >= 8 ? hit.e : null;
  if (!ev) for (const m of [...hist].reverse().slice(0, 6)) { const h = findEvents(L, m.content, today)[0]; if (h && h.s >= 8) { ev = h.e; break; } }
  if (!ev) { const nx = L.filter((e) => e.to && e.to >= today).sort((a, b) => (a.from < b.from ? -1 : 1)); const mine = nx.find((e) => ((D.get("schicht:" + e.id)?.l || []) as any[]).some((x) => fold(x.n || "") === fold(D.me.name))); ev = mine || nx[0] || L[0]; }
  const I = D.get("evinfo")?.[ev.id] || {};
  const F = ((I.felder || []) as any[]).filter((x) => x && MA_OK.test(x.k) && !MA_NO.test(x.k));
  const fx = (re: RegExp) => F.filter((x) => re.test(x.k)).map((x) => `${x.k}: ${x.v}`);
  const nm = ev.n, team = (D.get("schicht:" + ev.id)?.l || []) as any[];
  const firstN = (n: string) => String(n || "").split(" ")[0];
  // Eigene Schichten
  if (/\b(meine schicht\w*|wann arbeite ich|wann bin ich|wann muss ich|wann soll ich|mein dienst|wann hab ich|arbeite ich)\b/.test(f)) {
    const me = team.filter((x) => fold(x.n || "") === fold(D.me.name) || firstN(x.n) === first).filter((x) => !x.d || x.d >= today).sort((a, b) => (a.d < b.d ? -1 : 1));
    const t0 = fx(/aufbau|anreise|öffnungszeit|oeffnungszeit|verkaufszeit/);
    return R(me.length ? `Deine Schichten bei ${nm}:\n` + me.slice(0, 10).map((x) => `• ${WD[wdOf(x.d)]} ${dm(x.d)}${x.b ? " " + x.b + (x.e ? "–" + x.e : "") : ""}${x.r ? " (" + x.r + ")" : ""}`).join("\n") + (t0.length ? "\n" + t0.join("\n") : "") : `Für ${nm} ist für dich noch keine Schicht eingetragen.${t0.length ? "\n" + t0.join("\n") : ""} Bei Fragen sag „Frag Mathis, wann ich arbeite“.`, { ev: ev.id });
  }
  // Wer kommt mit
  if (/\b(wer (kommt|ist|arbeitet|faehrt|macht)|wer noch|mit wem|kollegen|team)\b/.test(f)) {
    const fut = team.filter((x) => !x.d || x.d >= today), names = [...new Set(fut.map((x) => firstN(x.n)).filter((n) => n && n !== first))];
    const by: Record<string, string[]> = {}; for (const x of fut) if (x.d && firstN(x.n) !== first) (by[x.d] = by[x.d] || []).push(firstN(x.n));
    return R(names.length ? `Bei ${nm} sind dabei: ${names.join(", ")}.` + (Object.keys(by).length ? "\n" + Object.keys(by).sort().slice(0, 7).map((d) => `• ${WD[wdOf(d)]} ${dm(d)}: ${[...new Set(by[d])].join(", ")}`).join("\n") : "") : `Für ${nm} ist der Schichtplan noch nicht fertig. Mathis oder Flo tragen ihn bald ein.`, { ev: ev.id });
  }
  // Mitnehmen
  if (/\b(mitnehm\w*|mitbring\w*|einpack\w*|packliste|anziehen|kleidung|klamotten|schuhe)\b/.test(f)) {
    const x = fx(/mitbring|mitnehm|kleidung|bändchen|baendchen|personal/);
    const W = wissenMa(D, raw);
    if (x.length || W) return R(`${nm}:\n${[...(W ? [W] : []), ...x].join("\n")}`, { ev: ev.id });
    tools.push(await run("frage_an_chef", { text: `Was muss ich zu ${nm} mitnehmen? (${raw})`, art: "frage" }));
    return R(`Für ${nm} steht noch keine Mitbring-Liste in der App. Ich habe Mathis und Flo gefragt – du bekommst die Antwort hier. Grundsätzlich gut: bequeme, geschlossene Schuhe, wetterfeste dunkle Kleidung, Haargummi/Mütze, Ausweis und Handy-Ladekabel.`, { ev: ev.id });
  }
  // Ort / Adresse
  if (/\b(wo|adresse|ort|gelaende|anfahrt|navi|wie komme|hinkommen|anreise|weg)\b/.test(f) && !/\b(parken|park)\b/.test(f)) {
    const a = I.adresse || ev.ort || ""; const x = fx(/anfahrt|anreise|einfahrt|zufahrt|standplatz/);
    return R(`${nm}${a ? ": " + a : ""}${ev.from ? ` (${rng(ev.from, ev.to)})` : ""}.${a ? `\nNavi: https://maps.apple.com/?q=${encodeURIComponent(a)}` : ""}${x.length ? "\n" + x.join("\n") : ""}`, { ev: ev.id });
  }
  const pick: [RegExp, RegExp, string][] = [
    [/\b(verkaufszeit\w*|oeffnungszeit\w*|offen|oeffnet|wie lange|bis wann|uhrzeit|zeiten)\b/, /öffnungszeit|oeffnungszeit|verkaufszeit/, "Verkaufszeiten"],
    [/\b(aufbau|aufbauen|ankommen|da sein|anliefer\w*)\b/, /aufbau|anliefer|anreise/, "Aufbau"],
    [/\b(abbau|abbauen|fertig)\b/, /abbau/, "Abbau"],
    [/\b(park\w*|auto|fahrzeug|stellplatz)\b/, /park|fahrzeug|stellplatz|einfahrt/, "Parken"],
    [/\b(schlafen|uebernacht\w*|hotel|zelt|camping|unterkunft|duschen)\b/, /übernacht|uebernacht|camping/, "Übernachtung"],
    [/\b(baendchen|check-?in|einlass|ausweis)\b/, /bändchen|baendchen|check-in|personal/, "Bändchen / Check-in"],
    [/\b(muell|abfall)\b/, /müll|muell/, "Müll"],
    [/\b(strom|wasser)\b/, /strom|wasser/, "Strom / Wasser"]];
  for (const [q, k, lab] of pick) if (q.test(f)) { const x = fx(k); if (x.length) return R(`${nm} – ${lab}:\n${x.join("\n")}`, { ev: ev.id }); const W = wissenMa(D, raw); if (W) return R(W, { ev: ev.id }); tools.push(await run("frage_an_chef", { text: `${nm}: ${raw}`, art: "frage" })); return R(`Zu „${lab}“ bei ${nm} steht noch nichts in der App. Ich habe Mathis und Flo gefragt – die Antwort kommt hier.`, { ev: ev.id }); }
  if (/\b(wann|datum|termin|tage)\b/.test(f)) return R(`${nm}: ${ev.from ? rng(ev.from, ev.to) : "Termin steht noch nicht fest"}${ev.ort ? " in " + ev.ort : ""}.`, { ev: ev.id });
  if (/\b(welche events|meine events|wo arbeite ich|naechstes event|naechster einsatz)\b/.test(f)) return R((mine.length ? "Deine Events:\n" : "Du bist noch nirgends fest eingeteilt. Diese Events suchen Leute:\n") + (mine.length ? L.filter((e) => mine.includes(e.id)) : L).sort((a, b) => ((a.from || "9") < (b.from || "9") ? -1 : 1)).map((e) => `• ${e.n}${e.from ? " – " + rng(e.from, e.to) : ""}${e.ort ? " (" + e.ort + ")" : ""}`).join("\n"));
  { const W = wissenMa(D, raw); if (W) return R(W); }
  if (raw.length > 8) { tools.push(await run("frage_an_chef", { text: raw, art: "frage" })); return R("Das weiß ich leider nicht. Ich habe deine Frage an Mathis und Flo weitergegeben – du bekommst die Antwort als Mitteilung. Frag mich gern z. B. „Wo ist das Festival?“, „Wann muss ich da sein?“, „Wer arbeitet noch mit?“"); }
  return R("Frag mich z. B. „Wo ist das Festival?“, „Wie sind die Verkaufszeiten?“, „Wer arbeitet noch mit?“, „Was muss ich mitnehmen?“ – oder schick mir einen Verbesserungsvorschlag für die App.");
}
function wissenMa(D: Data, raw: string) { const W = wissen({ ...D, get: (k: string) => k === "claudi_wissen" ? { list: (D.get("claudi_wissen")?.list || []).filter((x: any) => x.ma) } : D.get(k) } as any, raw); return W && W.s >= 0.6 ? W.x.a : ""; }
