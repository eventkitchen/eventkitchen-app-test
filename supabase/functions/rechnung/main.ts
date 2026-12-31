// Rechnungen → Überweisungen (Mathis 31.12.: „die App soll alles übernehmen, was Claude automatisch macht“).
// Stündlich per pg_cron (Header x-cron): neue Mails im Postfach info@ mit PDF-Rechnung
//  1. PDF nach OneDrive „Event Kitchen GbR/Buchhaltung/Rechnungen/Rechnungen rein/<JJJJ-MM Monat>“ ablegen
//  2. Text lesen (ohne KI): IBAN (Prüfziffer), Betrag, Rechnungs-Nr., Fälligkeit
//  3. Muss überwiesen werden → Eintrag in kv „zahlungen“ (Status offen) → erscheint unter „Heute“ mit QR-Code
//     Nicht lesbar → ToDo „Rechnung prüfen“. Lastschrift/PayPal/Karte/bezahlt/Gutschrift → nur ablegen.
// Nichts wird überwiesen, gesendet oder gelöscht. Überweisen tun Mathis/Flo selbst.
import { parseRechnung } from "./parse.ts";

const BASE = Deno.env.get("SUPABASE_URL")!, SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json" };
const MON = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const RE_RECHNUNG = /rechnung|invoice|beleg|abrechnung|quittung|receipt|gutschrift|faktura|mahnung|zahlungserinnerung/i;
async function q(path: string, init: RequestInit = {}) { const r = await fetch(`${BASE}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } }); if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`); const t = await r.text(); return t ? JSON.parse(t) : null; }
const kvGet = async (k: string) => ((await q(`kv?select=v&k=eq.${encodeURIComponent(k)}`)) as any[])[0]?.v;
const kvSet = (k: string, v: unknown) => q("kv?on_conflict=k", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify([{ k, st: "chef", v }]) });
const ymd = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(d);
const MS = { tenant: Deno.env.get("MS_TENANT"), client: Deno.env.get("MS_CLIENT"), secret: Deno.env.get("MS_SECRET"), user: Deno.env.get("MS_USER") || "info@eventkitchen.net" };
let msTok: string | null = null;
async function graph(path: string, init: RequestInit = {}): Promise<any> {
  if (!msTok) {
    const r = await fetch(`https://login.microsoftonline.com/${MS.tenant}/oauth2/v2.0/token`, { method: "POST", body: new URLSearchParams({ client_id: MS.client!, client_secret: MS.secret!, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }) });
    if (!r.ok) throw new Error("ms-token " + r.status); msTok = (await r.json()).access_token;
  }
  const r = await fetch(path.startsWith("http") ? path : `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MS.user)}${path}`, { ...init, headers: { Authorization: `Bearer ${msTok}`, ...(init.headers || {}) } });
  if (!r.ok) throw new Error("graph " + path.slice(0, 60) + " " + r.status + " " + (await r.text()).slice(0, 160));
  return r.status === 204 ? null : r.json();
}
const clean = (s: string) => s.replace(/[^\p{L}\p{N} ._,-]/gu, "").replace(/\s+/g, " ").trim();
const hash = (s: string) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return (h >>> 0).toString(36); };

