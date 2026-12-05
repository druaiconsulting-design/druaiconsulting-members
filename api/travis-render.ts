// api/travis-render.ts  —  MEMBERS REPO (druaiconsulting-members)
// Travis Wealthy — Executive Producer, Video Production
//
// The pipe: Send to Travis (face + voice) → HeyGen render → preview card in the
// Intelligence Hub. DeAnna's Approve + Upload on that card is handled by the app
// (dru-clear-app api/hub-travis-video.ts): Video Que, then the Social library in Bunny.
// Posting is DeAnna's own step.
//
// Runs every 5 min via pg_cron. Each run:
//   PHASE 1 — poll all `rendering` rows at HeyGen; completed ones get a preview
//             approval card (category 'travis_video_production').
//   PHASE 2 — take the oldest scripts waiting in Travis's line (status 'waiting', placed there by
//             dru-clear-app api/hub-send-to-travis.ts), check the render spend cap, submit to
//             HeyGen (max 2 per run). Scripts over the cap stay in line for a later day.
//
// Face and voice (Dec 5, 2026): DeAnna picks both each time she presses Send to Travis. They ride in
// render_settings.face { kind:'twin'|'photo', name, photo_url } and
// render_settings.voice { source:'heygen'|'elevenlabs', id, name }.
//   twin  → her HeyGen avatar (HEYGEN_AVATAR_LOOK_ID)
//   photo → that person's photo, animated by HeyGen
//   elevenlabs → ElevenLabs reads the script first and the face speaks to that recording
//
// Creative range: `treatment` is free-form direction; `render_settings` (jsonb)
// carries per-video look/wardrobe/brand-kit background/orientation overrides.
// The pipe routes on engine only — it never has an opinion about the creative.
//
// HeyGen API: v3 (POST /v3/videos, GET /v3/videos/{id}). HeyGen's v1/v2 endpoints reached
// end of support on Oct 31, 2026. render_settings keys read here:
//   aspect_ratio               — '9:16' (default), '16:9', '1:1', '4:5', '5:4'
//   resolution                 — '720p' (default) or '1080p'
//   width, height              — older pixel overrides; mapped to the nearest aspect ratio + resolution
//   voice_speed                — 0.5 to 1.5
//   background                 — { type:'color', value:'#0A2342' } or { type:'image', url:'...' }
//   title                      — shown in the HeyGen dashboard
//
// ENV (members Vercel project):
//   HEYGEN_API_KEY          — HeyGen API wallet key                     [set ✅]
//   HEYGEN_AVATAR_LOOK_ID   — the look ID of her AI twin (a Shared variable)
//   VITE_ELEVENLABS_API_KEY — ElevenLabs key (used when an ElevenLabs voice is picked)
//   HEYGEN_AVATAR_TYPE      — no longer needed. In v3 a photo avatar is an avatar_id too:
//                             set HEYGEN_AVATAR_LOOK_ID to the photo avatar's look ID.
//   CRON_SECRET             — same value as app.cron_secret in Postgres
//   SUPABASE_SERVICE_ROLE_KEY, VITE_SUPABASE_URL — already present

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { elevenKey, elevenSpeak, ELEVEN_MAX_CHARS } from "./_lib/elevenlabs.js";

export const config = { maxDuration: 300 };

const RENDER_COST_ESTIMATE = 3.0;   // ~45s at ~$4/min — mirrors CHAIN_COST_ESTIMATE pattern
const MAX_SUBMITS_PER_RUN = 2;      // batch guard; also respects HeyGen's 10-concurrent cap
const HEYGEN_BASE = "https://api.heygen.com";

