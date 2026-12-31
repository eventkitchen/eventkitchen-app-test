// Event Kitchen V2 (Testprojekt): Morgen-Push und Rechnungs-Ablage ohne Claude, ohne Mac.
// Aufruf per pg_cron mit Header x-cron.
// mode "morgen"     (5 und 6 Uhr UTC, läuft nur wenn es in Berlin 7 Uhr ist; "force":true zum Testen):
//    EINE Meldung an die Chef-Geräte, nur was HEUTE zu tun ist. Ist nichts zu tun, kommt keine Meldung.
//    Ganzer Text zusätzlich in kv "brief:<datum>" (für die Ansicht in der App).
// mode "rechnungen" (stündlich): neue Mails mit PDF-Rechnung im Postfach info@ → PDF nach OneDrive
//    "Event Kitchen GbR/Buchhaltung/Rechnungen/Rechnungen rein/<JJJJ-MM Monat>". Keine Meldung, nur Eintrag
//    in kv "rechnung_log" (erscheint im nächsten Morgen-Push). Nur lesen und ablegen: nichts senden, nichts löschen.
// Microsoft-Zugang (nur Leserechte + Dateien) über Secrets MS_TENANT, MS_CLIENT, MS_SECRET, MS_USER.
// Fehlen sie, läuft der Morgen-Push nur mit den App-Daten.
let webpush: any; // wird von index.ts übergeben (npm-Paket)

const BASE = Deno.env.get("SUPABASE_URL")!;
const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json" };
const MARKETS: Record<string, string> = { lev: "Leverkusen", man: "Mannheim", lin: "Lindau" };
const MON = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const RE_RECHNUNG = /rechnung|invoice|beleg|gutschrift|abrechnung|quittung|receipt|police|beitrag/i;
const TODO_LIST = "Event Kitchen GbR ToDo";

async function q(path: string, init: RequestInit = {}) {
  const r = await fetch(`${BASE}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const kvGet = async (k: string) => ((await q(`kv?select=v&k=eq.${encodeURIComponent(k)}`)) as any[])[0]?.v;
const kvSet = (k: string, v: unknown) =>
  q("kv?on_conflict=k", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify([{ k, st: "chef", v }]) });
const ymd = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(d);
const hm = (d: Date) => new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" }).format(d);
const berlinHour = () => +(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" }).format(new Date()));

// ---------- Microsoft Graph (App-Zugang, nur wenn eingerichtet) ----------
const MS = { tenant: Deno.env.get("MS_TENANT"), client: Deno.env.get("MS_CLIENT"), secret: Deno.env.get("MS_SECRET"), user: Deno.env.get("MS_USER") || "info@eventkitchen.net" };
let msTok: string | null = null;
async function graph(path: string, init: RequestInit = {}): Promise<any> {
  if (!MS.tenant || !MS.client || !MS.secret) return null;
  if (!msTok) {
    const r = await fetch(`https://login.microsoftonline.com/${MS.tenant}/oauth2/v2.0/token`, {
      method: "POST",
      body: new URLSearchParams({ client_id: MS.client, client_secret: MS.secret, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }),
    });
    if (!r.ok) throw new Error("ms-token " + r.status + " " + (await r.text()).slice(0, 200));
    msTok = (await r.json()).access_token;
  }
  const r = await fetch(path.startsWith("http") ? path : `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MS.user)}${path}`, {
    ...init, headers: { Authorization: `Bearer ${msTok}`, Prefer: 'outlook.timezone="Europe/Berlin"', ...(init.headers || {}) },
  });
  if (!r.ok) throw new Error("graph " + path.slice(0, 60) + " " + r.status + " " + (await r.text()).slice(0, 200));
  return r.status === 204 ? null : r.json();
}
const msOn = () => !!(MS.tenant && MS.client && MS.secret);