export async function handle(req: Request, pdf: { extractText: any; getDocumentProxy: any }) {
  try {
    const tok = ((await q("app_secret?select=v&k=eq.cron_token")) as any[])[0]?.v;
    if (!tok || req.headers.get("x-cron") !== tok) return new Response("nein", { status: 401 });
    if (!MS.tenant || !MS.client || !MS.secret) return Response.json({ skipped: "kein Microsoft-Zugang" });
    const body = await req.json().catch(() => ({}));
    const st = (await kvGet("rechnung_state")) || { since: body.since || new Date(Date.now() - 2 * 864e5).toISOString(), done: [] };
    const done = new Set<string>(st.done || []); const now = new Date().toISOString();
    const res = await graph(`/mailFolders/inbox/messages?$filter=receivedDateTime ge ${st.since} and hasAttachments eq true&$select=id,subject,receivedDateTime,from&$top=40&$orderby=receivedDateTime asc`);
    const Z = (await kvGet("zahlungen")) || { list: [] }; Z.list = Z.list || [];
    const log: any[] = (await kvGet("rechnung_log")) || [];
    const CL = (await kvGet("claude_log")) || { list: [] };
    let neu = 0, abgelegt = 0, ablageFehler = ""; const todo: string[] = [];
    for (const m of res?.value || []) {
      if (done.has(m.id)) continue;
      const att = await graph(`/messages/${m.id}/attachments?$select=id,name,contentType,size`);
      const pdfs = (att?.value || []).filter((a: any) => /pdf/i.test(a.contentType || "") || /\.pdf$/i.test(a.name || ""));
      const isInv = RE_RECHNUNG.test(m.subject || "") || pdfs.some((a: any) => RE_RECHNUNG.test(a.name || ""));
      if (isInv) {
        const d = new Date(m.receivedDateTime), day = ymd(d), [y, mo] = day.split("-");
        const folder = `Event Kitchen GbR/Buchhaltung/Rechnungen/Rechnungen rein/${y}-${mo} ${MON[+mo - 1]}`;
        const sender = clean(m.from?.emailAddress?.name || m.from?.emailAddress?.address || "Absender").slice(0, 40);
        for (const a of pdfs) {
          if (a.size > 6e6) { log.unshift({ ts: now, day, sender, file: a.name, err: "zu groß" }); todo.push(`Rechnung von ${sender} (${a.name}) zu groß – bitte selbst ablegen und prüfen`); continue; }
          const full = await graph(`/messages/${m.id}/attachments/${a.id}`);
          const bytes = Uint8Array.from(atob(full.contentBytes), (c) => c.charCodeAt(0));
          const name = clean(`${day}_${sender}_${a.name || "Rechnung.pdf"}`);
          const path = encodeURIComponent(folder + "/" + name).replace(/%2F/g, "/");
          // schon abgelegt (z. B. von Hand oder von Claude)? → nicht doppelt hochladen
          const base = clean(a.name || "").toLowerCase().replace(/\.pdf$/, "");
          let kids: any[] = []; try { kids = (await graph(`/drive/root:/${encodeURIComponent(folder).replace(/%2F/g, "/")}:/children?$select=name,webUrl&$top=500`))?.value || []; } catch (_) { /* Ordner gibt es noch nicht */ }
          const vorh = base.length > 3 ? kids.find((k: any) => String(k.name).toLowerCase().includes(base)) : null;
          let up: any = vorh || null; if (!vorh) try { up = await graph(`/drive/root:/${path}:/content?@microsoft.graph.conflictBehavior=rename`, { method: "PUT", body: bytes, headers: { "Content-Type": "application/pdf" } }); abgelegt++; } catch (e) { ablageFehler = String(e).includes(" 403") ? "keine Schreibrechte für OneDrive" : String(e).slice(0, 80); }
          let text = ""; try { const doc = await pdf.getDocumentProxy(bytes); text = String((await pdf.extractText(doc, { mergePages: true })).text || ""); } catch (_) { /* Scan o. ä. */ }
          const r = text.trim().length > 40 ? parseRechnung(text, { absender: sender }) : { ueberweisen: false, grund: "kein Text (Scan)" } as any;
          const entry: any = { ts: now, day, sender, file: up?.name || name, link: up?.webUrl || "", folder: `${y}-${mo} ${MON[+mo - 1]}`, grund: r.grund, betrag: r.betrag ?? null, nr: r.nr || "", abgelegt: !!up };
          if (r.ueberweisen) {
            const dup = Z.list.some((z: any) => (r.nr && String(z.zweck || "").includes(r.nr) && Math.abs(+z.betrag - r.betrag) < 0.01) || (z.iban === r.iban && Math.abs(+z.betrag - r.betrag) < 0.01 && (!r.nr || String(z.zweck || "").includes(r.nr))) || z.datei === entry.file);
            if (dup) entry.grund = "schon in der Liste";
            else {
              const zweck = (`Rechnung ${r.nr || ""}` + (r.kunde ? ` Kunden-Nr. ${r.kunde}` : "")).trim().slice(0, 140);
              Z.list.push({ id: "z-a" + hash(m.id + a.id), ts: now, empf: r.empf || sender, iban: r.iban, ...(r.bic ? { bic: r.bic } : {}), betrag: r.betrag, zweck: zweck === "Rechnung" ? `Rechnung vom ${day.split("-").reverse().join(".")}` : zweck, ...(r.faellig ? { faellig: r.faellig } : {}), datei: entry.file, link: entry.link, status: "offen", src: "app" });
              neu++; entry.grund = "Überweisung angelegt";
            }
          } else if (/IBAN|Betrag|Scan/.test(r.grund) && !/Gutschrift/i.test(a.name || "")) {
            todo.push(`Rechnung von ${sender}${r.nr ? " Nr. " + r.nr : ""}: ${r.grund} – bitte ansehen, ob überwiesen werden muss`);
          }
          log.unshift(entry);
        }
      }
      done.add(m.id);
    }
    if (neu) await kvSet("zahlungen", Z);
    if (todo.length) { CL.list = [...todo.slice(0, 8).map((t) => ({ ts: now, task: "Rechnungen", text: t.slice(0, 140), todo: true })), ...(CL.list || [])].slice(0, 60); await kvSet("claude_log", CL); }
    await kvSet("rechnung_log", log.slice(0, 200));
    await kvSet("rechnung_state", { since: now, done: [...done].slice(-400) });
    return Response.json({ geprueft: res?.value?.length || 0, abgelegt, ueberweisungen: neu, todo: todo.length, ablageFehler });
  } catch (e) { console.error(e); return Response.json({ error: String(e).slice(0, 300) }, { status: 500 }); }
}