// ── Supabase REST helpers (house pattern: raw fetch + service role) ─────────
function sb() {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase env not set");
  return { url, headers: { "Content-Type": "application/json", apikey: key, Authorization: `Bearer ${key}` } };
}
async function sbGet(path: string): Promise<any[]> {
  const { url, headers } = sb();
  const res = await fetch(`${url}/rest/v1/${path}`, { headers });
  if (!res.ok) { console.error(`[sb GET ${path}] ${res.status} ${await res.text()}`); return []; }
  return res.json();
}
async function sbPost(path: string, body: unknown, prefer = "return=representation"): Promise<any[] | null> {
  const { url, headers } = sb();
  const res = await fetch(`${url}/rest/v1/${path}`, { method: "POST", headers: { ...headers, Prefer: prefer }, body: JSON.stringify(body) });
  if (!res.ok) { console.error(`[sb POST ${path}] ${res.status} ${await res.text()}`); return null; }
  return prefer.includes("representation") ? res.json() : [];
}
async function sbPatch(path: string, body: unknown): Promise<boolean> {
  const { url, headers } = sb();
  const res = await fetch(`${url}/rest/v1/${path}`, { method: "PATCH", headers, body: JSON.stringify(body) });
  if (!res.ok) console.error(`[sb PATCH ${path}] ${res.status} ${await res.text()}`);
  return res.ok;
}

// Changes a row only if it still matches, and says whether this run was the one that changed it.
async function sbTake(path: string, body: unknown): Promise<boolean> {
  const { url, headers } = sb();
  const res = await fetch(`${url}/rest/v1/${path}`, { method: "PATCH", headers: { ...headers, Prefer: "return=representation" }, body: JSON.stringify(body) });
  if (!res.ok) { console.error(`[sb TAKE ${path}] ${res.status} ${await res.text()}`); return false; }
  const rows: any = await res.json();
  return Array.isArray(rows) && rows.length > 0;
}

// ── Render spend cap — mirrors daily_spend_cap pattern in twin-command.ts ───
async function checkAndReserveSpend(): Promise<{ ok: boolean; totalSpent?: number; cap?: number }> {
  const today = new Date().toISOString().slice(0, 10);
  await sbPost("render_spend_cap?on_conflict=spend_date", { spend_date: today }, "resolution=ignore-duplicates,return=minimal");
  const rows = await sbGet(`render_spend_cap?spend_date=eq.${today}&select=total_spent,cap_amount`);
  const row = rows[0] ?? { total_spent: 0, cap_amount: 5.0 };
  if (Number(row.total_spent) + RENDER_COST_ESTIMATE > Number(row.cap_amount)) {
    return { ok: false, totalSpent: Number(row.total_spent), cap: Number(row.cap_amount) };
  }
  await sbPatch(`render_spend_cap?spend_date=eq.${today}`, { total_spent: Number(row.total_spent) + RENDER_COST_ESTIMATE });
  return { ok: true };
}

// Gives the reserved amount back when a video stopped before HeyGen was asked to make it.
async function releaseSpend(): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await sbGet(`render_spend_cap?spend_date=eq.${today}&select=total_spent`);
  if (!rows[0]) return;
  await sbPatch(`render_spend_cap?spend_date=eq.${today}`, { total_spent: Math.max(0, Number(rows[0].total_spent) - RENDER_COST_ESTIMATE) });
}

// ── HeyGen ───────────────────────────────────────────────────────────────────
function heygenHeaders() {
  const key = process.env.HEYGEN_API_KEY;
  if (!key) throw new Error("HEYGEN_API_KEY not set");
  return { "Content-Type": "application/json", "X-Api-Key": key };
}

const ASPECT_RATIOS: Record<string, number> = { "9:16": 9 / 16, "16:9": 16 / 9, "1:1": 1, "4:5": 4 / 5, "5:4": 5 / 4 };

// v3 sets size by aspect ratio + resolution. Older render_settings used pixel width/height;
// those are mapped to the closest aspect ratio and a resolution tier.
function sizeFromSettings(settings: Record<string, any>): { aspect_ratio: string; resolution: string } {
  let aspect = typeof settings.aspect_ratio === "string" && ASPECT_RATIOS[settings.aspect_ratio] ? settings.aspect_ratio : "";
  const w = Number(settings.width), h = Number(settings.height);
  if (!aspect && w > 0 && h > 0) {
    const r = w / h;
    aspect = Object.keys(ASPECT_RATIOS).sort((a, b) => Math.abs(ASPECT_RATIOS[a] - r) - Math.abs(ASPECT_RATIOS[b] - r))[0];
  }
  if (!aspect) aspect = "9:16"; // default vertical (Reels/Shorts)
  let resolution = settings.resolution === "1080p" || settings.resolution === "720p" ? settings.resolution : "";
  if (!resolution && w > 0 && h > 0) resolution = Math.max(w, h) >= 1920 ? "1080p" : "720p";
  return { aspect_ratio: aspect, resolution: resolution || "720p" };
}

