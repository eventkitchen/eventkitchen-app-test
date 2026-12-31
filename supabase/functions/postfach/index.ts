// Event Kitchen V2 (Testprojekt): Postfach automatisch auswerten – ohne Claude-Chat, ohne Mac (Mathis 30.12.).
// Aufruf stündlich per pg_cron (Header x-cron). Läuft nur, wenn Microsoft-Zugang (MS_TENANT, MS_CLIENT, MS_SECRET)
// gesetzt ist. Mit ANTHROPIC_API_KEY wertet Haiku aus, ohne Schlüssel (kostenlos) feste Regeln.
// Was passiert:
//  - neue Mails im Posteingang und in „Gesendete Elemente“ seit dem letzten Lauf lesen (nur lesen, nie senden, nie löschen)
//  - Mails einem Event zuordnen (Absender-Adresse/Domain aus dem Bewerbungsblatt evk, Agenturen, Eventname)
//  - mit Claude Haiku auswerten: Art (Zusage/Absage/Warteliste/Rückfrage/Info …), kurzer Inhalt, Fristen, ob eine Antwort erwartet wird
//  - in die App schreiben: evinfo[id].bew (kurz, verlauf, offen), evinfo[id].fristen, evk[id].rueck, events stat (nur eindeutig)
//  - wichtige Dinge als Meldung (kv claude_log, todo) → kommt über die Funktion „meldung“ als Push
// Entwürfe zählen nie als gesendet. Keine Bankdaten, keine Mitarbeiterdaten werden gespeichert.
const BASE = Deno.env.get("SUPABASE_URL")!, SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json" };
const MS = { tenant: Deno.env.get("MS_TENANT"), client: Deno.env.get("MS_CLIENT"), secret: Deno.env.get("MS_SECRET"), user: Deno.env.get("MS_USER") || "info@eventkitchen.net" };
const AKEY = Deno.env.get("ANTHROPIC_API_KEY");
const MODEL = "claude-haiku-5-5";
const AGENTUREN: Record<string, string[]> = { "gastrogang.de": ["southside", "taubertal", "summer breeze"] };

