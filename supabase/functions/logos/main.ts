// Event Kitchen V2 (Testprojekt): Event-Logos als Profilbilder holen (Mathis 31.12.).
// Liest kv "logo_src" {id:[domain,...]} (Chef-Bereich), sucht je Website das beste quadratische Logo
// (apple-touch-icon > große Icons > Google-Favicon 256 > og:image), legt es im öffentlichen Storage-Bucket "logos" ab
// und schreibt kv "logos" {id:{u:url,v:stand}} (für alle lesbar – Logos sind öffentlich). Manuelle Logos (m:1) bleiben unangetastet.
// Aufruf mit Header x-cron (app_secret cron_token). Body optional {ids:[...], force:true}.
const BASE = Deno.env.get("SUPABASE_URL")!, SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SRK, Authorization: `Bearer ${SRK}` };
async function q(path: string, init: RequestInit = {}) {
  const r = await fetch(`${BASE}/rest/v1/${path}`, { ...init, headers: { ...H, "Content-Type": "application/json", ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
}
const kvGet = async (k: string) => ((await q(`kv?select=v&k=eq.${encodeURIComponent(k)}`)) as any[])[0]?.v;
const kvSet = (k: string, st: string, v: unknown) => q("kv?on_conflict=k", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify([{ k, st, v }]) });
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
async function get(url: string, ms = 8000) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  try { return await fetch(url, { signal: c.signal, redirect: "follow", headers: { "User-Agent": UA, Accept: "*/*" } }); } finally { clearTimeout(t); }
}
// Bildgröße aus den Kopfbytes (PNG, GIF, JPEG, ICO, WEBP); SVG = skalierbar (999)
function dims(b: Uint8Array, ct: string): number[] {
  const D = (w: number, h: number) => [Math.min(w, h), Math.max(w, h) / Math.max(1, Math.min(w, h))];
  try {
    if (ct.includes("svg") || new TextDecoder().decode(b.slice(0, 300)).includes("<svg")) return [999, 1];
    if (b[0] === 0x89 && b[1] === 0x50) return D((b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]), (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]));
    if (b[0] === 0x47 && b[1] === 0x49) return D(b[6] | b[7] << 8, b[8] | b[9] << 8);
    if (b[0] === 0 && b[1] === 0 && b[2] === 1) { let m = 0; for (let i = 0; i < (b[4] | b[5] << 8); i++) { const w = b[6 + i * 16] || 256; if (w > m) m = w; } return [m, 1]; }
    if (b[0] === 0x52 && b[8] === 0x57) { const f = String.fromCharCode(b[12], b[13], b[14], b[15]);
      if (f === "VP8X") return D(1 + (b[24] | b[25] << 8 | b[26] << 16), 1 + (b[27] | b[28] << 8 | b[29] << 16));
      if (f === "VP8 ") return D((b[26] | b[27] << 8) & 0x3fff, (b[28] | b[29] << 8) & 0x3fff);
      if (f === "VP8L") { const v = b[21] | b[22] << 8 | b[23] << 16 | b[24] << 24; return D((v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1); } }
    if (b[0] === 0xff && b[1] === 0xd8) { let i = 2; while (i < b.length - 9) { if (b[i] !== 0xff) { i++; continue; } const m = b[i + 1], L = b[i + 2] << 8 | b[i + 3];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return D(b[i + 5] << 8 | b[i + 6], b[i + 7] << 8 | b[i + 8]); i += 2 + L; } }
  } catch (_) { /* */ }
  return [0, 1];
}
async function img(url: string, max = 1_500_000) {
  try {
    const r = await get(url); if (!r.ok) return null;
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    const b = new Uint8Array(await r.arrayBuffer());
    if (b.length < 200 || b.length > max) return null;
    if (!/image|octet|icon/.test(ct) && !(b[0] === 0x89 || b[0] === 0xff || b[0] === 0x47 || (b[0] === 0 && b[2] === 1) || b[0] === 0x52)) return null;
    const [d, ar] = dims(b, ct); const type = ct.includes("svg") || d === 999 ? "image/svg+xml" : ct.startsWith("image/") ? ct.split(";")[0] : b[0] === 0x89 ? "image/png" : b[0] === 0xff ? "image/jpeg" : b[0] === 0 ? "image/x-icon" : "image/png";
    return { b, d, ar, type, url };
  } catch (_) { return null; }
}
const attr = (tag: string, a: string) => (tag.match(new RegExp(`\\b${a}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i")) || [])[2] ?? (tag.match(new RegExp(`\\b${a}\\s*=\\s*('([^']*)')`, "i")) || [])[2] ?? (tag.match(new RegExp(`\\b${a}\\s*=\\s*([^\\s>"']+)`, "i")) || [])[1] ?? "";

// Titelbilder (Mathis 31.12.): schöne breite Bilder/Muster je Event (og:image, twitter:image, große Bühnen-/Header-Bilder)
async function coverOf(domain: string) {
  const home = domain.startsWith("http") ? domain : "https://" + domain;
  let html = "", base = home;
  try { const r = await get(home, 10000); if (r.ok) { base = r.url; html = (await r.text()).slice(0, 600_000); } } catch (_) { /* */ }
  if (!html) return null;
  const C: { u: string; p: number }[] = []; const add = (h: string, p: number) => { if (!h || /^data:/.test(h)) return; try { C.push({ u: new URL(h.replace(/&amp;/g, "&").trim(), base).href, p }); } catch (_) { /* */ } };
  for (const t of html.match(/<meta\b[^>]*>/gi) || []) { const pr = (attr(t, "property") || attr(t, "name")).toLowerCase();
    if (pr === "og:image" || pr === "og:image:url" || pr === "og:image:secure_url") add(attr(t, "content"), 300); else if (pr === "twitter:image" || pr === "twitter:image:src") add(attr(t, "content"), 260); }
  for (const t of (html.match(/<img\b[^>]*>/gi) || []).slice(0, 60)) { const src = attr(t, "data-src") || attr(t, "src") || (attr(t, "srcset").split(",").pop() || "").trim().split(" ")[0];
    if (!src || /logo|icon|sponsor|partner|avatar|favicon|\.svg/i.test(src + attr(t, "class") + attr(t, "alt"))) continue;
    const w = +attr(t, "width") || 0; add(src, /hero|header|banner|key|visual|slider|stage|bg|background|cover/i.test(src + attr(t, "class")) ? 220 : w >= 800 ? 180 : 80); }
  for (const m of html.matchAll(/background(?:-image)?\s*:\s*url\((['"]?)([^'")]+)\1\)/gi)) if (!/logo|icon|sponsor/i.test(m[2])) add(m[2], 150);
  const seen = new Set<string>(); const L = C.filter((c) => !/borlabs|cookie|recaptcha|consent|placeholder|clear\.gif|spacer/i.test(c.u) && !seen.has(c.u) && seen.add(c.u)).sort((a, b) => b.p - a.p).slice(0, 8);
  let pick: any = null;
  for (const c of L) { const i = await img(c.u, 4_000_000); if (!i || i.type.includes("svg") || i.type.includes("icon")) continue;
    let sc = c.p + (i.d >= 600 ? 80 : i.d >= 350 ? 20 : -300); if (i.ar < 1.1) sc -= 40; if (i.ar > 3.2) sc -= 120;
    if (!pick || sc > pick.score) pick = { ...i, score: sc, src: c.u }; if (pick.score >= 380) break; }
  return pick && pick.score > 100 ? pick : null;
}
async function best(domain: string) {
  const home = domain.startsWith("http") ? domain : "https://" + domain;
  const cands: { u: string; p: number }[] = [];
  let html = "", base = home;
  try { const r = await get(home); if (r.ok) { base = r.url; html = (await r.text()).slice(0, 400_000); } } catch (_) { /* */ }
  for (const t of html.match(/<link\b[^>]*>/gi) || []) {
    const rel = attr(t, "rel").toLowerCase(), href = attr(t, "href"); if (!href) continue;
    let u: string; try { u = new URL(href.replace(/&amp;/g, "&"), base).href; } catch (_) { continue; }
    const sz = +(attr(t, "sizes").split(/[x ]/)[0]) || 0;
    if (rel.includes("apple-touch-icon")) cands.push({ u, p: 300 + (sz || 180) });
    else if (rel.includes("icon")) cands.push({ u, p: 100 + (sz || (/\.svg/i.test(u) ? 150 : 32)) });
  }
  for (const t of html.match(/<meta\b[^>]*>/gi) || []) {
    const pr = (attr(t, "property") || attr(t, "name")).toLowerCase();
    if (pr === "og:image" || pr === "msapplication-tileimage") { try { cands.push({ u: new URL(attr(t, "content").replace(/&amp;/g, "&"), base).href, p: pr === "og:image" ? 60 : 150 }); } catch (_) { /* */ } }
  }
  const host = new URL(base).hostname;
  cands.push({ u: `https://www.google.com/s2/favicons?domain=${host}&sz=256`, p: 90 });
  cands.push({ u: new URL("/apple-touch-icon.png", base).href, p: 250 });
  cands.push({ u: new URL("/favicon.ico", base).href, p: 20 });
  cands.sort((a, b) => b.p - a.p);
  let pick: any = null;
  for (const c of cands) {
    const i = await img(c.u); if (!i) continue;
    // Google liefert bei fehlendem Icon eine Weltkugel 16px → nur ab 64px; og:image nur wenn nichts Besseres
    let score = i.d >= 96 ? c.p + 50 : i.d >= 48 ? c.p : c.p - 200;
    if (i.ar > 1.25) score -= 260; // kein quadratisches Logo (Foto, Banner)
    if (i.b.length > 400_000) score -= 100;
    if (!pick || score > pick.score) pick = { ...i, score, src: c.u };
    if (pick.score >= 350) break;
  }
  return pick && pick.score > 0 ? pick : null;
}
Deno.serve(async (req) => {
  const tok = ((await q("app_secret?select=v&k=eq.cron_token")) as any[])[0]?.v;
  if (!tok || req.headers.get("x-cron") !== tok) return new Response("forbidden", { status: 403 });
  try {
    const body = await req.json().catch(() => ({}));
    if (body.covers) {
      const src: Record<string, string[]> = (await kvGet("logo_src")) || {}; const logos: Record<string, any> = (await kvGet("logos")) || {};
      const ids = (body.ids as string[]) || Object.keys(src); const out: Record<string, string> = {};
      const extra: Record<string, string[]> = body.urls || {};
      await Promise.all(ids.map(async (id) => {
        if (logos[id]?.cm && !body.force) { out[id] = "manuell"; return; }
        if (logos[id]?.c && !body.force && !extra[id]) { out[id] = "vorhanden"; return; }
        for (const d of [...(extra[id] || []), ...(src[id] || [])]) {
          const p = /\.(jpe?g|png|webp)(\?|$)/i.test(d) ? await img(d, 4_000_000).then((i) => i ? { ...i, src: d } : null) : await coverOf(d); if (!p) continue;
          const ext = p.type.includes("png") ? "png" : p.type.includes("webp") ? "webp" : "jpg"; const path = `c_${id}.${ext}`;
          const r = await fetch(`${BASE}/storage/v1/object/logos/${path}`, { method: "POST", headers: { ...H, "Content-Type": p.type, "x-upsert": "true", "Cache-Control": "max-age=86400" }, body: p.b });
          if (!r.ok) { out[id] = "speichern " + r.status; return; }
          logos[id] = { ...(logos[id] || {}), c: `${BASE}/storage/v1/object/public/logos/${path}`, cv: Date.now(), csrc: p.src, cpx: p.d, car: Math.round(p.ar * 100) / 100 };
          if (extra[id]) logos[id].cm = 1; out[id] = `${p.d}px ar${Math.round(p.ar * 100) / 100} ${p.src}`; return; }
        out[id] = "nichts gefunden";
      }));
      await kvSet("logos", "all", logos); return Response.json(out);
    }
    if (body.copy) { // vorhandene Logos zusätzlich unter /logos/<id> ablegen
      const lg: Record<string, any> = (await kvGet("logos")) || {}; const o: Record<string, number> = {};
      for (const [id, x] of Object.entries(lg)) { if (!x?.u || x.m) continue; const r = await fetch(x.u); if (!r.ok) { o[id] = r.status; continue; }
        const b = new Uint8Array(await r.arrayBuffer()); const w = await fetch(`${BASE}/storage/v1/object/logos/${id}`, { method: "POST", headers: { ...H, "Content-Type": r.headers.get("content-type") || "image/png", "x-upsert": "true", "Cache-Control": "max-age=86400" }, body: b }); o[id] = w.status; }
      return Response.json(o);
    }
    if (body.sheet) { // Kontrollbild: Logos als Base64 zurückgeben (nur mit Token)
      const lg: Record<string, any> = (await kvGet("logos")) || {}; const o: Record<string, string> = {};
      for (const [id, x] of Object.entries(lg)) { if (!x?.u) continue; const r = await fetch(x.u); const b = new Uint8Array(await r.arrayBuffer());
        let bin = ""; for (let i = 0; i < b.length; i += 8192) bin += String.fromCharCode(...b.subarray(i, i + 8192)); o[id] = (r.headers.get("content-type") || "") + ";" + btoa(bin); }
      return Response.json(o);
    }
    const src: Record<string, string[]> = (await kvGet("logo_src")) || {};
    // neue Events: Website aus Bewerbungsdaten (evk.web) und Mail-Domains der Event-Infos ableiten
    const evs: any[] = ((await kvGet("events")) || {}).list || [], evk = (await kvGet("evk")) || {}, evi = (await kvGet("evinfo")) || {};
    const FREE = /^(gmx|web|gmail|googlemail|outlook|hotmail|yahoo|t-online|icloud|me|aol|freenet|posteo|mail|office365|live|bluewin|gmx\.at)\./i;
    const SKIP = /(outlook\.office365|wikipedia|google|facebook|instagram|forms\.office|jotform|eventbrite|festivalhopper|regioactive|gastrogang|ra\.co|technoairlines|eventkitchen)/i;
    for (const e of evs) { if (!e?.id || src[e.id]) continue;
      const doms = new Set<string>(); const w = evk[e.id]?.web; if (w) { try { doms.add(new URL(w).hostname.replace(/^www\./, "")); } catch (_) { /* */ } }
      for (const m of JSON.stringify(evi[e.id] || {}).matchAll(/(?:@|https?:\/\/(?:www\.)?)([a-z0-9.-]+\.[a-z]{2,})/gi)) doms.add(m[1].toLowerCase());
      const L = [...doms].filter((d) => !FREE.test(d) && !SKIP.test(d)); if (L.length) src[e.id] = L.slice(0, 3); }
    await kvSet("logo_src", "chef", src);
    const logos: Record<string, any> = (await kvGet("logos")) || {};
    const ids = (body.ids as string[]) || Object.keys(src);
    const out: Record<string, string> = {};
    await Promise.all(ids.map(async (id) => {
      if (logos[id]?.m && !body.force) { out[id] = "manuell"; return; }
      if (logos[id] && !body.force) { out[id] = "vorhanden"; return; }
      for (const d of src[id] || []) {
        const p = await best(d); if (!p) continue;
        const ext = p.type.includes("svg") ? "svg" : p.type.includes("jpeg") ? "jpg" : p.type.includes("icon") ? "ico" : p.type.includes("webp") ? "webp" : p.type.includes("gif") ? "gif" : "png";
        const path = `${id}.${ext}`;
        const r = await fetch(`${BASE}/storage/v1/object/logos/${path}`, { method: "POST", headers: { ...H, "Content-Type": p.type, "x-upsert": "true", "Cache-Control": "max-age=86400" }, body: p.b });
        if (!r.ok) { out[id] = "speichern " + r.status; return; }
        // zusätzlich ohne Endung ablegen: die App lädt /logos/<id> direkt, auch ohne Datenabgleich und für Mitarbeiter
        await fetch(`${BASE}/storage/v1/object/logos/${id}`, { method: "POST", headers: { ...H, "Content-Type": p.type, "x-upsert": "true", "Cache-Control": "max-age=86400" }, body: p.b });
        logos[id] = { ...(logos[id] || {}), u: `${BASE}/storage/v1/object/public/logos/${path}`, v: Date.now(), px: p.d, von: p.src };
        out[id] = `${p.d}px ${p.src}`; return;
      }
      out[id] = "nichts gefunden";
    }));
    await kvSet("logos", "all", logos);
    return Response.json(out);
  } catch (e) { console.error(e); return Response.json({ error: String(e) }, { status: 500 }); }
});