// ElevenLabs recording → HeyGen's file storage, so the face can speak to it.
async function recordVoice(script: string, voiceId: string): Promise<{ assetId?: string; error?: string }> {
  const key = elevenKey();
  if (!key) return { error: "Travis cannot see the ElevenLabs key. Link the Shared variable to druaiconsulting-members in Vercel." };
  if (script.length > ELEVEN_MAX_CHARS) return { error: `The script is ${script.length} characters. ElevenLabs reads up to ${ELEVEN_MAX_CHARS} at a time.` };
  const spoken = await elevenSpeak(key, voiceId, script);
  if (!spoken.audio) return { error: spoken.error };
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(spoken.audio)], { type: "audio/mpeg" }), "voice.mp3");
  const { "Content-Type": _json, ...auth } = heygenHeaders(); // the upload sets its own content type
  const res = await fetch(`${HEYGEN_BASE}/v3/assets`, { method: "POST", headers: auth, body: form });
  const data: any = await res.json().catch(() => ({}));
  const assetId = data?.data?.asset_id || data?.data?.id;
  if (!res.ok || !assetId) return { error: `HeyGen would not take the voice recording (${res.status}): ${data?.error?.message ?? ""}`.trim() };
  return { assetId };
}

// Builds HeyGen's request from the face and voice DeAnna picked. `audioAssetId` is set for an
// ElevenLabs voice; otherwise HeyGen reads the script in her saved HeyGen voice.
function heygenRequest(script: string, settings: Record<string, any>, audioAssetId?: string): { body?: Record<string, any>; error?: string } {
  const { face, voice } = settings;
  const { aspect_ratio, resolution } = sizeFromSettings(settings);
  const speech: Record<string, any> = audioAssetId ? { audio_asset_id: audioAssetId } : { voice_id: voice.id, script };
  if (!audioAssetId && settings.voice_speed) speech.voice_settings = { speed: Number(settings.voice_speed) };
  const title = settings.title ? { title: settings.title } : {};

  if (face.kind === "twin") {
    const avatarId = process.env.HEYGEN_AVATAR_LOOK_ID;
    if (!avatarId) return { error: "HEYGEN_AVATAR_LOOK_ID is not set, so Travis has no twin avatar." };
    const body: Record<string, any> = { type: "avatar", avatar_id: avatarId, ...speech, aspect_ratio, resolution, ...title };
    // Brand kit background: render_settings.background = { type:'color', value:'#0A2342' }
    // or { type:'image', url:'...' } — v3 takes the same shape, so it rides straight through.
    if (settings.background) body.background = settings.background;
    return { body };
  }
  if (!face.photo_url) return { error: `No photo is saved for ${face.name || "that face"}.` };
  // Same request shape as Travis's Videos in the Video Hub.
  return { body: { type: "image", image: { type: "url", url: face.photo_url }, ...speech, aspect_ratio, ...title } };
}

async function heygenSubmit(body: Record<string, any>): Promise<{ videoId?: string; error?: string }> {
  const res = await fetch(`${HEYGEN_BASE}/v3/videos`, {
    method: "POST",
    headers: heygenHeaders(),
    body: JSON.stringify(body),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.data?.video_id) {
    const msg = data?.error?.message ?? JSON.stringify(data).slice(0, 400);
    return { error: `HeyGen submit ${res.status}: ${msg}` };
  }
  return { videoId: data.data.video_id };
}

async function heygenStatus(videoId: string): Promise<{ status: string; videoUrl?: string; error?: string }> {
  const res = await fetch(`${HEYGEN_BASE}/v3/videos/${encodeURIComponent(videoId)}`, { headers: heygenHeaders() });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) return { status: "error", error: `HeyGen status ${res.status}: ${data?.error?.message ?? ""}`.trim() };
  const s = data?.data?.status ?? "unknown";
  if (s === "completed") return { status: "completed", videoUrl: data.data.video_url };
  if (s === "failed") {
    const why = data?.data?.failure_message || data?.data?.failure_code || "render failed";
    return { status: "failed", error: String(why).slice(0, 400) };
  }
  return { status: s }; // pending / processing
}