async function q(path: string, init: RequestInit = {}) {
  const r = await fetch(`${BASE}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
}
const kvGet = async (k: string) => ((await q(`kv?select=v&k=eq.${encodeURIComponent(k)}`)) as any[])[0]?.v;
const kvSet = (k: string, v: unknown) => q("kv?on_conflict=k", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify([{ k, st: "chef", v }]) });
const iso = (d = new Date()) => d.toISOString().replace(/\.\d+Z$/, "Z");
const dm = (d: string) => d.slice(8, 10) + "." + d.slice(5, 7) + ".";

let msTok: string | null = null;
async function graph(path: string) {
  if (!msTok) {
    const r = await fetch(`https://login.microsoftonline.com/${String(MS.tenant).trim()}/oauth2/v2.0/token`, { method: "POST", body: new URLSearchParams({ client_id: String(MS.client).trim(), client_secret: String(MS.secret).trim(), grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error("ms-token " + r.status + " " + String(j.error_description || j.error || "").split("\r")[0].slice(0, 160)); }
    msTok = (await r.json()).access_token;
  }
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MS.user)}${path}`, { headers: { Authorization: `Bearer ${msTok}`, Prefer: 'outlook.body-content-type="text", outlook.timezone="Europe/Berlin"' } });
  if (!r.ok) throw new Error("graph " + r.status + " " + (await r.text()).slice(0, 160));
  return r.json();
}

// Haiku: Mail auswerten, Antwort als Werkzeug-Aufruf (sicheres JSON)
async function auswerten(mail: any, kandidaten: any[], gesendet: boolean) {
  const tool = {
    name: "ergebnis", description: "Auswertung der Mail",
    input_schema: { type: "object", properties: {
      event_ids: { type: "array", items: { type: "string" }, description: "IDs der Events aus der Liste, um die es geht (leer, wenn keins)" },
      art: { type: "string", enum: ["zusage", "absage", "warteliste", "rueckfrage", "unterlagen", "vertrag", "info", "eingang", "bewerbung", "antwort_von_uns", "sonstiges"] },
      kurz: { type: "string", description: "Was steht drin, 1 Satz, max. 120 Zeichen, eigene Worte, ohne Bankdaten" },
      erwartet_antwort: { type: "boolean", description: "Erwartet der Absender eine Antwort oder Handlung von uns?" },
      fristen: { type: "array", items: { type: "object", properties: { was: { type: "string" }, bis: { type: "string", description: "JJJJ-MM-TT" } }, required: ["was", "bis"] }, description: "Nur ausdrücklich genannte Fristen/Deadlines mit Datum (z. B. Unterlagen, Versicherungsnachweis, Formular, Zahlung, Anmeldung)" },
    }, required: ["event_ids", "art", "kurz", "erwartet_antwort", "fristen"] },
  };
  const liste = kandidaten.map((e) => `${e.id}: ${e.n}${e.ort ? " (" + e.ort + ")" : ""}`).join("\n");
  const text = `Firma: Frank & Lamerdin Event Kitchen GbR (mobile Gastro, Dinnele/Holzofenpizza). ${gesendet ? "Diese Mail haben WIR gesendet." : "Diese Mail haben wir bekommen."}\nHeute: ${new Date().toISOString().slice(0, 10)}\nEvents:\n${liste}\n\nBetreff: ${mail.subject}\nVon: ${mail.from?.emailAddress?.name} <${mail.from?.emailAddress?.address}>\nDatum: ${mail.receivedDateTime || mail.sentDateTime}\n\n${String(mail.body?.content || mail.bodyPreview || "").replace(/\s+\n/g, "\n").slice(0, 6000)}`;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST", headers: { "x-api-key": AKEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 600, tools: [tool], tool_choice: { type: "tool", name: "ergebnis" },
      system: "Du wertest Geschäfts-Mails zu Festival-/Markt-Bewerbungen aus. Nur Fakten aus der Mail, nichts erfinden. Zitierte ältere Mails im Verlauf nicht als neue Fristen werten. Daten im Format JJJJ-MM-TT.",
      messages: [{ role: "user", content: text }] }),
  });
  if (!r.ok) throw new Error("anthropic " + r.status + " " + (await r.text()).slice(0, 160));
  const j = await r.json();
  return j.content?.find((c: any) => c.type === "tool_use")?.input || null;
}

// Kostenlos ohne Claude-Schlüssel (Mathis 31.12.): Regeln statt KI. Status wird NICHT automatisch geändert,
// sondern nur als Meldung „bitte prüfen“ gemeldet; die tägliche Aufgabe „Event-Infos“ bestätigt.
function ohneZitat(t: string) {
  const s = String(t || "").replace(/\r/g, "");
  const cut = s.search(/\n\s*(Von:|From:|Gesendet:|-{3,}\s*Original|Am .{5,80}schrieb|On .{5,80}wrote)/i);
  return (cut > 0 ? s.slice(0, cut) : s).trim();
}
function regeln(mail: any, kandidaten: any[], gesendet: boolean) {
  const body = ohneZitat(mail.body?.content || mail.bodyPreview || "");
  const t = (String(mail.subject || "") + "\n" + body).toLowerCase();
  // Event zuordnen: Name im Text, sonst eindeutiger Kandidat
  let ids = kandidaten.filter((e) => String(e.n).length > 3 && t.includes(String(e.n).toLowerCase())).map((e) => e.id);
  const byName = ids.length === 1;
  if (!ids.length && kandidaten.length === 1) ids = [kandidaten[0].id];
  let art = "info";
  if (gesendet) art = /bewerbung|bewerben/.test(t) ? "bewerbung" : "antwort_von_uns";
  else if (/warteliste|nachrückliste|nachrücker/.test(t)) art = "warteliste";
  else if (/leider|absage|nicht berücksichtig|keine zusage|nicht zum zug|absagen müssen|nicht anbieten können|kein platz/.test(t)) art = "absage";
  else if (/vertrag/.test(String(mail.subject || "").toLowerCase())) art = "vertrag";
  else if (/zusage|zugesagt|teilnahmebestätigung|freuen uns.{0,40}(dabei|begrüßen|zusammenarbeit)|herzlich willkommen/.test(t)) art = "zusage";
  else if (/unterlagen|nachweis|formular|bitte (senden|schicken|füllen)/.test(t)) art = "unterlagen";
  else if (/\?/.test(body)) art = "rueckfrage";
  // Fristen: Datum in der Nähe von „bis / spätestens / Frist / Deadline“
  const fristen: any[] = [];
  const jahr = new Date().getFullYear();
  for (const s of body.split(/(?<=[.!?\n])\s+/)) {
    if (!/(bis|spätestens|frist|deadline|einsendeschluss|abgabe)/i.test(s)) continue;
    const m = s.match(/(\d{1,2})\.\s?(\d{1,2})\.(\s?(\d{2,4}))?/);
    if (!m) continue;
    let y = m[4] ? Number(m[4]) : jahr; if (y < 100) y += 2000;
    const dd = String(m[1]).padStart(2, "0"), mm = String(m[2]).padStart(2, "0");
    if (Number(mm) < 1 || Number(mm) > 12 || Number(dd) < 1 || Number(dd) > 31) continue;
    let bis = `${y}-${mm}-${dd}`;
    if (!m[4] && bis < new Date().toISOString().slice(0, 10)) bis = `${y + 1}-${mm}-${dd}`;
    fristen.push({ was: s.replace(/\s+/g, " ").trim().slice(0, 120) + " (automatisch erkannt – bitte prüfen)", bis });
  }
  const erster = body.replace(/^(hallo|liebe|lieber|sehr geehrte|guten tag|hi|moin)[^\n]*\n+/i, "").split(/(?<=[.!?])\s+|\n/).find((x) => x.trim().length > 15) || "";
  const kurz = `${String(mail.subject || "").slice(0, 60)}${erster ? " – " + erster.trim() : ""}`.replace(/\s+/g, " ").slice(0, 120);
  // Eindeutig genug für automatische Statusänderung (Mathis 31.12.: App soll selbst übernehmen): Event per Name erkannt + klare Formulierung
  const sicher = !gesendet && byName && (
    (art === "absage" && /(leider|bedauerlicherweise).{0,120}(absagen|absage|nicht berücksichtig|keine zusage|nicht zum zug|kein(en)? platz|nicht anbieten)/.test(t)) ||
    (art === "warteliste" && /(auf (die|unsere) (warteliste|nachrückliste)|warteliste gesetzt|nachrücker)/.test(t)) ||
    (art === "zusage" && /(hiermit (bestätigen|sagen) wir|teilnahmebestätigung|zusage für|wir freuen uns.{0,60}(zusage|euch dabei|sie dabei|dabei zu haben|als (aussteller|gastronom|händler)))/.test(t)));
  return { event_ids: ids, art, kurz, erwartet_antwort: !gesendet && ["rueckfrage", "unterlagen", "vertrag"].includes(art), fristen, regel: true, sicher };
}

Deno.serve(async (req) => {
  const tok = ((await q("app_secret?select=v&k=eq.cron_token")) as any[])[0]?.v;
  if (!tok || req.headers.get("x-cron") !== tok) return new Response("forbidden", { status: 403 });
  if (!MS.tenant || !MS.client || !MS.secret) return Response.json({ skipped: "Microsoft-Zugang fehlt" });
  try {
    const st = (await kvGet("postfach_state")) || { since: iso(new Date(Date.now() - 864e5)), done: [] as string[] };
    const done = new Set<string>(st.done || []), started = iso();
    const head = (await q("kv?select=k,v&k=in.(events,evk,evinfo)")) as any[];
    const events: any[] = (head.find((x) => x.k === "events")?.v?.list || []).filter((e: any) => e?.id && /^ev\d{4}$/.test(e.id));
    const evk: Record<string, any> = head.find((x) => x.k === "evk")?.v || {};
    const evinfo: Record<string, any> = head.find((x) => x.k === "evinfo")?.v || {};
    // Absender-Domains je Event (aus Bewerbungsblatt und Kontakten)
    const dom = (m: string) => String(m || "").toLowerCase().split("@")[1] || "";
    const byDom: Record<string, Set<string>> = {};
    for (const e of events) {
      const ms = [evk[e.id]?.mail, ...((evinfo[e.id]?.kontakte || []).map((c: any) => c.mail))].filter(Boolean);
      for (const m of ms) { const d = dom(m); if (d && !/gmail|gmx|web\.de|t-online|outlook|hotmail|yahoo|icloud/.test(d)) (byDom[d] ||= new Set()).add(e.id); }
    }
    for (const [d, names] of Object.entries(AGENTUREN)) for (const e of events) if (names.some((n) => String(e.n).toLowerCase().includes(n))) (byDom[d] ||= new Set()).add(e.id);
    const kandidatenFuer = (m: any, gesendet: boolean) => {
      const adr = gesendet ? (m.toRecipients || []).map((x: any) => x.emailAddress?.address) : [m.from?.emailAddress?.address];
      const ids = new Set<string>();
      for (const a of adr) for (const id of byDom[dom(a)] || []) ids.add(id);
      const txt = (m.subject + " " + (m.bodyPreview || "")).toLowerCase();
      for (const e of events) if (String(e.n).length > 3 && txt.includes(String(e.n).toLowerCase())) ids.add(e.id);
      return [...ids];
    };
    const sel = "$select=id,subject,from,toRecipients,receivedDateTime,sentDateTime,bodyPreview,body,webLink,isDraft&$top=40&$orderby=receivedDateTime asc";
    const inbox = (await graph(`/mailFolders/inbox/messages?$filter=receivedDateTime ge ${st.since}&${sel}`))?.value || [];
    const sent = (await graph(`/mailFolders/sentitems/messages?$filter=sentDateTime ge ${st.since}&${sel.replace("receivedDateTime asc", "sentDateTime asc")}`))?.value || [];
    const changes: string[] = [], log: any[] = [];
    let n = 0;
    const statSet: Record<string, string> = {};
    for (const [m, gesendet] of [...inbox.map((x: any) => [x, false]), ...sent.map((x: any) => [x, true])] as [any, boolean][]) {
      if (done.has(m.id) || m.isDraft) { done.add(m.id); continue; }
      const ids = kandidatenFuer(m, gesendet);
      if (!ids.length) { done.add(m.id); continue; }
      if (n >= 25) break; // Rest im nächsten Lauf
      n++;
      const kand = events.filter((e) => ids.includes(e.id));
      const a: any = AKEY ? await auswerten(m, kand, gesendet) : regeln(m, kand, gesendet);
      done.add(m.id);
      if (!a || !Array.isArray(a.event_ids)) continue;
      const d = String(m.receivedDateTime || m.sentDateTime || "").slice(0, 10);
      const link = /^https:\/\/outlook\.office/.test(m.webLink || "") ? m.webLink : "";
      for (const id of a.event_ids.filter((x: string) => ids.includes(x))) {
        const I = evinfo[id] = evinfo[id] || {};
        const B = I.bew = I.bew || {};
        const vl: any[] = B.verlauf = Array.isArray(B.verlauf) ? B.verlauf : [];
        if (link && vl.some((x) => x.link === link)) continue;
        vl.push({ d, art: gesendet ? "wir" : "antwort", von: gesendet ? "Wir" : String(m.from?.emailAddress?.name || "").slice(0, 40), kurz: String(a.kurz || "").slice(0, 120), link });
        vl.sort((x, y) => (x.d || "") < (y.d || "") ? -1 : 1); if (vl.length > 15) vl.splice(0, vl.length - 15);
        // Regel-Modus: gepflegten Stand (kurz/offen) nicht überschreiben – nur „wir haben geantwortet“ ist sicher
        if (gesendet) B.offen = false; else if (!a.regel) B.offen = !!a.erwartet_antwort; else if (a.erwartet_antwort) B.offen = true;
        if (!a.regel) B.kurz = `${dm(d)}: ${String(a.kurz || "").slice(0, 160)}${B.offen ? " – Antwort von uns nötig." : ""}`;
        else if (!gesendet) B.kurz = `${dm(d)}: neue Mail „${String(m.subject || "").slice(0, 70)}“ – noch nicht geprüft. ${String(B.kurz || "").replace(/^\d\d\.\d\d\.: neue Mail .*?noch nicht geprüft\. /, "")}`.slice(0, 300);
        B.ts = iso();
        I.quellen = Array.isArray(I.quellen) ? I.quellen : [];
        if (link && !I.quellen.some((x: any) => x.link === link)) I.quellen.push({ betreff: String(m.subject || "").slice(0, 120), von: gesendet ? "Wir" : m.from?.emailAddress?.name, d: dm(d) + d.slice(0, 4), link });
        const fr: any[] = I.fristen = Array.isArray(I.fristen) ? I.fristen : [];
        for (const f of a.fristen || []) {
          if (!f?.was || !/^\d{4}-\d\d-\d\d$/.test(f.bis || "") || f.bis < new Date(Date.now() - 864e5).toISOString().slice(0, 10)) continue;
          if (fr.some((x) => x.bis === f.bis && String(x.was).toLowerCase() === String(f.was).toLowerCase())) continue;
          fr.push({ id: "f" + Date.now().toString(36) + fr.length, was: String(f.was).slice(0, 140), bis: f.bis, erledigt: false, quelle: { betreff: m.subject, d, link } });
          log.push({ text: `Frist ${events.find((e) => e.id === id)?.n}: ${String(f.was).slice(0, 70)} bis ${dm(f.bis)}`, todo: true });
        }
        I.ts = iso();
        if (!a.regel || !gesendet) evk[id] = { ...(evk[id] || {}), rueck: `${dm(d)}: ${String(a.kurz || "").slice(0, 140)}` };
        if (gesendet && a.art === "bewerbung" && !evk[id].sent) evk[id].sent = d;
        if (!gesendet) {
          const cur = events.find((e) => e.id === id)?.stat;
          const neu = a.art === "absage" ? "abgesagt" : a.art === "warteliste" ? "warte" : (a.art === "zusage" || a.art === "vertrag") ? "zugesagt" : "";
          if (neu && neu !== cur && !(cur === "zugesagt" && neu !== "abgesagt")) {
            if (a.regel && a.sicher && neu !== "zugesagt" || (a.regel && a.sicher && neu === "zugesagt" && cur !== "abgesagt")) { statSet[id] = neu; changes.push(`${events.find((e) => e.id === id)?.n}: ${cur || "offen"} → ${neu}`); log.push({ text: `${events.find((e) => e.id === id)?.n}: Status automatisch auf „${neu === "abgesagt" ? "abgesagt" : neu === "warte" ? "Warteliste" : "zugesagt"}“ gesetzt (Mail vom ${dm(d)}) – falls falsch, in der App ändern`, todo: false }); }
            else if (a.regel) log.push({ text: `Bitte prüfen – ${events.find((e) => e.id === id)?.n}: sieht nach ${a.art === "absage" ? "Absage" : a.art === "warteliste" ? "Warteliste" : "Zusage"} aus`, todo: true });
            else { statSet[id] = neu; changes.push(`${events.find((e) => e.id === id)?.n}: ${cur || "offen"} → ${neu}`); }
          }
          if (["zusage", "absage", "warteliste", "rueckfrage", "unterlagen", "vertrag"].includes(a.art) || a.erwartet_antwort)
            log.push({ text: `${events.find((e) => e.id === id)?.n}: ${String(a.kurz).slice(0, 90)}`, todo: true });
        }
      }
    }
    // schreiben (Änderungen der Mathis-Daten bleiben erhalten: nur betroffene Einträge werden ersetzt)
    const cur = (await q("kv?select=k,v&k=in.(events,evk,evinfo)")) as any[];
    const ei = cur.find((x) => x.k === "evinfo")?.v || {}, ek = cur.find((x) => x.k === "evk")?.v || {}, ev = cur.find((x) => x.k === "events")?.v || { list: [] };
    const touched = new Set<string>(Object.keys(evinfo).filter((id) => evinfo[id]?.ts && evinfo[id].ts >= started));
    for (const id of touched) { ei[id] = { ...(ei[id] || {}), bew: evinfo[id].bew, fristen: evinfo[id].fristen, quellen: evinfo[id].quellen, ts: evinfo[id].ts }; ek[id] = { ...(ek[id] || {}), rueck: evk[id]?.rueck, ...(evk[id]?.sent ? { sent: evk[id].sent } : {}) }; }
    if (touched.size) { await kvSet("evinfo", ei); await kvSet("evk", ek); }
    if (Object.keys(statSet).length) await kvSet("events", { ...ev, list: (ev.list || []).map((e: any) => statSet[e?.id] ? { ...e, stat: statSet[e.id] } : e) });
    if (log.length) {
      const cl = (await kvGet("claude_log")) || { list: [] };
      const now = iso();
      await kvSet("claude_log", { list: [...log.slice(0, 6).map((x) => ({ ts: now, task: "Postfach", text: x.text.slice(0, 120), todo: x.todo })), ...(cl.list || [])].slice(0, 60) });
    }
    await kvSet("postfach_state", { since: n >= 25 ? st.since : started, done: [...done].slice(-800), last: { ts: started, mails: inbox.length + sent.length, ausgewertet: n, events: touched.size, status: changes } });
    return Response.json({ ausgewertet: n, events: touched.size, status: changes, meldungen: log.length });
  } catch (e) { console.error(e); return Response.json({ error: String(e) }, { status: 500 }); }
});
