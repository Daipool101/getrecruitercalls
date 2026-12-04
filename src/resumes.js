/**
 * Resume files live in Cloudflare R2 (bucket "getshortlisted-resumes", binding RESUMES); D1 keeps only a pointer.
 * Why: D1 (the database) is limited to 500 MB on the free plan and resumes are ~100-500 KB each; R2 is built for files
 * (10 GB free). Safety: if the RESUMES binding is missing or an R2 write fails, the file is stored in D1 exactly as
 * before, so a lead is never lost. Older resumes still in D1 are moved to R2 by the daily cron (migrateResumes).
 */

let columnReady = false;
async function ensureColumn(env) {
  if (columnReady) return;
  try { await env.DB.prepare("SELECT r2_key FROM resumes LIMIT 1").first(); }
  catch { try { await env.DB.prepare("ALTER TABLE resumes ADD COLUMN r2_key TEXT").run(); } catch {} }
  columnReady = true;
}

/** R2 object name: resumes/<lead id>/<safe file name>. */
export function resumeKey(leadId, filename) {
  const safe = String(filename || "resume").replace(/[^\w .()-]+/g, "_").replace(/\s+/g, "_").slice(0, 100) || "resume";
  return `resumes/${leadId}/${safe}`;
}

const EMPTY = new Uint8Array(0);
/** D1 can hand BLOBs back as ArrayBuffer, Uint8Array or a plain number array; always return Uint8Array. */
export function toBytes(v) {
  if (!v) return EMPTY;
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return Uint8Array.from(v);
  return EMPTY;
}

// A D1 row holds at most 2 MB. Bigger resumes (up to 5 MB, owner's option B, 6 Dec 2026) are kept in R2 when it is on;
// without R2 they are NOT stored on the website: they reach the owners only as the lead email attachment.
export const D1_MAX_BYTES = 1_900_000;

/** Saves a checked resume ({ name, mime, size, bytes }) for a lead. Returns "r2", "d1" or "email-only". */
export async function storeResume(env, leadId, resume) {
  await ensureColumn(env);
  if (env.RESUMES) {
    const key = resumeKey(leadId, resume.name);
    try {
      await env.RESUMES.put(key, resume.bytes, {
        httpMetadata: { contentType: resume.mime, contentDisposition: `attachment; filename="${String(resume.name).replace(/"/g, "")}"` },
        customMetadata: { lead_id: String(leadId) },
      });
      await env.DB.prepare("INSERT INTO resumes (lead_id, filename, mime, size, data, r2_key) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .bind(leadId, resume.name, resume.mime, resume.size, EMPTY, key).run();
      return "r2";
    } catch (err) {
      console.error("R2 upload failed, keeping the resume in D1", err && err.message);
    }
  }
  if (resume.size > D1_MAX_BYTES) return "email-only";
  await env.DB.prepare("INSERT INTO resumes (lead_id, filename, mime, size, data) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(leadId, resume.name, resume.mime, resume.size, resume.bytes).run();
  return "d1";
}

/** Latest resume for a lead → { filename, mime, body } (body = stream or bytes), or null. */
export async function readResume(env, leadId) {
  await ensureColumn(env);
  const r = await env.DB.prepare("SELECT filename, mime, data, r2_key FROM resumes WHERE lead_id = ?1 ORDER BY id DESC LIMIT 1").bind(Number(leadId)).first();
  if (!r) return null;
  if (r.r2_key) {
    const obj = env.RESUMES ? await env.RESUMES.get(r.r2_key) : null;
    if (!obj) return null;
    return { filename: r.filename, mime: r.mime, body: obj.body };
  }
  const bytes = toBytes(r.data);
  return bytes.length ? { filename: r.filename, mime: r.mime, body: bytes } : null;
}

/** Moves up to `limit` resumes that are still stored inside D1 into R2. Returns how many moved. */
export async function migrateResumes(env, limit = 25) {
  if (!env.RESUMES) return 0;
  await ensureColumn(env);
  const rows = await env.DB.prepare("SELECT id, lead_id, filename, mime, data FROM resumes WHERE r2_key IS NULL AND length(data) > 0 ORDER BY id LIMIT ?1").bind(limit).all();
  let moved = 0;
  for (const r of rows.results || []) {
    const key = resumeKey(r.lead_id, r.filename);
    try {
      const bytes = toBytes(r.data);
      if (!bytes.length) continue;
      await env.RESUMES.put(key, bytes, { httpMetadata: { contentType: r.mime }, customMetadata: { lead_id: String(r.lead_id) } });
      const check = await env.RESUMES.head(key);
      if (!check || check.size !== bytes.byteLength) throw new Error("size check failed");
      await env.DB.prepare("UPDATE resumes SET r2_key = ?2, data = ?3 WHERE id = ?1").bind(r.id, key, EMPTY).run();
      moved++;
    } catch (err) {
      console.error(`resume ${r.id} not moved`, err && err.message); // stays in D1, retried next run
    }
  }
  return moved;
}
