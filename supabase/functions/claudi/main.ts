// Event Kitchen V2 (Testprojekt): „Claudi“ – der Sekretär in der App für Mathis und Flo (nur Chefs mit 2FA).
// Kennt NUR Firmendaten aus der App-Datenbank (Events, Event-Infos, Bewerbungen, ToDos, Termine, Fristen, Umsätze, Meldungen).
// Nichts Privates, keine anderen Projekte. Kann ToDos anlegen/ändern, Event-Infos ergänzen und Aufträge an Claude
// (die geplanten Läufe mit Mail/OneDrive-Zugriff) weitergeben. Sendet nie Mails, zahlt nichts, löscht nichts.
// Mathis 31.12.: KEINE fremde KI – Claudi ist eine eigene kleine KI (brain.ts), kostenlos, Daten bleiben in Supabase.
// Mitarbeiter (nicht Chefs) bekommen nur App-Hilfe und die Einführung, keine Firmendaten.
import { answer, answerMa } from "./brain.ts";

const BASE = Deno.env.get("SUPABASE_URL")!, SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SH = { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json" };
async function rq(path: string, init: RequestInit = {}) { const r = await fetch(`${BASE}/rest/v1/${path}`, { ...init, headers: { ...SH, ...(init.headers || {}) } }); if (!r.ok) throw new Error(path + " " + r.status); const t = await r.text(); return t ? JSON.parse(t) : null; }
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const claims = (jwt: string) => { try { const p = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"); return JSON.parse(atob(p + "=".repeat((4 - (p.length % 4)) % 4))); } catch { return {}; } };
const ymd = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(d);
const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const addD = (d: string, n: number) => ymd(new Date(Date.parse(d + "T12:00:00Z") + n * 864e5));
const dm = (d: string) => d ? d.slice(8, 10) + "." + d.slice(5, 7) + "." : "";
const WD = ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"];
const isD = (x: unknown) => /^\d{4}-\d\d-\d\d$/.test(String(x || ""));

async function kvGet(k: string) { return ((await rq(`kv?select=v&k=eq.${encodeURIComponent(k)}`)) as any[])[0]?.v; }
async function kvSet(k: string, v: unknown) { await rq("kv?on_conflict=k", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify([{ k, st: "chef", v }]) }); }

async function loadAll() {
  const today = ymd(new Date());
  const rows = (await rq(`kv?select=k,v&or=${encodeURIComponent(`(k.in.(events,evk,evinfo,todos,claude_log,auftraege,termine,zahlungen,bewrecherche,vorschlaege,claudi_wissen,team,"brief:${today}"),k.like.days:*,k.like.rech:*,k.like.counts:*,k.like.zeit:*)`)}`)) as any[];
  const get = (k: string) => rows?.find((r: any) => r.k === k)?.v;
  return { today, rows: rows || [], get };
}
const MARKETS: Record<string, string> = { lev: "Weihnachtsmarkt Leverkusen", man: "Weihnachtsmarkt Mannheim", lin: "Weihnachtsmarkt Lindau" };

const TOOLDEF = [
  { name: "aufgabe_anlegen", description: "Neues ToDo in die gemeinsame Liste der App.", p: { type: "object", properties: { titel: { type: "string" }, bereich: { type: "string", enum: ["Büro", "Praktisch"] }, wer: { type: "string", enum: ["Mathis", "Flo", "beide", ""] }, am: { type: "string", description: "fester Tag JJJJ-MM-TT oder leer" }, bis: { type: "string", description: "spätestens JJJJ-MM-TT oder leer" }, wichtig: { type: "boolean" } }, required: ["titel"] } },
  { name: "aufgabe_aendern", description: "Vorhandenes ToDo ändern (zuteilen, Datum, erledigt).", p: { type: "object", properties: { id: { type: "string" }, wer: { type: "string", enum: ["Mathis", "Flo", "beide", ""] }, am: { type: "string" }, bis: { type: "string" }, erledigt: { type: "boolean" } }, required: ["id"] } },
  { name: "event_info_ergaenzen", description: "Eine Angabe zu einem Event in „Alles zum Event“ speichern.", p: { type: "object", properties: { event_id: { type: "string" }, was: { type: "string" }, info: { type: "string" } }, required: ["event_id", "was", "info"] } },
  { name: "auftrag_an_claude", description: "Größeren Auftrag an Claude weitergeben, der Mails, OneDrive, Kalender, Recherche oder Entwürfe braucht. Claude erledigt ihn im nächsten Lauf (mehrmals täglich) und meldet sich in der App. Claude sendet nie Mails und zahlt nichts ohne Freigabe.", p: { type: "object", properties: { auftrag: { type: "string" } }, required: ["auftrag"] } },
];

async function runTool(name: string, x: any, who: string) {
  if (name === "aufgabe_anlegen") {
    const D = (await kvGet("todos")) || { list: [] }; const id = "k" + Date.now().toString(36);
    D.list.push({ id, ts: Date.now(), title: String(x.titel).slice(0, 140), area: x.bereich === "Praktisch" ? "Praktisch" : "Büro", who: ["Mathis", "Flo", "beide"].includes(x.wer) ? x.wer : "", am: isD(x.am) ? x.am : "", due: isD(x.bis) ? x.bis : "", imp: x.wichtig ? 1 : 0, src: "claudi", by: who });
    await kvSet("todos", D); return `ToDo angelegt: ${String(x.titel).slice(0, 60)}${isD(x.am) ? " (am " + dm(x.am) + ")" : ""}${isD(x.bis) ? " (bis " + dm(x.bis) + ")" : ""}`;
  }
  if (name === "aufgabe_aendern") {
    const D = (await kvGet("todos")) || { list: [] }; const t = D.list.find((y: any) => y.id === x.id); if (!t) return "ToDo nicht gefunden.";
    if (x.wer !== undefined) t.who = ["Mathis", "Flo", "beide"].includes(x.wer) ? x.wer : "";
    if (x.am !== undefined) t.am = isD(x.am) ? x.am : "";
    if (x.bis !== undefined) t.due = isD(x.bis) ? x.bis : "";
    if (x.erledigt) { t.done = 1; t.dts = Date.now(); t.by = who; }
    await kvSet("todos", D); return "ToDo geändert.";
  }
  if (name === "event_info_ergaenzen") {
    if (!/^(lev|man|lin|ev\d{4})$/.test(x.event_id)) return "Unbekanntes Event.";
    const D = (await kvGet("evinfo")) || {}; const I = D[x.event_id] || {}; I.felder = (I.felder || []).filter((f: any) => f.k !== x.was).concat([{ k: String(x.was).slice(0, 40), v: String(x.info).slice(0, 600), by: who }]); I.ts = nowIso(); D[x.event_id] = I;
    await kvSet("evinfo", D); return "Gespeichert.";
  }
  if (name === "auftrag_an_claude") {
    const D = (await kvGet("auftraege")) || { list: [] }; const id = "a" + Date.now().toString(36);
    D.list.unshift({ id, ts: nowIso(), von: who, text: String(x.auftrag).slice(0, 1500), status: "offen" }); D.list = D.list.slice(0, 80);
    await kvSet("auftraege", D); return `Auftrag an Claude übergeben (nächster Lauf 8:13, 11:13, 14:13, 19:13 oder 22:13 Uhr).`;
  }
  if (name === "wissen_lernen") { // Claudi lernt (Mathis 31.12.)
    const D = (await kvGet("claudi_wissen")) || { list: [] }; const qq = String(x.q || "").slice(0, 300), aa = String(x.a || "").slice(0, 800);
    D.list = (D.list || []).filter((y: any) => String(y.q).toLowerCase() !== qq.toLowerCase()); D.list.push({ id: "w" + Date.now().toString(36), q: qq, a: aa, von: who, ts: nowIso() });
    await kvSet("claudi_wissen", D);
    const O = (await kvGet("claudi_offen")) || { list: [] }; const n0 = (O.list || []).length; O.list = (O.list || []).filter((y: any) => String(y.q).toLowerCase() !== qq.toLowerCase()); if (O.list.length !== n0) await kvSet("claudi_offen", O);
    return "Gelernt.";
  }
  if (name === "frage_offen") { // unbeantwortete Fragen sammeln → in der App beibringen
    const O = (await kvGet("claudi_offen")) || { list: [] }; const qq = String(x.q || "").slice(0, 300);
    if (!(O.list || []).some((y: any) => String(y.q).toLowerCase() === qq.toLowerCase())) { O.list = [{ id: "o" + Date.now().toString(36), q: qq, von: who, ts: nowIso() }, ...(O.list || [])].slice(0, 60); await kvSet("claudi_offen", O); }
    return "Frage gemerkt.";
  }
  return "Unbekanntes Werkzeug.";
}

// Mitteilung an Chefs oder einzelne Nutzer (über die Funktion „chat“, wie ek.notify)
async function note(to: unknown, title: string, body: string, url: string, tag: string) {
  try { const tok = ((await rq("app_secret?select=v&k=eq.cron_token")) as any[])[0]?.v; await fetch(`${BASE}/functions/v1/chat`, { method: "POST", headers: { "Content-Type": "application/json", "x-cron": tok }, body: JSON.stringify({ action: "note", to, title: title.slice(0, 80), body: body.slice(0, 200), url, tag: tag.slice(0, 40) }) }); } catch (_) { /* */ }
}
async function runMa(name: string, x: any, who: string, uid: string): Promise<string> {
  const first = String(who).split(" ")[0] || "Mitarbeiter"; const text = String(x.text || "").slice(0, 600);
  if (name === "vorschlag_senden") {
    const V = (await kvGet("ma_vorschlaege")) || { list: [] }; V.list = [{ id: "mv" + Date.now().toString(36), text, von: who, uid, ts: nowIso(), status: "offen" }, ...(V.list || [])].slice(0, 200); await kvSet("ma_vorschlaege", V);
    await note("chef", "💡 Idee von " + first, text, "./?tab=uebersicht&mv=1", "mv"); return "Vorschlag an Mathis & Flo geschickt";
  }
  if (name === "frage_an_chef") {
    const T = (await kvGet("todos")) || { list: [] }; T.list = T.list || [];
    if (!T.list.some((t: any) => !t.done && t.title === `${first}: ${text}`.slice(0, 160))) T.list.push({ id: "ma-" + Date.now().toString(36), title: `${first}: ${text}`.slice(0, 160), who: "beide", area: "Büro", am: ymd(new Date()), src: "ma", uid, art: x.art || "frage", ts: Date.now() });
    await kvSet("todos", T);
    await note("chef", (x.art === "unterlagen" ? "📄 " : "❓ ") + first + (x.art === "unterlagen" ? ": Unterlagen" : " fragt"), text, "./?tab=uebersicht", "maq-" + uid.slice(0, 8)); return "An Mathis & Flo weitergeleitet";
  }
  return "nicht erlaubt";
}
async function decideAbw(d: any, who: string) {
  const A = (await kvGet("ma_abwesend")) || { list: [] }; const v = (A.list || []).find((y: any) => y.id === d.id); if (!v) return { ok: false };
  v.status = d.status === "ja" ? "ja" : "nein"; v.entschieden = nowIso(); v.von_chef = who; await kvSet("ma_abwesend", A);
  if (v.uid) await note([v.uid], v.status === "ja" ? "✅ Abwesenheit genehmigt" : "Abwesenheit nicht möglich", `${v.evn}, ${String(v.d).slice(8, 10)}.${String(v.d).slice(5, 7)}.: ` + (v.status === "ja" ? `${who} hat zugestimmt.` : `${who} braucht dich an dem Tag – meld dich bei Fragen im Chat.`), "./", "abwd-" + v.id);
  return { ok: true, status: v.status };
}
async function decide(d: any, who: string) {
  const V = (await kvGet("ma_vorschlaege")) || { list: [] }; const v = (V.list || []).find((y: any) => y.id === d.id); if (!v) return { ok: false };
  v.status = d.status === "ja" ? "ja" : "nein"; v.entschieden = nowIso(); v.von_chef = who; if (d.antwort) v.antwort = String(d.antwort).slice(0, 300);
  await kvSet("ma_vorschlaege", V);
  if (v.status === "ja") { const T = (await kvGet("todos")) || { list: [] }; T.list = T.list || []; T.list.push({ id: "mvt-" + v.id, title: `App-Idee umsetzen: ${String(v.text).slice(0, 120)}`, who: "beide", area: "Büro", src: "ma", ts: Date.now() }); await kvSet("todos", T); }
  if (v.uid) await note([v.uid], v.status === "ja" ? "👍 Deine Idee wird umgesetzt" : "Danke für deine Idee", (v.status === "ja" ? `${who} hat deinen Vorschlag angenommen: ` : `${who} hat deinen Vorschlag diesmal nicht übernommen: `) + String(v.text).slice(0, 120) + (v.antwort ? " – " + v.antwort : ""), "./", "mvd-" + v.id);
  return { ok: true, status: v.status };
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    // Probe-Modus für Claude (Training): x-cron = cron_token → liest wie Chef, schreibt nichts
    const xc = req.headers.get("x-cron") || "";
    if (xc) {
      const tok = ((await rq("app_secret?select=v&k=eq.cron_token")) as any[])[0]?.v || "";
      if (!tok || xc !== tok) return json({ error: "auth" }, 401);
      const b = await req.json(); const q = String(b.q || "").slice(0, 2000); if (!q) return json({ error: "bad" }, 400);
      const D = await loadAll(); const calls: any[] = [];
      const r = await answer(D as any, q, "Mathis", Array.isArray(b.hist) ? b.hist : [], (n, a) => { calls.push({ n, a }); return Promise.resolve("ok (Probe)"); }, "admin", typeof b.ev === "string" ? b.ev : "");
      return json({ ...r, calls, mode: "probe" });
    }
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const ur = await fetch(`${BASE}/auth/v1/user`, { headers: { apikey: SRK, Authorization: `Bearer ${jwt}` } });
    const user = ur.ok ? await ur.json() : null;
    if (!user?.id) return json({ error: "auth" }, 401);
    const p = ((await rq(`profiles?select=role,active,name&id=eq.${encodeURIComponent(user.id)}`)) as any[])[0];
    if (!p?.active) return json({ error: "forbidden" }, 403);
    const chef = p.role === "admin" && claims(jwt).aal === "aal2";
    const who = /flo/i.test(p.name || "") ? "Flo" : /mathis/i.test(p.name || "") ? "Mathis" : (String(p.name || "").split(" ")[0] || "du");
    const b = await req.json();
    const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-12).filter((m: any) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim()).map((m: any) => ({ role: m.role, content: m.content.slice(0, 2000) }));
    if (!msgs.length || msgs[msgs.length - 1].role !== "user") return json({ error: "bad" }, 400);
    const ev = typeof b.ev === "string" && /^(lev|man|lin|ev\d{4})$/.test(b.ev) ? b.ev : "";
    if (b.decide && chef) return json(await decide(b.decide, who));
    if (b.decideAbw && chef) return json(await decideAbw(b.decideAbw, who));
    if (b.abw && !chef) {
      // Abwesenheitsantrag (Mathis 31.12.): Mitarbeiter kann an einem Tag eines Events doch nicht
      const x = b.abw || {}; const d = String(x.d || ""); const ev = String(x.ev || "");
      if (!/^\d{4}-\d\d-\d\d$/.test(d) || !/^(lev|man|lin|ev\d{4})$/.test(ev)) return json({ error: "bad" }, 400);
      const A = (await kvGet("ma_abwesend")) || { list: [] }; const first = String(p.name || "").split(" ")[0] || "Mitarbeiter";
      const evN = (((await kvGet("events"))?.list || []) as any[]).find((e: any) => e.id === ev)?.n || ev;
      A.list = [{ id: "ab" + Date.now().toString(36), uid: user.id, von: p.name || "", ev, evn: evN, d, grund: String(x.grund || "").slice(0, 300), ts: nowIso(), status: "offen" }, ...(A.list || [])].slice(0, 300);
      await kvSet("ma_abwesend", A);
      await note("chef", "🙋 Abwesenheit: " + first, `${evN}, ${d.slice(8, 10)}.${d.slice(5, 7)}.${x.grund ? " – " + String(x.grund).slice(0, 80) : ""}`, "./?tab=uebersicht", "abw-" + user.id.slice(0, 8));
      return json({ ok: true });
    }
    if (!chef) {
      // Mitarbeiter/Manager: nur eigene Events, sichere Felder
      const mem = ((await rq(`event_members?select=ev&uid=eq.${encodeURIComponent(user.id)}`)) as any[]).map((x) => x.ev);
      const keys = ["events", "evinfo", "claudi_wissen", ...mem.map((e: string) => "schicht:" + e)];
      const rows = (await rq(`kv?select=k,v&k=in.(${keys.map((k) => `"${k}"`).join(",")})`)) as any[];
      // Saison-Events, auf die man sich bewerben kann (wie „Mitarbeiter gesucht“): pub=true oder (nicht pub=false und zugesagt/beworben/Warteliste), Termin nicht vorbei
      const todayS = ymd(new Date());
      const open = (e: any) => { if (!["zugesagt", "beworben", "warte"].includes(e.stat || "zugesagt") || e.pub === false) return false; return e.to ? e.to >= todayS : (+e.yr || 0) >= +todayS.slice(0, 4); };
      const evAll = ((rows.find((r) => r.k === "events")?.v?.list) || []) as any[];
      const vis = [...new Set([...mem, ...evAll.filter(open).map((e) => e.id)])];
      for (const r of rows) {
        if (r.k === "events") r.v = { ...r.v, list: (r.v?.list || []).filter((e: any) => vis.includes(e.id)).map((e: any) => ({ ...e, _mine: mem.includes(e.id) })) };
        if (r.k === "evinfo") { const o: any = {}; for (const id of vis) if (r.v?.[id]) o[id] = { adresse: r.v[id].adresse, felder: r.v[id].felder }; r.v = o; }
      }
      const M: Record<string, any> = {}; for (const r of rows) M[r.k] = r.v;
      const DM: any = { today: ymd(new Date()), rows, get: (k: string) => M[k], me: { name: p.name || "", uid: user.id, evs: vis, mine: mem } };
      const r = await answerMa(DM, msgs[msgs.length - 1].content, msgs.slice(0, -1), (n, a) => runMa(n, a, p.name || "", user.id));
      return json({ ...r, mode: "ma" });
    }
    const D = await loadAll();
    const r = await answer(D as any, msgs[msgs.length - 1].content, who, msgs.slice(0, -1), (n, a) => runTool(n, a, who), "admin", ev);
    if (r && typeof r.a === "string") r.a = r.a.replace(/\.\.(\s|$)/g, ".$1");
    return json({ ...r, mode: "lokal" });
  } catch (e) { console.error(e); return json({ error: "server" }, 500); }
});