// ── Preview card: the video comes back to DeAnna's Intelligence Hub ─────────
// Returns the new approval card UUID so we can store it as preview_approval_id,
// or null if the insert failed.
async function createPreviewCard(row: any, heygenUrl: string): Promise<string | null> {
  const caption = row.linkedin_content || row.script_text || "";
  const inserted = await sbPost("approvals", {
    agent_name: row.agent_name || "Travis Wealthy",
    category: "travis_video_production",
    platform: "LinkedIn",
    title: `🎬 VIDEO READY — ${row.title || "Untitled"}`,
    output: caption,
    task_brief: row.treatment || `Script: ${(row.script_text || "").slice(0, 200)}`,
    linkedin_content: row.linkedin_content || caption,
    facebook_content: row.facebook_content || "",
    instagram_caption: row.instagram_caption || "",
    video_url: heygenUrl,
    status: "pending",
    priority: "high",
  });
  return Array.isArray(inserted) && inserted.length > 0 ? inserted[0].id : null;
}

// ── Card parsing: captions + treatment + settings ride the script card ──────
// Studio agents may append a JSON block: { "treatment": "...", "render_settings": {...} }
function parseCreative(raw: string): { script: string; treatment: string | null; settings: Record<string, any> } {
  let script = raw ?? "";
  let treatment: string | null = null;
  let settings: Record<string, any> = {};
  const match = script.match(/\{[\s\S]*\}\s*$/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (parsed && ("treatment" in parsed || "render_settings" in parsed || "captions" in parsed)) {
        treatment = typeof parsed.treatment === "string" ? parsed.treatment : null;
        if (parsed.render_settings && typeof parsed.render_settings === "object") settings = parsed.render_settings;
        script = script.slice(0, match.index).trim();
      }
    } catch { /* not a creative block — the whole text is the script */ }
  }
  return { script, treatment, settings };
}

// ── PHASE 1: complete in-flight renders ─────────────────────────────────────
// When HeyGen finishes: save the HeyGen URL, create a preview card in the Hub
// for DeAnna to watch and approve. Approve + Upload on that card is handled by the app.
async function pollRendering(): Promise<{ rendered: number; failed: number }> {
  const rendering = await sbGet(`travis_video_production?status=eq.rendering&order=created_at.asc&limit=10`);
  let rendered = 0, failed = 0;
  for (const row of rendering) {
    if (!row.heygen_video_id) continue;
    const st = await heygenStatus(row.heygen_video_id);
    if (st.status === "completed" && st.videoUrl) {
      // Step 1: save the HeyGen URL and mark as rendered (not banked yet)
      await sbPatch(`travis_video_production?id=eq.${row.id}`, {
        status: "rendered",
        heygen_video_url: st.videoUrl,
        rendered_at: new Date().toISOString(),
        error_detail: null,
      });
      // Step 2: create the preview card so DeAnna can watch it in the Hub
      const previewId = await createPreviewCard(row, st.videoUrl);
      // Step 3: link the preview card back to this row so Approve + Upload can find it
      if (previewId) {
        await sbPatch(`travis_video_production?id=eq.${row.id}`, { preview_approval_id: previewId });
      }
      rendered++;
    } else if (st.status === "failed") {
      await sbPatch(`travis_video_production?id=eq.${row.id}`, { status: "failed", error_detail: st.error ?? "render failed" });
      failed++;
    }
    // pending/processing → leave as rendering; next run checks again
  }
  return { rendered, failed };
}

// ok:false means the read itself failed; ok:true with no card means the card is gone.
async function readCard(id: string): Promise<{ ok: boolean; card?: any }> {
  const { url, headers } = sb();
  const res = await fetch(`${url}/rest/v1/approvals?id=eq.${id}&select=title,output,edited_output,linkedin_content,facebook_content,instagram_caption`, { headers });
  if (!res.ok) { console.error(`[sb card ${id}] ${res.status} ${await res.text()}`); return { ok: false }; }
  const rows: any = await res.json();
  return { ok: true, card: rows[0] };
}

