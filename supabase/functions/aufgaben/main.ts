// Event Kitchen V2 (Testprojekt): ALLES, was zu tun ist, landet automatisch als ToDo in der App (Mathis 31.12.:
// „Ich will alles was zu tun ist in der App unter Heute haben – nichts darf durch die Lappen gehen“).
// Läuft stündlich. Quellen: offene Antworten an Veranstalter (evinfo.bew.offen), Fristen aus Mails/Verträgen (evinfo.fristen),
// Bewerbungsfristen (evk.frist / bewrecherche), „👉“-Meldungen der Claude-Läufe (claude_log todo:true).
// Jedes Auto-ToDo hat eine feste ID (a-…), wird nie doppelt angelegt und nie wieder geöffnet, wenn ihr es erledigt habt.
// Erledigt sich die Quelle (Antwort raus, Frist erledigt, beworben, Event abgesagt/nicht beworben), wird das ToDo automatisch abgehakt.
const BASE = Deno.env.get("SUPABASE_URL")!, SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json" };
async function q(path: string, init: RequestInit = {}) {
  const r = await fetch(`${BASE}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
}
const ymd = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(d);
const isD = (x: unknown) => /^\d{4}-\d\d-\d\d$/.test(String(x || ""));
const addD = (d: string, n: number) => new Date(Date.parse(d + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const dm = (d: string) => d.slice(8, 10) + "." + d.slice(5, 7) + ".";
const OFF = new Set(["abgesagt", "verzichtet", "gestrichen"]);
const MARKETS: Record<string, string> = { lev: "Weihnachtsmarkt Leverkusen", man: "Weihnachtsmarkt Mannheim", lin: "Weihnachtsmarkt Lindau" };
const hash = (s: string) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return (h >>> 0).toString(36); };
const fold = (s: string) => String(s || "").toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

Deno.serve(async (req) => {
  const tok = ((await q("app_secret?select=v&k=eq.cron_token")) as any[])[0]?.v;
  if (!tok || req.headers.get("x-cron") !== tok) return new Response("forbidden", { status: 403 });
  try {
    const today = ymd(new Date());
    const rows = (await q("kv?select=k,v&k=in.(events,evk,evinfo,bewrecherche,claude_log,todos)")) as any[];
    const get = (k: string) => rows.find((r) => r.k === k)?.v;
    const evs: any[] = get("events")?.list || [], evk = get("evk") || {}, evi = get("evinfo") || {};
    const T = get("todos") || { list: [] }; const L: any[] = T.list;
    const byId = new Map(L.map((t: any) => [t.id, t]));
    const name = (id: string) => MARKETS[id] || evs.find((e) => e?.id === id)?.n || id;
    const stat = (id: string) => MARKETS[id] ? "zugesagt" : (evs.find((e) => e?.id === id)?.stat || "zugesagt");
    const openTitles = L.filter((t) => !t.done && !t.del).map((t) => fold(t.title));
    const manual = L.filter((t) => !t.done && !t.del && t.src !== "auto").map((t) => fold(t.title));
    // gibt es schon ein eigenes (nicht automatisches) offenes ToDo zu diesem Event/Thema?
    const dup = (nm: string, extra = "") => { const k = fold(nm).split(" ").filter((w) => w.length > 3 && !["festival", "open", "weihnachtsmarkt", "markt"].includes(w))[0]; return !!k && manual.some((t) => t.includes(k) && (!extra || new RegExp(extra).test(t))); };
    const want = new Map<string, any>();      // id → gewünschtes ToDo (Quelle offen)
    const add = (id: string, title: string, due: string, area = "Büro", imp = 0, nm = "") => { if (nm && !byId.has(id) && dup(nm)) return; want.set(id, { id, title: title.slice(0, 160), due: isD(due) ? due : "", area, imp }); };

    // 1) Wir müssen einem Veranstalter antworten
    for (const [id, I] of Object.entries<any>(evi)) {
      if (OFF.has(stat(id)) || !I?.bew?.offen) continue;
      add(`a-ant-${id}`, `Antwort an ${name(id)}: ${String(I.bew.next || I.bew.kurz || "Mail beantworten").replace(/\s+/g, " ")}`, addD(today, 2), "Büro", 1, name(id));
    }
    // 2) Fristen aus Veranstalter-Mails/Verträgen
    for (const [id, I] of Object.entries<any>(evi)) {
      if (OFF.has(stat(id))) continue;
      for (const f of I?.fristen || []) if (f && !f.erledigt && isD(f.bis) && f.bis <= addD(today, 120)) add(`a-fr-${id}-${f.id || hash(f.was + f.bis)}`, `${name(id)}: ${f.was}`, f.bis, "Büro", f.bis <= addD(today, 7) ? 1 : 0);
    }
    // 3) Bewerbungsfristen (Bewerbungsblatt) – nur wenn noch nicht beworben
    for (const [id, K] of Object.entries<any>(evk)) {
      const s = stat(id);
      if (!K || K.sent || OFF.has(s) || s === "zugesagt" || s === "beworben" || s === "warte" || !isD(K.frist) || K.frist < today || K.frist > addD(today, 90)) continue;
      add(`a-bew-${id}`, `Bewerbung ${name(id)} abschicken${K.weg ? " – " + K.weg : ""} (Frist ${dm(K.frist)})`, addD(K.frist, -3) < today ? K.frist : addD(K.frist, -3), "Büro", 1, name(id));
    }
    for (const r of get("bewrecherche")?.list || []) {
      if (!r?.n || ["gestrichen", "beworben", "uebernommen"].includes(r.status) || !isD(r.frist) || r.frist < today || r.frist > addD(today, 90)) continue;
      const key = fold(r.n).split(" ").filter((w) => w.length > 4)[0] || fold(r.n);
      if (openTitles.some((t) => t.includes(key) && /bewerb/.test(t)) && !byId.has(`a-rb-${r.id}`)) continue; // gibt es schon als eigenes ToDo
      add(`a-rb-${r.id}`, `Bewerbung ${r.n} abschicken${r.weg ? " – " + String(r.weg).slice(0, 70) : ""} (Frist ${dm(r.frist)})`, addD(r.frist, -7) < today ? r.frist : addD(r.frist, -7), "Büro", 0);
    }
    // 4) „👉“-Meldungen der Claude-Läufe (letzte 14 Tage)
    for (const c of get("claude_log")?.list || []) {
      if (!c?.todo || !c.text || String(c.ts) < addD(today, -14)) continue;
      add(`a-cl-${hash(String(c.text))}`, String(c.text).replace(/^👉\s*/, ""), addD(today, 2), "Büro", 0);
    }

    let neu = 0, zu = 0, upd = 0;
    for (const [id, w] of want) {
      const t = byId.get(id);
      if (!t) { L.push({ ...w, ts: Date.now(), who: "", am: "", src: "auto" }); neu++; continue; }
      if (t.done || t.del) continue;                       // von euch erledigt → nie wieder öffnen
      if (t.src === "auto" && (t.title !== w.title || (w.due && t.due !== w.due && !t.dueSet))) { t.title = w.title; if (w.due && !t.dueSet) t.due = w.due; upd++; }
    }
    // Quelle erledigt → Auto-ToDo abhaken
    for (const t of L) if (t?.src === "auto" && !t.done && !t.del && /^a-(ant|fr|bew|rb)-/.test(t.id) && !want.has(t.id)) { t.done = 1; t.dts = Date.now(); t.by = "automatisch"; zu++; }
    if (neu || zu || upd) await q("kv?on_conflict=k", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify([{ k: "todos", st: "chef", v: T }]) });
    return Response.json({ neu, zu, upd, offen: [...want.keys()].length });
  } catch (e) { console.error(e); return Response.json({ error: String(e) }, { status: 500 }); }
});
