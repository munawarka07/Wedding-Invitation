// Saves a wedding invitation into the GitHub repo as  i/<link-name>/
//   index.html  – the invitation, built from invite-template.html + the couple's details
//   song.<ext>  – the song (optional)
//   meta.json   – when to delete it, and a hash of the creator's edit key
//
// Secrets (Supabase → Edge Functions → Secrets):
//   GITHUB_TOKEN  fine-grained token with "Contents: Read and write" on the repo   (required)
//   ACCESS_CODE   the code you give to people who may publish                       (required)
//   GITHUB_REPO   owner/name, default munawarka07/Wedding-Invitation
//   GITHUB_BRANCH default main
//   PAGES_BASE    default https://munawarka07.github.io/Wedding-Invitation/
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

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

async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  const TOKEN = env("GITHUB_TOKEN"), CODE = env("ACCESS_CODE");
  const REPO = env("GITHUB_REPO", "munawarka07/Wedding-Invitation");
  const BRANCH = env("GITHUB_BRANCH", "main");
  const BASE = env("PAGES_BASE", "https://munawarka07.github.io/Wedding-Invitation/");
  if (!TOKEN || !CODE) return json({ error: "The publishing service isn't set up yet (missing GitHub key or access code)." }, 503);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const { code, action = "publish", slug, editKey, data, song, songType, keepSong } = body || {};

  if (typeof code !== "string" || code.trim() !== CODE) return json({ error: "That access code isn't right." }, 401);
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{2,60}$/.test(slug))
    return json({ error: "The link name can only use small letters, numbers and dashes (3–60 characters)." }, 400);
  if (typeof editKey !== "string" || editKey.length < 16) return json({ error: "Missing edit key" }, 400);

  const gh = async (path: string, init: RequestInit = {}, raw = false) => {
    const r = await fetch("https://api.github.com" + path, {
      ...init,
      headers: {
        Authorization: "Bearer " + TOKEN,
        Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "wedding-invitation-publisher",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    return r;
  };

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

  if (action === "check") return json({ ok: true, available: !existing, mine: !!existing, url: BASE + dir + "/" });

  // ----- remove (only the creator) -----
  const tree: any[] = [];
  if (action === "delete") {
    if (!existing) return json({ error: "Nothing to delete" }, 404);
    existingFiles.forEach((p) => tree.push({ path: p, mode: "100644", type: "blob", sha: null }));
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
    const html = tpl.replace("__DATA__", () => JSON.stringify(clean, null, 2).replace(/</g, "\\u003c"));
    const hb = await gh(`/repos/${REPO}/git/blobs`, { method: "POST", body: JSON.stringify({ content: encodeBase64(new TextEncoder().encode(html)), encoding: "base64" }) });
    if (!hb.ok) return json({ error: "Couldn't save the invitation (" + hb.status + ")." }, 502);
    tree.push({ path: `${dir}/index.html`, mode: "100644", type: "blob", sha: (await hb.json()).sha });

    // delete the day after the wedding (or after 120 days if no date)
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(clean.countdownDate || ""));
    let wedding = "", deleteAfter = "";
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    if (m) { wedding = `${m[1]}-${m[2]}-${m[3]}`; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + 1)); deleteAfter = fmt(d); }
    else { const d = new Date(); d.setUTCDate(d.getUTCDate() + 120); deleteAfter = fmt(d); }
    const meta = {
      slug, names: `${clean.bride || ""} & ${clean.groom || ""}`, weddingDate: wedding, deleteAfter,
      created: existing?.created || new Date().toISOString(), updated: new Date().toISOString(),
      song: clean.song || "", keyHash,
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
      const m = tree.find((t) => t.path.endsWith("meta.json"));
      return json({ ok: true, url: `${BASE}${dir}/`, deleteAfter: JSON.parse(m.content).deleteAfter, updated: !!existing });
    }
  }
  return json({ error: "GitHub was busy, please try again." }, 503);
});