// ── PHASE 2: submit the scripts waiting in Travis's line ─────────────────────
// Only waiting scripts are read, oldest first, so finished ones never crowd out new ones.
async function submitWaiting(): Promise<{ submitted: number; capped: boolean; errors: string[] }> {
  const errors: string[] = [];
  const waiting = await sbGet(
    `travis_video_production?status=eq.waiting&order=created_at.asc&limit=${MAX_SUBMITS_PER_RUN}&select=id,approval_id,agent_name,title,render_settings`
  );

  let submitted = 0, capped = false;
  for (const row of waiting) {
    const found = await readCard(row.approval_id);
    if (!found.ok) { errors.push(`script card could not be read for ${row.id}`); continue; } // stays in line
    const card = found.card;
    if (!card) { // the card was deleted, so its script leaves the line
      await sbPatch(`travis_video_production?id=eq.${row.id}`, { status: "failed", error_detail: "The script card no longer exists." });
      continue;
    }

    const spend = await checkAndReserveSpend();
    if (!spend.ok) { capped = true; break; }

    // Take the script out of line so two runs never make it twice.
    const taken = await sbTake(`travis_video_production?id=eq.${row.id}&status=eq.waiting`, { status: "queued", estimated_cost: RENDER_COST_ESTIMATE });
    if (!taken) { await releaseSpend(); continue; }

    let askedHeyGen = false;
    const stop = async (why: string) => {
      if (!askedHeyGen) await releaseSpend();
      await sbPatch(`travis_video_production?id=eq.${row.id}`, { status: "failed", error_detail: why.slice(0, 400) });
      errors.push(why);
    };

    try {
      const { script, treatment, settings: fromCard } = parseCreative(card.edited_output || card.output || "");
      const title = row.title || card.title || script.split("\n")[0]?.slice(0, 80) || "DRU video";
      // DeAnna's picks come last, so nothing written on the card can replace them.
      const settings: Record<string, any> = {
        ...fromCard, title: fromCard.title || title,
        face: row.render_settings?.face, voice: row.render_settings?.voice,
      };
      await sbPatch(`travis_video_production?id=eq.${row.id}`, {
        title, script_text: script, treatment, render_settings: settings,
        linkedin_content: card.linkedin_content, facebook_content: card.facebook_content, instagram_caption: card.instagram_caption,
      });

      if (!settings.face?.kind || !settings.voice?.id) { await stop("No face or voice was picked for this script."); continue; }
      if (!script.trim()) { await stop("The script is empty."); continue; }

      let assetId: string | undefined;
      if (settings.voice.source === "elevenlabs") {
        const rec = await recordVoice(script, settings.voice.id);
        if (!rec.assetId) { await stop(rec.error ?? "The voice recording failed."); continue; }
        assetId = rec.assetId;
      }
      const request = heygenRequest(script, settings, assetId);
      if (!request.body) { await stop(request.error ?? "The HeyGen request could not be built."); continue; }

      askedHeyGen = true;
      const sub = await heygenSubmit(request.body);
      if (sub.videoId) {
        await sbPatch(`travis_video_production?id=eq.${row.id}`, { status: "rendering", heygen_video_id: sub.videoId });
        submitted++;
      } else {
        await stop(sub.error ?? "submit failed");
      }
    } catch (e: any) {
      await stop(e?.message ?? "submit failed");
    }
  }
  return { submitted, capped, errors };
}

// ── Handler ──────────────────────────────────────────────────────────────────
export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Cron auth — house pattern (raymond.ts / cmd-command-layer.ts)
  const incomingSecret = (req.headers["x-cron-secret"] as string | undefined) ?? undefined;
  if (incomingSecret !== undefined && incomingSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const phase1 = await pollRendering();   // HeyGen done → preview card in Hub
    const phase2 = await submitWaiting();   // Scripts waiting in line → HeyGen submit
    return res.status(200).json({
      ok: true,
      previews_created: phase1.rendered, render_failed: phase1.failed,
      submitted: phase2.submitted, cap_reached: phase2.capped,
      errors: phase2.errors.length ? phase2.errors : undefined,
      // For the scheduled run only: whether Travis can see each connection (yes/no, never the values).
      connections: incomingSecret !== undefined
        ? { heygen_key: !!process.env.HEYGEN_API_KEY, twin_avatar: !!process.env.HEYGEN_AVATAR_LOOK_ID, elevenlabs_key: !!elevenKey() }
        : undefined,
    });
  } catch (e: any) {
    console.error("[travis-render]", e);
    return res.status(500).json({ error: e?.message ?? "pipeline error" });
  }
}
