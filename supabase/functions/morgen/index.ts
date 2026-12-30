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
import webpush from "npm:web-push@3.6.7";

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
async function morgen(force: boolean) {
  if (!force && berlinHour() !== 7) return { skipped: "nicht 7 Uhr" };
  const now = new Date(), today = ymd(now), yesterday = ymd(new Date(now.getTime() - 864e5));
  const tomorrow = ymd(new Date(now.getTime() + 864e5));
  if (!force && (await kvGet("brief:" + today))?.sent) return { skipped: "schon gesendet" };
  const termine: string[] = [], buero: string[] = [], praktisch: string[] = [], hinweise: string[] = [], err: string[] = [];

  // App: Events/Märkte
  const head = (await q(`kv?select=k,v&k=in.(cfg,events,todos)`)) as { k: string; v: any }[];
  const cfg = head.find((x) => x.k === "cfg")?.v || {};
  const evList: any[] = head.find((x) => x.k === "events")?.v?.list || [];
  const NAMES: Record<string, string> = { ...MARKETS }, plan: Record<string, any> = { ...(cfg.plan || {}) };
  for (const e of evList) {
    if (!e?.id) continue;
    NAMES[e.id] = MARKETS[e.id] || String(e.n || "Event");
    if (e.from) plan[e.id] = { from: e.from, to: e.to || e.from, closed: e.closed || [], off: e.off || [] };
    if (e.frist && (e.frist === today || e.frist === tomorrow)) buero.push(`Bewerbungsfrist ${NAMES[e.id]} ${e.frist === today ? "heute" : "morgen"}${e.weg ? " (" + e.weg + ")" : ""}`);
  }
  const wd = (d: string) => new Date(d + "T12:00:00Z").getUTCDay();
  const openOn = (st: string, d: string) => { const p = plan[st]; return p && d >= p.from && d <= p.to && !(p.closed || []).includes(wd(d)) && !(p.off || []).includes(d); };
  for (const st of Object.keys(plan)) {
    const p = plan[st];
    if (p.from === today) termine.push(`${NAMES[st] || st}: erster Tag`);
    else if (p.to === today) termine.push(`${NAMES[st] || st}: letzter Tag, Abbau`);
    else if (p.from === tomorrow) praktisch.push(`${NAMES[st] || st} startet morgen: packen, laden`);
  }
  const dayKeys = Object.keys(plan).filter((st) => openOn(st, yesterday)).map((st) => "days:" + st);
  if (dayKeys.length) {
    const rows = (await q(`kv?select=k,v&k=in.(${dayKeys.join(",")})`)) as any[];
    for (const k of dayKeys) if (!(rows.find((r) => r.k === k)?.v || {})[yesterday]) buero.push(`Abschluss gestern fehlt: ${NAMES[k.slice(5)]}`);
  }
  // App-Schichten heute (Anzahl)
  const sch = (await q("kv?select=k,v&k=like.schicht:*")) as any[];
  let nSch = 0;
  for (const d of sch) nSch += (d.v?.l || []).filter((s: any) => s.d === today).length;
  if (nSch) termine.push(`${nSch} Schicht${nSch > 1 ? "en" : ""} eingeteilt`);
  // App-Aufgaben (kv "todos", kommt mit A1)
  for (const t of head.find((x) => x.k === "todos")?.v?.list || []) {
    if (t.done || !t.due || t.due > today) continue;
    (t.area === "Praktisch" ? praktisch : buero).push(t.title + (t.due < today ? " (überfällig)" : ""));
  }

  // Microsoft: Kalender, To Do, Mails
  if (msOn()) {
    try {
      const cal = await graph(`/calendarView?startDateTime=${today}T00:00:00&endDateTime=${today}T23:59:59&$select=subject,start,isAllDay&$orderby=start/dateTime&$top=20`);
      for (const e of cal?.value || []) termine.push((e.isAllDay ? "" : e.start.dateTime.slice(11, 16) + " ") + e.subject);
    } catch (e) { err.push("Kalender"); console.error(e); }
    try {
      const lists = await graph(`/todo/lists?$select=id,displayName`);
      const l = (lists?.value || []).find((x: any) => x.displayName === TODO_LIST);
      if (l) {
        const t = await graph(`/todo/lists/${l.id}/tasks?$filter=status ne 'completed'&$select=title,dueDateTime,importance,categories&$top=100`);
        for (const x of t?.value || []) {
          const due = x.dueDateTime?.dateTime?.slice(0, 10);
          if (!due || due > today) continue; // nur fällig heute oder überfällig
          const line = x.title + (due < today ? " (überfällig)" : "");
          ((x.categories || []).includes("Praktisch") ? praktisch : buero).push(line);
        }
      }
    } catch (e) { err.push("To Do"); console.error(e); }
    try {
      const since = new Date(now.getTime() - 15 * 36e5).toISOString();
      const m = await graph(`/mailFolders/inbox/messages?$filter=isRead eq false and receivedDateTime ge ${since}&$select=from,subject,importance&$top=30`);
      const v = (m?.value || []).filter((x: any) => !/newsletter|no-?reply|noreply|news@|marketing/i.test(x.from?.emailAddress?.address || ""));
      if (v.length) hinweise.push(`${v.length} neue Mail${v.length > 1 ? "s" : ""}: ` + v.slice(0, 3).map((x: any) => x.from?.emailAddress?.name || x.from?.emailAddress?.address).join(", ") + (v.length > 3 ? " …" : ""));
    } catch (e) { err.push("Mails"); console.error(e); }
  }
  const rl: any[] = (await kvGet("rechnung_log")) || [];
  const neu = rl.filter((x) => x.ts > new Date(now.getTime() - 864e5).toISOString());
  const ok = neu.filter((x) => !x.err).length, bad = neu.filter((x) => x.err).length;
  if (ok) hinweise.push(`${ok} Rechnung${ok > 1 ? "en" : ""} abgelegt`);
  if (bad) buero.push(`${bad} Rechnung${bad > 1 ? "en" : ""} von Hand ablegen (zu groß)`);

  const todo = termine.length + buero.length + praktisch.length;
  const brief = { day: today, termine, buero, praktisch, hinweise, err, ts: now.toISOString(), sent: false };
  if (!todo && !hinweise.length) { await kvSet("brief:" + today, brief); return { today, sent: 0, leer: true }; }

  const parts: string[] = [];
  if (termine.length) parts.push("📅 " + termine.join(" · "));
  if (buero.length) parts.push("🗂 " + buero.slice(0, 4).join(" · ") + (buero.length > 4 ? ` (+${buero.length - 4})` : ""));
  if (praktisch.length) parts.push("🔧 " + praktisch.slice(0, 4).join(" · ") + (praktisch.length > 4 ? ` (+${praktisch.length - 4})` : ""));
  if (hinweise.length) parts.push("✉️ " + hinweise.join(" · "));
  const title = todo ? `Heute: ${todo} Punkt${todo > 1 ? "e" : ""}` : "Guten Morgen";

  const sec: Record<string, string> = Object.fromEntries(((await q("app_secret?select=k,v")) as any[]).map((x) => [x.k, x.v]));
  webpush.setVapidDetails(sec.vapid_subject || "https://github.com/eventkitchen/eventkitchen-app", sec.vapid_public, sec.vapid_private);
  const subs = (await q("push_subs?select=endpoint,st,sub&st=eq.chef")) as any[];
  let sent = 0;
  for (const s of subs) {
    try { await webpush.sendNotification(s.sub, JSON.stringify({ title, body: parts.join("\n"), url: "./?tab=heute", tag: "morgen-" + today }), { TTL: 6 * 3600 }); sent++; }
    catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) await q("push_subs?endpoint=eq." + encodeURIComponent(s.endpoint), { method: "DELETE" }); }
  }
  brief.sent = sent > 0;
  await kvSet("brief:" + today, brief);
  return { today, title, body: parts, sent };
}

Deno.serve(async (req) => {
  const tok = ((await q("app_secret?select=v&k=eq.cron_token")) as any[])[0]?.v;
  if (!tok || req.headers.get("x-cron") !== tok) return new Response("forbidden", { status: 403 });
  let body: any = {};
  try { body = await req.json(); } catch { /* leer */ }
  try {
    if (body.mode === "rechnungen") return Response.json(await rechnungen());
    return Response.json(await morgen(!!body.force));
  } catch (e) {
    console.error(e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
});