// ---------- Microsoft To Do spiegeln (nur lesen) → kv "mstodo" ----------
async function syncToDo() {
  if (!msOn()) return null;
  const lists = await graph(`/todo/lists?$select=id,displayName`);
  const l = (lists?.value || []).find((x: any) => x.displayName === TODO_LIST);
  if (!l) return null;
  const out: any[] = [];
  let url: string | null = `/todo/lists/${l.id}/tasks?$filter=status ne 'completed'&$select=title,dueDateTime,importance,categories&$top=100`;
  while (url && out.length < 400) {
    const t: any = await graph(url);
    for (const x of t?.value || []) out.push({ title: x.title, area: (x.categories || []).includes("Praktisch") ? "Praktisch" : "Büro", due: x.dueDateTime?.dateTime?.slice(0, 10) || "", imp: x.importance === "high" ? 1 : 0 });
    url = t?.["@odata.nextLink"] || null;
  }
  await kvSet("mstodo", { ts: new Date().toISOString(), list: out });
  return out;
}

// ---------- Rechnungen ablegen ----------
async function rechnungen() {
  if (!msOn()) return { skipped: "kein Microsoft-Zugang" };
  const st = (await kvGet("rechnung_state")) || { since: new Date(Date.now() - 2 * 864e5).toISOString(), done: [] as string[] };
  const done = new Set<string>(st.done || []);
  const since = st.since;
  const now = new Date().toISOString();
  const res = await graph(`/mailFolders/inbox/messages?$filter=hasAttachments eq true and receivedDateTime ge ${since}&$select=id,subject,receivedDateTime,from&$top=50&$orderby=receivedDateTime asc`);
  const log: any[] = (await kvGet("rechnung_log")) || [];
  let saved = 0;
  for (const m of res?.value || []) {
    if (done.has(m.id)) continue;
    const att = await graph(`/messages/${m.id}/attachments?$select=id,name,contentType,size`);
    const pdfs = (att?.value || []).filter((a: any) => /pdf/i.test(a.contentType || "") || /\.pdf$/i.test(a.name || ""));
    const isInvoice = RE_RECHNUNG.test(m.subject || "") || pdfs.some((a: any) => RE_RECHNUNG.test(a.name || ""));
    if (isInvoice) {
      const d = new Date(m.receivedDateTime), day = ymd(d), [y, mo] = day.split("-");
      const folder = `Event Kitchen GbR/Buchhaltung/Rechnungen/Rechnungen rein/${y}-${mo} ${MON[+mo - 1]}`;
      const sender = (m.from?.emailAddress?.name || m.from?.emailAddress?.address || "Absender").replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 40);
      for (const a of pdfs) {
        if (a.size > 3.5e6) { log.unshift({ ts: now, day, sender, file: a.name, err: "zu groß, bitte von Hand ablegen" }); continue; }
        const full = await graph(`/messages/${m.id}/attachments/${a.id}`);
        const name = `${day}_${sender}_${(a.name || "Rechnung.pdf").replace(/[^\p{L}\p{N} ._-]/gu, "")}`.replace(/\s+/g, " ");
        const bytes = Uint8Array.from(atob(full.contentBytes), (c) => c.charCodeAt(0));
        const path = encodeURIComponent(folder + "/" + name).replace(/%2F/g, "/");
        await graph(`/drive/root:/${path}:/content?@microsoft.graph.conflictBehavior=rename`, { method: "PUT", body: bytes, headers: { "Content-Type": "application/pdf" } });
        log.unshift({ ts: now, day, sender, file: name, folder: `${y}-${mo} ${MON[+mo - 1]}` });
        saved++;
      }
    }
    done.add(m.id);
  }
  await kvSet("rechnung_log", log.slice(0, 200));
  await kvSet("rechnung_state", { since: now, done: [...done].slice(-300) });
  return { checked: res?.value?.length || 0, saved };
}

