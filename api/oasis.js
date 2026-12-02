// واجهة لعبة «الواحات»: حالة الليلة وإعدادات الخريطة، يقرؤها الجميع وتكتبها اللجنة فقط
// GET  /api/oasis                → {v, g, s} آخر نسخة من حالة اللعبة (g) والإعدادات (s)
// GET  /api/oasis?since=N        → {same:true} إن لم يتغير شيء منذ النسخة N
// POST /api/oasis {token, kind:"g"|"s", data} → حفظ (بمفتاح جلسة اللجنة نفسه من صفحة الدوري)

import crypto from "node:crypto";
import { redis } from "./state.js";

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const PIN = process.env.COMMITTEE_PIN || "";
const MAX_BYTES = 400 * 1024;
const KEY = { g: "ghiras:oasis:g", s: "ghiras:oasis:s", v: "ghiras:oasis:v" };

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
async function validSession(token) {
  if (!PIN || typeof token !== "string" || token.length < 20) return false;
  return (await redis(["GET", `ghiras:sess:${sha(token)}`])) === sha(PIN);
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!REDIS_URL) return res.status(503).json({ error: "قاعدة البيانات غير مربوطة بعد في Vercel" });
  try {
    if (req.method === "GET") {
      const since = req.query && req.query.since;
      if (since != null && since !== "") {
        const v = Number((await redis(["GET", KEY.v])) || 0);
        if (v === Number(since)) return res.status(200).json({ same: true, v });
      }
      const [g, s, v] = await redis(["MGET", KEY.g, KEY.s, KEY.v]);
      return res.status(200).json({ v: Number(v || 0), g: g || null, s: s || null });
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ error: "طريقة غير مدعومة" });
    }
    let body;
    try { body = await readBody(req); } catch { return res.status(400).json({ error: "طلب غير صالح" }); }
    if (!(await validSession(body.token))) return res.status(401).json({ error: "للتعديل: ادخل بـ«دخول اللجنة» في صفحة الدوري" });
    if (body.kind !== "g" && body.kind !== "s") return res.status(400).json({ error: "نوع غير معروف" });
    if (typeof body.data !== "string" || Buffer.byteLength(body.data) > MAX_BYTES) return res.status(413).json({ error: "بيانات غير صالحة" });
    try { JSON.parse(body.data); } catch { return res.status(400).json({ error: "بيانات غير صالحة" }); }
    await redis(["SET", KEY[body.kind], body.data]);
    const v = await redis(["INCR", KEY.v]);
    return res.status(200).json({ ok: true, v: Number(v) });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "خطأ في الخادم" });
  }
}
