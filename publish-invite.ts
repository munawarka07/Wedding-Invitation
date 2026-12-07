// Saves a wedding invitation into the GitHub repo as  i/<link-name>/  and publishes it as <link-name>.netlify.app
//
// Secrets (Supabase → Edge Functions → Secrets):
//   GITHUB_TOKEN  fine-grained token with "Contents: Read and write" on the repo   (required)
//   ACCESS_CODE   the code you give to people who may publish                       (required)
//   NETLIFY_TOKEN Netlify personal access token (for <link-name>.netlify.app links)
//   GITHUB_REPO   owner/name, default munawarka07/Wedding-Invitation
//   GITHUB_BRANCH default main
//   PAGES_BASE    default https://munawar.in/Wedding-Invitation/  (only used when there is no Netlify key)
import { encodeBase64, decodeBase64 } from "jsr:@std/encoding@1/base64";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const env = (k: string, d = "") => Deno.env.get(k) || d;
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const SONG_TYPES: Record<string, string> = {
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/aac": "aac",
  "audio/ogg": "ogg", "audio/wav": "wav", "audio/x-wav": "wav", "audio/webm": "webm", "audio/flac": "flac",
};

async function sha1(b: Uint8Array) {
  const d = await crypto.subtle.digest("SHA-1", b);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function netlify(token: string, path: string, init: RequestInit = {}) {
  return await fetch("https://api.netlify.com/api/v1" + path, { ...init, headers: { Authorization: "Bearer " + token, ...(init.headers || {}) } });
}
async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  const TOKEN = env("GITHUB_TOKEN"), CODE = env("ACCESS_CODE"), NTOKEN = env("NETLIFY_TOKEN");
  const REPO = env("GITHUB_REPO", "munawarka07/Wedding-Invitation");
  const BRANCH = env("GITHUB_BRANCH", "main");
  const BASE = env("PAGES_BASE", "https://munawar.in/Wedding-Invitation/");
  if (!TOKEN || !CODE) return json({ error: "The publishing service isn't set up yet (missing GitHub key or access code)." }, 503);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const { code, action = "publish", slug, editKey, data, song, songType, keepSong, ogImage } = body || {};

  const ghx = (path: string, init: RequestInit = {}, raw = false) => fetch("https://api.github.com" + path, {
    ...init, headers: { Authorization: "Bearer " + TOKEN, Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "wedding-invitation-publisher", ...(init.body ? { "Content-Type": "application/json" } : {}) } });

  // ----- daily clean-up: removes only invitations whose date has passed (safe for anyone to trigger) -----
  if (action === "cleanup") {
    const today = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10); // Dubai date
    const lr = await ghx(`/repos/${REPO}/contents/i?ref=${BRANCH}`);
    if (!lr.ok) return json({ ok: true, removed: [] });
    const dirs = (await lr.json()).filter((f: any) => f.type === "dir").map((f: any) => f.path);
    const del: any[] = [], removed: string[] = [];
    for (const d of dirs) {
      const mr = await ghx(`/repos/${REPO}/contents/${d}/meta.json?ref=${BRANCH}`, {}, true);
      if (!mr.ok) continue;
      const meta = await mr.json().catch(() => null);
      if (!meta?.deleteAfter || today < meta.deleteAfter) continue;
      if (NTOKEN && meta.netlifySite) await netlify(NTOKEN, `/sites/${meta.netlifySite}`, { method: "DELETE" }).catch(() => null);
      const fr = await ghx(`/repos/${REPO}/contents/${d}?ref=${BRANCH}`);
      if (fr.ok) for (const f of await fr.json()) del.push({ path: f.path, mode: "100644", type: "blob", sha: null });
      removed.push(d.replace(/^i\//, ""));
    }
    if (del.length) {
      const head = (await (await ghx(`/repos/${REPO}/git/ref/heads/${BRANCH}`)).json()).object.sha;
      const baseTree = (await (await ghx(`/repos/${REPO}/git/commits/${head}`)).json()).tree.sha;
      const t = await (await ghx(`/repos/${REPO}/git/trees`, { method: "POST", body: JSON.stringify({ base_tree: baseTree, tree: del }) })).json();
      const c = await (await ghx(`/repos/${REPO}/git/commits`, { method: "POST", body: JSON.stringify({ message: "Remove past invitations: " + removed.join(", "), tree: t.sha, parents: [head] }) })).json();
      await ghx(`/repos/${REPO}/git/refs/heads/${BRANCH}`, { method: "PATCH", body: JSON.stringify({ sha: c.sha }) });
    }
    return json({ ok: true, today, removed });
  }

  if (typeof code !== "string" || code.trim() !== CODE) return json({ error: "That access code isn't right." }, 401);
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{2,60}$/.test(slug))
    return json({ error: "The link name can only use small letters, numbers and dashes (3–60 characters)." }, 400);
  if (typeof editKey !== "string" || editKey.length < 16) return json({ error: "Missing edit key" }, 400);

  const gh = ghx;

  // ----- host the generator itself on Netlify (needs the access code) -----
  if (action === "site") {
    if (!NTOKEN) return json({ error: "No Netlify key yet" }, 503);
    const name = String(body.name || slug);
    const fr = await ghx(`/repos/${REPO}/contents/index.html?ref=${BRANCH}`, {}, true);
    if (!fr.ok) return json({ error: "Generator file missing" }, 500);
    const bytes = new TextEncoder().encode(await fr.text());
    let siteId = "";
    const ex = await netlify(NTOKEN, `/sites/${name}.netlify.app`);
    if (ex.ok) siteId = (await ex.json()).id;
    else {
      const cr = await netlify(NTOKEN, "/sites", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
      if (!cr.ok) return json({ error: "taken", status: cr.status }, 409);
      siteId = (await cr.json()).id;
    }
    const h = await sha1(bytes);
    const dep = await (await netlify(NTOKEN, `/sites/${siteId}/deploys`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ files: { "/index.html": h } }) })).json();
    if ((dep.required || []).length) await netlify(NTOKEN, `/deploys/${dep.id}/files/index.html`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes });
    return json({ ok: true, url: `https://${name}.netlify.app/` });
  }

  const dir = `i/${slug}`;
  const keyHash = await sha256(editKey);

  // Who owns this link name?
  let existing: any = null, existingFiles: string[] = [];
  const mr = await gh(`/repos/${REPO}/contents/${dir}/meta.json?ref=${BRANCH}`, {}, true);
  if (mr.status === 200) {
    existing = await mr.json().catch(() => null);
    if (!existing || existing.keyHash !== keyHash)
      return json({ error: "taken", message: "This link name is already used by another invitation." }, 409);
    const lr = await gh(`/repos/${REPO}/contents/${dir}?ref=${BRANCH}`);
    if (lr.ok) existingFiles = (await lr.json()).map((f: any) => f.path);
  } else if (mr.status !== 404) {
    return json({ error: "GitHub didn't answer (" + mr.status + "). Check the GitHub key." }, 502);
  }

  if (action === "check") return json({ ok: true, available: !existing, mine: !!existing, url: NTOKEN ? `https://${slug}.netlify.app/` : BASE + dir + "/" });

  // ----- remove (only the creator) -----
  const tree: any[] = [];
  if (action === "delete") {
    if (!existing) return json({ error: "Nothing to delete" }, 404);
    existingFiles.forEach((p) => tree.push({ path: p, mode: "100644", type: "blob", sha: null }));
    if (NTOKEN && existing.netlifySite) await netlify(NTOKEN, `/sites/${existing.netlifySite}`, { method: "DELETE" }).catch(() => null);
  } else {
    // ----- publish -----
    if (!data || typeof data !== "object" || Array.isArray(data)) return json({ error: "Missing invitation details" }, 400);
    const clean: any = { ...data };
    delete clean.preview; delete clean.song; clean.locked = true;
    const detailsSize = JSON.stringify(clean).length;
    if (detailsSize > 1_500_000) return json({ error: "The details are too large (is the photo very big?)." }, 413);

    // song
    let songPath = "";
    if (typeof song === "string" && song.length) {
      if (song.length > 15_000_000) return json({ error: "The song is too large. Please use one under 10 MB." }, 413);
      if (!/^[A-Za-z0-9+/=\s]+$/.test(song.slice(0, 2000))) return json({ error: "The song file couldn't be read." }, 400);
      const ext = SONG_TYPES[String(songType || "").toLowerCase()] || "mp3";
      songPath = `${dir}/song.${ext}`;
      const br = await gh(`/repos/${REPO}/git/blobs`, { method: "POST", body: JSON.stringify({ content: song, encoding: "base64" }) });
      if (!br.ok) return json({ error: "Couldn't upload the song to GitHub (" + br.status + ")." }, 502);
      tree.push({ path: songPath, mode: "100644", type: "blob", sha: (await br.json()).sha });
      clean.song = songPath.split("/").pop();
    } else if (keepSong && existing?.song && existingFiles.includes(`${dir}/${existing.song}`)) {
      songPath = `${dir}/${existing.song}`;
      clean.song = existing.song;
    } else {
      clean.song = "";
    }
    existingFiles.filter((p) => /\/song\.[a-z0-9]+$/.test(p) && p !== songPath)
      .forEach((p) => tree.push({ path: p, mode: "100644", type: "blob", sha: null }));

    // invitation page from the template in the repo
    const tr = await gh(`/repos/${REPO}/contents/invite-template.html?ref=${BRANCH}`, {}, true);
    if (!tr.ok) return json({ error: "The invitation template is missing from the repo." }, 500);
    const tpl = await tr.text();
    let html = tpl.replace("__DATA__", () => JSON.stringify(clean, null, 2).replace(/</g, "\\u003c"));

    // WhatsApp / social link preview: title, description and the monogram picture
    const siteUrl = NTOKEN ? `https://${slug}.netlify.app/` : `${BASE}${dir}/`;
    let ogBytes: Uint8Array | null = null;
    if (typeof ogImage === "string" && ogImage.length > 100 && ogImage.length < 2_000_000 && /^[A-Za-z0-9+/=\s]+$/.test(ogImage.slice(0, 500)))
      ogBytes = decodeBase64(ogImage.replace(/\s/g, ""));
    const hasOg = !!ogBytes || !!(existing?.ogImage && existingFiles.includes(`${dir}/preview.jpg`));
    const att = (v: string) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    const ogTitle = `${clean.bride || ""} & ${clean.groom || ""} Wedding`;
    const ogDesc = `You are cordially invited to the wedding of ${clean.bride || ""} & ${clean.groom || ""}` + (clean.event1Date ? ` · ${clean.event1Date}` : "");
    const ogTags = `<title>${att(ogTitle)}</title>
<meta property="og:type" content="website">
<meta property="og:site_name" content="Wedding Invitation">
<meta property="og:title" content="${att(ogTitle)}">
<meta property="og:description" content="${att(ogDesc)}">
<meta property="og:url" content="${att(siteUrl)}">` + (hasOg ? `
<meta property="og:image" content="${att(siteUrl)}preview.jpg?v=${Date.now()}">
<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="1200">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${att(siteUrl)}preview.jpg">` : "");
    html = html.replace("<title>Wedding Invitation</title>", () => ogTags)
               .replace('<meta name="description" content="You are warmly invited to our wedding.">', () => `<meta name="description" content="${att(ogDesc)}">`);
    if (ogBytes) {
      const ob = await gh(`/repos/${REPO}/git/blobs`, { method: "POST", body: JSON.stringify({ content: encodeBase64(ogBytes), encoding: "base64" }) });
      if (ob.ok) tree.push({ path: `${dir}/preview.jpg`, mode: "100644", type: "blob", sha: (await ob.json()).sha });
    }
    const hb = await gh(`/repos/${REPO}/git/blobs`, { method: "POST", body: JSON.stringify({ content: encodeBase64(new TextEncoder().encode(html)), encoding: "base64" }) });
    if (!hb.ok) return json({ error: "Couldn't save the invitation (" + hb.status + ")." }, 502);
    tree.push({ path: `${dir}/index.html`, mode: "100644", type: "blob", sha: (await hb.json()).sha });

    // ---- Netlify: <link-name>.netlify.app ----
    let netlifySite = existing?.netlifySite || "", netlifyUrl = "", netlifySongSha = existing?.netlifySongSha || "", netlifyOgSha = existing?.netlifyOgSha || "";
    if (NTOKEN) {
      if (!netlifySite) {
        const cr = await netlify(NTOKEN, "/sites", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: slug }) });
        if (cr.status === 422) return json({ error: "taken", message: `The link ${slug}.netlify.app is already taken. Please try a slightly different name.` }, 409);
        if (!cr.ok) return json({ error: "Netlify didn't accept the site (" + cr.status + ")." }, 502);
        netlifySite = (await cr.json()).id;
      }
      const htmlBytes = new TextEncoder().encode(html);
      const files: Record<string, string> = { "/index.html": await sha1(htmlBytes) };
      const bodies: Record<string, Uint8Array> = {}; bodies[files["/index.html"]] = htmlBytes;
      let songBytes: Uint8Array | null = null;
      if (typeof song === "string" && song.length) { songBytes = decodeBase64(song.replace(/\s/g, "")); netlifySongSha = await sha1(songBytes); }
      if (clean.song && netlifySongSha) { files["/" + clean.song] = netlifySongSha; if (songBytes) bodies[netlifySongSha] = songBytes; }
      if (!clean.song) netlifySongSha = "";
      if (ogBytes) { netlifyOgSha = await sha1(ogBytes); bodies[netlifyOgSha] = ogBytes; }
      if (hasOg && netlifyOgSha) files["/preview.jpg"] = netlifyOgSha;
      const dr = await netlify(NTOKEN, `/sites/${netlifySite}/deploys`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ files }) });
      if (!dr.ok) return json({ error: "Netlify deploy failed (" + dr.status + ")." }, 502);
      const dep = await dr.json();
      const shaToPath: Record<string, string> = {}; for (const [p, h] of Object.entries(files)) shaToPath[h] = p;
      for (const h of dep.required || []) {
        const b = bodies[h]; if (!b) return json({ error: "Please add the song again, then publish." }, 400);
        const ur = await netlify(NTOKEN, `/deploys/${dep.id}/files${shaToPath[h]}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: b });
        if (!ur.ok) return json({ error: "Netlify upload failed (" + ur.status + ")." }, 502);
      }
      for (let i = 0; i < 20; i++) {
        const st = await (await netlify(NTOKEN, `/deploys/${dep.id}`)).json();
        if (st.state === "ready") break;
        if (st.state === "error") return json({ error: "Netlify couldn't publish the site." }, 502);
        await new Promise((r) => setTimeout(r, 1000));
      }
      netlifyUrl = `https://${slug}.netlify.app/`;
    }

    // delete the day after the wedding (or after 120 days if no date)
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(clean.countdownDate || ""));
    let wedding = "", deleteAfter = "";
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    if (m) { wedding = `${m[1]}-${m[2]}-${m[3]}`; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + 1)); deleteAfter = fmt(d); }
    else { const d = new Date(); d.setUTCDate(d.getUTCDate() + 120); deleteAfter = fmt(d); }
    const meta = {
      slug, names: `${clean.bride || ""} & ${clean.groom || ""}`, weddingDate: wedding, deleteAfter,
      created: existing?.created || new Date().toISOString(), updated: new Date().toISOString(),
      song: clean.song || "", keyHash, netlifySite, netlifySongSha, url: netlifyUrl || `${BASE}${dir}/`,
      ogImage: hasOg, netlifyOgSha,
    };
    tree.push({ path: `${dir}/meta.json`, mode: "100644", type: "blob", content: JSON.stringify(meta, null, 2) + "\n" });
  }

  // one commit for everything (retry once if someone else committed at the same moment)
  for (let attempt = 0; attempt < 2; attempt++) {
    const rr = await gh(`/repos/${REPO}/git/ref/heads/${BRANCH}`);
    if (!rr.ok) return json({ error: "Couldn't read the repo branch (" + rr.status + ")." }, 502);
    const head = (await rr.json()).object.sha;
    const cr = await gh(`/repos/${REPO}/git/commits/${head}`);
    const baseTree = (await cr.json()).tree.sha;
    const nt = await gh(`/repos/${REPO}/git/trees`, { method: "POST", body: JSON.stringify({ base_tree: baseTree, tree }) });
    if (!nt.ok) return json({ error: "Couldn't prepare the files (" + nt.status + ")." }, 502);
    const msg = action === "delete" ? `Remove invitation ${slug}` : `${existing ? "Update" : "Add"} invitation ${slug}`;
    const nc = await gh(`/repos/${REPO}/git/commits`, { method: "POST", body: JSON.stringify({ message: msg, tree: (await nt.json()).sha, parents: [head] }) });
    if (!nc.ok) return json({ error: "Couldn't save the change (" + nc.status + ")." }, 502);
    const up = await gh(`/repos/${REPO}/git/refs/heads/${BRANCH}`, { method: "PATCH", body: JSON.stringify({ sha: (await nc.json()).sha }) });
    if (up.ok) {
      if (action === "delete") return json({ ok: true, deleted: true });
      const mt = tree.find((t) => t.path.endsWith("meta.json"));
      const mm = JSON.parse(mt.content);
      return json({ ok: true, url: mm.url, live: !!mm.netlifySite, deleteAfter: mm.deleteAfter, updated: !!existing });
    }
  }
  return json({ error: "GitHub was busy, please try again." }, 503);
});