// ---------- Morgen-Push ----------
async function morgen(force: boolean, nopush = false) {
  if (!force && berlinHour() !== 7) return { skipped: "nicht 7 Uhr" };
  const now = new Date(), today = ymd(now), yesterday = ymd(new Date(now.getTime() - 864e5));
  const tomorrow = ymd(new Date(now.getTime() + 864e5));
  if (!force && (await kvGet("brief:" + today))?.sent) return { skipped: "schon gesendet" };
  const termine: string[] = [], buero: string[] = [], praktisch: string[] = [], hinweise: string[] = [], err: string[] = [];
  // Ziel beim Antippen in der App je Zeile (k = Art, id = Event/Aufgabe …)
  const refs: Record<string, any> = {};
  const R = (arr: string[], text: string, ref?: any) => { arr.push(text); if (ref) refs[text] = ref; };

  // App: Events/Märkte
  const head = (await q(`kv?select=k,v&k=in.(cfg,events,todos,evk,claude_log,zahlungen,evinfo)`)) as { k: string; v: any }[];
  const evk: Record<string, any> = head.find((x) => x.k === "evk")?.v || {};
  const inDays = (n: number) => ymd(new Date(now.getTime() + n * 864e5));
  const isMon = new Date(today + "T12:00:00Z").getUTCDay() === 1;
  const cfg = head.find((x) => x.k === "cfg")?.v || {};
  const evList: any[] = head.find((x) => x.k === "events")?.v?.list || [];
  const NAMES: Record<string, string> = { ...MARKETS }, plan: Record<string, any> = { ...(cfg.plan || {}) };
  for (const e of evList) {
    if (!e?.id) continue;
    NAMES[e.id] = MARKETS[e.id] || String(e.n || "Event");
    // Termine/Personal nur für feste Märkte und zugesagte Events (nicht für beworben/offen/abgesagt)
    if (e.from && (!e.stat || e.stat === "zugesagt")) plan[e.id] = { from: e.from, to: e.to || e.from, closed: e.closed || [], off: e.off || [] };
  }
  // Datum minus n Monate (Monatsende wird gekappt, z. B. 31.03. − 1 Monat = 28./29.02.)
  const minusMonths = (d: string, n: number) => {
    const [y, m, dd] = d.split("-").map(Number), t = new Date(Date.UTC(y, m - 1 - n, 1));
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    return t.getUTCFullYear() + "-" + String(t.getUTCMonth() + 1).padStart(2, "0") + "-" + String(Math.min(dd, last)).padStart(2, "0");
  };
  const minusDays = (d: string, n: number) => new Date(new Date(d + "T12:00:00Z").getTime() - n * 864e5).toISOString().slice(0, 10);
  const dm = (d: string) => d.slice(8, 10) + "." + d.slice(5, 7) + ".";
  // Bewerbungsfristen (Bewerbungsblatt kv „evk“): Erinnerung 2 Monate, 1 Monat, 2 Wochen, 1 Woche vorher – nur wenn noch nicht beworben (Mathis 30.12.)
  for (const id of Object.keys(evk)) {
    const k = evk[id] || {}, fr = /^\d{4}-\d\d-\d\d$/.test(k.frist || "") ? k.frist : "";
    const est = evList.find((e) => e?.id === id)?.stat;
    if (!fr || k.sent || est === "abgesagt" || est === "zugesagt") continue;
    const nm = NAMES[id] || evList.find((e) => e?.id === id)?.n || id;
    const when = minusMonths(fr, 2) === today ? "in 2 Monaten" : minusMonths(fr, 1) === today ? "in 1 Monat" : minusDays(fr, 14) === today ? "in 2 Wochen" : minusDays(fr, 7) === today ? "in 1 Woche" : "";
    if (when) R(buero, `Bewerbung ${nm}: Frist ${when} (${dm(fr)})${k.weg ? " – " + k.weg : ""}`, { k: "bew", id });
  }
  const wd = (d: string) => new Date(d + "T12:00:00Z").getUTCDay();
  const openOn = (st: string, d: string) => { const p = plan[st]; return p && d >= p.from && d <= p.to && !(p.closed || []).includes(wd(d)) && !(p.off || []).includes(d); };
  for (const st of Object.keys(plan)) {
    const p = plan[st];
    if (p.from === today) R(termine, `${NAMES[st] || st}: erster Tag`, { k: "ev", id: st });
    else if (p.to === today) R(termine, `${NAMES[st] || st}: letzter Tag, Abbau`, { k: "ev", id: st });
  }
  const dayKeys = Object.keys(plan).filter((st) => openOn(st, yesterday)).map((st) => "days:" + st);
  if (dayKeys.length) {
    const rows = (await q(`kv?select=k,v&k=in.(${dayKeys.join(",")})`)) as any[];
    for (const k of dayKeys) if (!(rows.find((r) => r.k === k)?.v || {})[yesterday]) R(buero, `Abschluss gestern fehlt: ${NAMES[k.slice(5)]}`, { k: "abs", id: k.slice(5) });
  }
  // App-Schichten heute (Anzahl)
  const sch = (await q("kv?select=k,v&k=like.schicht:*")) as any[];
  let nSch = 0, schEv = "";
  for (const d of sch) { const n = (d.v?.l || []).filter((s: any) => s.d === today).length; nSch += n; if (n && !schEv) schEv = d.k.slice(8); }
  if (nSch) R(termine, `${nSch} Schicht${nSch > 1 ? "en" : ""} eingeteilt`, { k: "sch", id: schEv });
  // Personal planen: 1 Monat und 3 Wochen vor Eventstart (Mathis 30.12.)
  for (const st of Object.keys(plan)) {
    const f = plan[st].from;
    if (!f || f <= today) continue;
    if (minusMonths(f, 1) === today) R(buero, `Personal planen: ${NAMES[st] || st} startet in 1 Monat (${dm(f)})`, { k: "pers", id: st });
    else if (minusDays(f, 21) === today) R(buero, `Personal planen: ${NAMES[st] || st} startet in 3 Wochen (${dm(f)})`, { k: "pers", id: st });
  }
  // Saison-Personalplanung: letzter Montag im Januar (Sommersaison, Mathis 30.12.) und erster Montag im September (Wintersaison)
  {
    const [, mo, dd] = today.split("-").map(Number);
    if (isMon && dd >= 25 && mo === 1) R(buero, "Personal für die Sommersaison planen: ehemalige Mitarbeiter anschreiben, Verfügbarkeiten abfragen", { k: "team" });
    if (isMon && dd <= 7 && mo === 9) R(buero, "Personal für die Wintersaison (Weihnachtsmärkte) planen: ehemalige Mitarbeiter anschreiben, Verfügbarkeiten abfragen", { k: "team" });
  }
  // Wochenbericht montags: Umsatz Vorwoche + Fristen der nächsten 14 Tage
  if (isMon) {
    const from = inDays(-7), keys = Object.keys(plan).map((st) => "days:" + st);
    let sum = 0;
    if (keys.length) for (const r of (await q(`kv?select=k,v&k=in.(${keys.join(",")})`)) as any[]) for (const [d, x] of Object.entries(r.v || {})) {
      if (d >= from && d < today && x) sum += (x as any).sum != null ? +(x as any).sum : (+(x as any).bar || 0) + (+(x as any).karte || 0) + (+(x as any).gut || 0);
    }
    if (sum > 0) R(hinweise, `Vorwoche: ${Math.round(sum).toLocaleString("de-DE")} € Umsatz`, { k: "zahlen" });
    const fr = Object.keys(evk).filter((id) => { const k = evk[id] || {}; const est = evList.find((e) => e?.id === id)?.stat; return !k.sent && est !== "abgesagt" && est !== "zugesagt" && k.frist >= today && k.frist <= inDays(14); });
    if (fr.length) R(hinweise, "Fristen bald: " + fr.map((id) => (NAMES[id] || evList.find((e) => e?.id === id)?.n || id) + " " + evk[id].frist.slice(8, 10) + "." + evk[id].frist.slice(5, 7) + ".").join(", "), { k: "bewlist" });
  }
  // Offene Überweisungen (kv "zahlungen", Mathis 30.12.): jeden Morgen erinnern, bis „Erledigt – überwiesen“ getippt ist
  for (const z of (head.find((x) => x.k === "zahlungen")?.v?.list || [])) if (z && !z.del && z.status !== "bezahlt") R(buero, `Überweisen: ${z.empf} – ${(+z.betrag || 0).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €` + (z.faellig && z.faellig <= today ? " (fällig)" : ""), { k: "zahl", id: z.id });
  // Fristen aus Veranstalter-Mails (evinfo[id].fristen, Mathis 30.12.): 7, 3 und 1 Tag vorher, am Tag selbst und täglich wenn überfällig
  {
    const ei: Record<string, any> = head.find((x) => x.k === "evinfo")?.v || {};
    for (const id of Object.keys(ei)) {
      const est = evList.find((e) => e?.id === id)?.stat;
      if (est === "abgesagt") continue;
      for (const f of ei[id]?.fristen || []) {
        if (!f || f.erledigt || !/^\d{4}-\d\d-\d\d$/.test(f.bis || "")) continue;
        const d = Math.round((new Date(f.bis + "T12:00:00Z").getTime() - new Date(today + "T12:00:00Z").getTime()) / 864e5);
        if (![7, 3, 1, 0].includes(d) && d >= 0) continue;
        const wann = d < 0 ? "überfällig seit " + dm(f.bis) : d === 0 ? "heute" : d === 1 ? "morgen" : "bis " + dm(f.bis);
        R(buero, `Frist: ${NAMES[id] || id} – ${String(f.was).slice(0, 90)} (${wann})`, { k: "frist", id });
      }
    }
  }
  // Meldungen der geplanten Claude-Aufgaben mit Handlungsbedarf (kv "claude_log", letzte 24 h)
  // (31.12.) Claude-Meldungen mit Handlungsbedarf werden von der Funktion „aufgaben“ als ToDo angelegt und erscheinen dort – hier nicht doppelt
  if (false) for (const c of (head.find((x) => x.k === "claude_log")?.v?.list || [])) if (c?.todo && c.ts > new Date(now.getTime() - 864e5).toISOString()) R(buero, "Claude: " + String(c.text).slice(0, 120), { k: "claude", ts: c.ts, task: c.task || "", text: String(c.text) });
  const personal: { who: string; area: string; line: string; ref?: any }[] = [];
  const appTitles = new Set<string>((head.find((x) => x.k === "todos")?.v?.list || []).filter((t: any) => !t.del).map((t: any) => String(t.title).trim().toLowerCase()));
  // App-Aufgaben (kv "todos", kommt mit A1)
  // ToDo (Mathis 31.12.): „am“ = fester Tag → an dem Tag; „bis“ (due) = spätestens → 30, 7, 1 Tag vorher, am letzten Tag und danach täglich als überfällig
  const tdDiff = (d: string) => Math.round((Date.parse(d + "T12:00:00Z") - Date.parse(today + "T12:00:00Z")) / 864e5);
  const tdDm = (d: string) => d.slice(8, 10) + "." + d.slice(5, 7) + ".";
  for (const t of head.find((x) => x.k === "todos")?.v?.list || []) {
    if (!t || t.done || t.del) continue;
    const am = /^\d{4}-\d\d-\d\d$/.test(t.am || "") ? t.am : "", bis = /^\d{4}-\d\d-\d\d$/.test(t.due || "") ? t.due : "";
    let line = "";
    if (am === today) line = t.title + (bis && bis > today ? ` (spätestens ${tdDm(bis)})` : "");
    else if (bis) {
      const d = tdDiff(bis);
      if (d < 0) line = t.title + " (überfällig seit " + tdDm(bis) + ")";
      else if (d === 0) line = t.title + " (heute letzter Tag)";
      else if (d === 1) line = t.title + " (bis morgen)";
      else if (d <= 7 || d === 14 || d === 30 || (t.imp && d <= 21)) line = t.title + ` (bis ${tdDm(bis)}, noch ${d} Tage)`; // Mathis 31.12.: die letzte Woche täglich, damit nichts durchrutscht
    } else if (am && am < today) line = t.title + " (war am " + tdDm(am) + " geplant)";
    if (line) personal.push({ who: t.who || "beide", area: t.area, line, ref: { k: "todo", id: t.id } });
  }

  // Microsoft: Kalender, To Do, Mails
  if (msOn()) {
    try {
      const cal = await graph(`/calendarView?startDateTime=${today}T00:00:00&endDateTime=${today}T23:59:59&$select=subject,start,isAllDay&$orderby=start/dateTime&$top=20`);
      for (const e of cal?.value || []) R(termine, (e.isAllDay ? "" : e.start.dateTime.slice(11, 16) + " ") + e.subject, { k: "cal" });
      // nächste 31 Tage für „Meine Woche / Mein Monat“ (kv "termine", nur Chefs) – nur Betreff, Zeit, Ort
      try {
        const end = ymd(new Date(now.getTime() + 31 * 864e5));
        const c2 = await graph(`/calendarView?startDateTime=${today}T00:00:00&endDateTime=${end}T23:59:59&$select=subject,start,end,isAllDay,location,categories&$orderby=start/dateTime&$top=150`);
        const list = (c2?.value || []).filter((e: any) => !/privat/i.test((e.categories || []).join(" "))).map((e: any) => ({ d: String(e.start?.dateTime || "").slice(0, 10), t: e.isAllDay ? "" : String(e.start?.dateTime || "").slice(11, 16), bis: String(e.end?.dateTime || "").slice(0, 10), s: String(e.subject || "").slice(0, 120), ort: String(e.location?.displayName || "").slice(0, 80), ganz: !!e.isAllDay }));
        await kvSet("termine", { ts: new Date().toISOString(), list });
      } catch (e) { console.error("termine", e); }
    } catch (e) { err.push("Kalender"); console.error(e); }
    try {
      for (const x of (await syncToDo()) || []) {
        if (!x.due || x.due > today) continue; // nur fällig heute oder überfällig
        if (appTitles.has(String(x.title).trim().toLowerCase())) continue; // steht schon in der App-Liste
        personal.push({ who: "beide", area: x.area, line: x.title + (x.due < today ? " (überfällig)" : ""), ref: { k: "ms", text: x.title } });
      }
    } catch (e) { err.push("To Do"); console.error(e); }
    try {
      const since = new Date(now.getTime() - 15 * 36e5).toISOString();
      const m = await graph(`/mailFolders/inbox/messages?$filter=isRead eq false and receivedDateTime ge ${since}&$select=from,subject,importance&$top=30`);
      const v = (m?.value || []).filter((x: any) => !/newsletter|no-?reply|noreply|news@|marketing/i.test(x.from?.emailAddress?.address || ""));
      if (v.length) R(hinweise, `${v.length} neue Mail${v.length > 1 ? "s" : ""}: ` + v.slice(0, 3).map((x: any) => x.from?.emailAddress?.name || x.from?.emailAddress?.address).join(", ") + (v.length > 3 ? " …" : ""), { k: "mail", list: v.slice(0, 10).map((x: any) => ({ von: x.from?.emailAddress?.name || x.from?.emailAddress?.address, betreff: x.subject })) });
    } catch (e) { err.push("Mails"); console.error(e); }
  }
  const rl: any[] = (await kvGet("rechnung_log")) || [];
  const neu = rl.filter((x) => x.ts > new Date(now.getTime() - 864e5).toISOString());
  const ok = neu.filter((x) => !x.err).length, bad = neu.filter((x) => x.err).length;
  if (ok) R(hinweise, `${ok} Rechnung${ok > 1 ? "en" : ""} abgelegt`, { k: "rech", list: neu.filter((x) => !x.err).map((x) => ({ datei: x.file, ordner: x.folder })) });
  if (bad) R(buero, `${bad} Rechnung${bad > 1 ? "en" : ""} von Hand ablegen (zu groß)`, { k: "rech", list: neu.filter((x) => x.err).map((x) => ({ datei: x.file, ordner: x.err })) });

  // je Person: gemeinsame Punkte + eigene Aufgaben (wer = Mathis/Flo/beide)
  const forWho = (w: string) => {
    const mine = personal.filter((p) => p.who === "beide" || !w || p.who === w);
    const b = [...buero, ...mine.filter((p) => p.area !== "Praktisch").map((p) => p.line)];
    const pr = [...praktisch, ...mine.filter((p) => p.area === "Praktisch").map((p) => p.line)];
    return { termine, buero: b, praktisch: pr, hinweise };
  };
  const msg = (x: ReturnType<typeof forWho>) => {
    const n = x.termine.length + x.buero.length + x.praktisch.length, parts: string[] = [];
    if (x.termine.length) parts.push("📅 " + x.termine.join(" · "));
    if (x.buero.length) parts.push("🗂 " + x.buero.slice(0, 4).join(" · ") + (x.buero.length > 4 ? ` (+${x.buero.length - 4})` : ""));
    if (x.praktisch.length) parts.push("🔧 " + x.praktisch.slice(0, 4).join(" · ") + (x.praktisch.length > 4 ? ` (+${x.praktisch.length - 4})` : ""));
    if (x.hinweise.length) parts.push("✉️ " + x.hinweise.join(" · "));
    return { n, title: n ? `Heute: ${n} Punkt${n > 1 ? "e" : ""}` : "Guten Morgen", body: parts.join("\n"), empty: !n && !x.hinweise.length };
  };
  const all = forWho("");
  const brief: any = { day: today, termine, buero, praktisch, hinweise, personal, refs, err, ts: now.toISOString(), sent: false };

  const sec: Record<string, string> = Object.fromEntries(((await q("app_secret?select=k,v")) as any[]).map((x) => [x.k, x.v]));
  webpush.setVapidDetails(sec.vapid_subject || "https://github.com/eventkitchen/eventkitchen-app", sec.vapid_public, sec.vapid_private);
  const subs = (await q("push_subs?select=endpoint,st,uid,sub&st=eq.chef")) as any[];
  const prof = (await q("profiles?select=id,name&role=eq.admin")) as any[];
  const whoOf = (uid: string) => { const n = (prof.find((p) => p.id === uid)?.name || "").toLowerCase(); return /flo/.test(n) ? "Flo" : /mathis/.test(n) ? "Mathis" : ""; };
  let sent = 0;
  const out: any[] = [];
  for (const s of nopush ? [] : subs) {
    const m = msg(forWho(whoOf(s.uid)));
    if (m.empty) continue; // nichts zu tun → keine Meldung
    out.push({ who: whoOf(s.uid), title: m.title });
    try { await webpush.sendNotification(s.sub, JSON.stringify({ title: m.title, body: m.body, url: "./?tab=heute", tag: "morgen-" + today }), { TTL: 6 * 3600 }); sent++; }
    catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) await q("push_subs?endpoint=eq." + encodeURIComponent(s.endpoint), { method: "DELETE" }); }
  }
  brief.sent = nopush ? !!(await kvGet("brief:" + today))?.sent || true : (sent > 0 || !subs.length);
  await kvSet("brief:" + today, brief);
  return { today, brief: msg(all), out, sent };
}

export async function handle(req: Request, wp: any): Promise<Response> {
  webpush = wp;
  const tok = ((await q("app_secret?select=v&k=eq.cron_token")) as any[])[0]?.v;
  if (!tok || req.headers.get("x-cron") !== tok) return new Response("forbidden", { status: 403 });
  let body: any = {};
  try { body = await req.json(); } catch { /* leer */ }
  try {
    if (body.mode === "rechnungen") { const r = await rechnungen(); try { await syncToDo(); } catch (e) { console.error(e); } return Response.json(r); }
    return Response.json(await morgen(!!body.force, !!body.nopush));
  } catch (e) {
    console.error(e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
