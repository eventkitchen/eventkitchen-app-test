// Event Kitchen V2 (Testprojekt): OneDrive-Ordner „Event Kitchen GbR“ in der App anzeigen (nur Chefs mit 2FA, nur lesen).
// Braucht in der Entra-App „Event Kitchen App (nur Lesen)“ die Anwendungsberechtigung Files.Read.All (Admin-Zustimmung).
// Liefert je Ordner: Unterordner und Dateien mit Name, Größe, Datum und Link zum Öffnen in OneDrive. Ändert nichts.
import { createClient } from "npm:@supabase/supabase-js@2";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const claims = (jwt: string) => { try { const p = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"); return JSON.parse(atob(p + "=".repeat((4 - (p.length % 4)) % 4))); } catch { return {}; } };
const MS = { tenant: (Deno.env.get("MS_TENANT") || "").trim(), client: (Deno.env.get("MS_CLIENT") || "").trim(), secret: (Deno.env.get("MS_SECRET") || "").trim(), user: Deno.env.get("MS_USER") || "info@eventkitchen.net" };
const ROOT = "Event Kitchen GbR";

let tok: string | null = null, tokExp = 0;
async function graph(path: string) {
  if (!tok || Date.now() > tokExp) {
    const r = await fetch(`https://login.microsoftonline.com/${MS.tenant}/oauth2/v2.0/token`, { method: "POST", body: new URLSearchParams({ client_id: MS.client, client_secret: MS.secret, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }) });
    if (!r.ok) throw new Error("ms-token " + r.status);
    const j = await r.json(); tok = j.access_token; tokExp = Date.now() + (j.expires_in - 120) * 1000;
  }
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MS.user)}${path}`, { headers: { Authorization: `Bearer ${tok}` } });
  if (r.status === 403) throw new Error("rechte");
  if (r.status === 404) throw new Error("nicht gefunden");
  if (!r.ok) throw new Error("graph " + r.status);
  return r.json();
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: ud } = await admin.auth.getUser(jwt);
    if (!ud?.user) return json({ error: "auth" }, 401);
    const { data: p } = await admin.from("profiles").select("role,active").eq("id", ud.user.id).maybeSingle();
    if (!p?.active || p.role !== "admin" || claims(jwt).aal !== "aal2") return json({ error: "forbidden" }, 403);
    if (!MS.tenant || !MS.client || !MS.secret) return json({ error: "kein Microsoft-Zugang" }, 200);
    const b = await req.json().catch(() => ({}));
    // Pfad nur innerhalb von „Event Kitchen GbR“, keine „..“
    const sub = String(b.path || "").split("/").map((x) => x.trim()).filter((x) => x && x !== "." && x !== "..").join("/").slice(0, 400);
    const q = String(b.q || "").trim().slice(0, 80);
    const full = sub ? `${ROOT}/${sub}` : ROOT;
    const enc = encodeURIComponent(full).replace(/%2F/g, "/");
    let items: any[] = [];
    if (q) {
      const r = await graph(`/drive/root:/${enc}:/search(q='${encodeURIComponent(q.replace(/'/g, "''"))}')?$top=50&$select=name,size,lastModifiedDateTime,webUrl,folder,file,parentReference`);
      items = (r?.value || []).filter((x: any) => String(x.parentReference?.path || "").includes("/" + ROOT));
    } else {
      let url: string | null = `/drive/root:/${enc}:/children?$top=200&$orderby=name&$select=name,size,lastModifiedDateTime,webUrl,folder,file`;
      while (url && items.length < 600) { const r: any = await graph(url.replace(/^https:\/\/graph\.microsoft\.com\/v1\.0\/users\/[^/]+/, "")); items.push(...(r?.value || [])); url = r?.["@odata.nextLink"] || null; }
    }
    const out = items.filter((x) => /^https:\/\/eventkitchen-my\.sharepoint\.com\//.test(x.webUrl || "")).map((x) => ({
      n: String(x.name || "").slice(0, 200), dir: !!x.folder, cnt: x.folder?.childCount ?? null, size: x.size || 0, d: String(x.lastModifiedDateTime || "").slice(0, 10), url: x.webUrl,
      p: q ? decodeURIComponent(String(x.parentReference?.path || "").split("/" + ROOT)[1] || "").replace(/^\//, "") : undefined,
    })).sort((a, b) => (a.dir === b.dir ? a.n.localeCompare(b.n, "de") : a.dir ? -1 : 1));
    return json({ path: sub, items: out });
  } catch (e) {
    const m = String((e as Error).message || e);
    return json({ error: m === "rechte" ? "rechte" : m === "nicht gefunden" ? "nicht gefunden" : "fehler" }, 200);
  }
});
