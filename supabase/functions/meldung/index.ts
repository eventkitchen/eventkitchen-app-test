// Event Kitchen V2 (Testprojekt): neue Meldungen der Claude-Läufe mit Handlungsbedarf (kv "claude_log", todo=true)
// und neue offene Überweisungen (kv "zahlungen") als EINE Push-Mitteilung an die Chef-Geräte. Aufruf stündlich per pg_cron (Header x-cron). Nur 7–22 Uhr Berlin.
import webpush from "npm:web-push@3.6.7";
const BASE = Deno.env.get("SUPABASE_URL")!, SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json" };
async function q(path: string, init: RequestInit = {}) {
  const r = await fetch(`${BASE}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
}
const kvGet = async (k: string) => ((await q(`kv?select=v&k=eq.${encodeURIComponent(k)}`)) as any[])[0]?.v;
const kvSet = (k: string, v: unknown) => q("kv?on_conflict=k", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify([{ k, st: "chef", v }]) });
const hour = () => +(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" }).format(new Date()));

Deno.serve(async (req) => {
  const tok = ((await q("app_secret?select=v&k=eq.cron_token")) as any[])[0]?.v;
  if (!tok || req.headers.get("x-cron") !== tok) return new Response("forbidden", { status: 403 });
  try {
    const h = hour(); if (h < 7 || h >= 22) return Response.json({ skipped: "Nachtruhe" });
    const st = (await kvGet("meldung_state")) || { since: new Date(Date.now() - 36e5).toISOString().replace(/\.\d+Z$/, "Z") };
    const list: any[] = ((await kvGet("claude_log")) || {}).list || [];
    const zl: any[] = ((await kvGet("zahlungen")) || {}).list || [];
    const eur = (n: number) => (+n || 0).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
    const neu = zl.filter((z) => z?.ts > st.since && z.status !== "bezahlt" && !z.del).map((z) => ({ text: `Überweisen: ${z.empf} – ${eur(z.betrag)}` }))
      .concat(list.filter((c) => c?.todo && c.ts > st.since));
    const newest = list.concat(zl).reduce((m, c) => (c?.ts > m ? c.ts : m), st.since);
    await kvSet("meldung_state", { since: newest });
    if (!neu.length) return Response.json({ neu: 0 });
    const title = neu.length === 1 ? "Claude: bitte erledigen" : `Claude: ${neu.length} Dinge für dich`;
    const body = neu.slice(0, 4).map((c) => "• " + String(c.text).slice(0, 110)).join("\n") + (neu.length > 4 ? `\n+${neu.length - 4} weitere` : "");
    const sec: Record<string, string> = Object.fromEntries(((await q("app_secret?select=k,v")) as any[]).map((x) => [x.k, x.v]));
    webpush.setVapidDetails(sec.vapid_subject || "https://github.com/eventkitchen/eventkitchen-app", sec.vapid_public, sec.vapid_private);
    let sent = 0;
    for (const s of (await q("push_subs?select=endpoint,sub&st=eq.chef")) as any[]) {
      try { await webpush.sendNotification(s.sub, JSON.stringify({ title, body, url: "./?tab=heute", tag: "claude-" + newest }), { TTL: 6 * 3600 }); sent++; }
      catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) await q("push_subs?endpoint=eq." + encodeURIComponent(s.endpoint), { method: "DELETE" }); }
    }
    return Response.json({ neu: neu.length, sent });
  } catch (e) { console.error(e); return Response.json({ error: String(e) }, { status: 500 }); }
});
