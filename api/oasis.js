// واجهة لعبة «الواحات»
// GET  /api/oasis                → {v, g, s} حالة اللعبة (g) والإعدادات (s) — للجميع
// GET  /api/oasis?since=N        → {same:true} إن لم يتغير شيء منذ النسخة N
// GET  /api/oasis?fam=KEY        → {q, plan, locked} توزيع أسرة واحدة (بمفتاح رابطها الخاص)
// POST /api/oasis {token, kind:"g"|"s", data}       → حفظ (للجنة)
// POST /api/oasis {action:"plan", key, plan}         → حفظ توزيع الأسرة لأفرادها على مدنها (برابط الأسرة)
// POST /api/oasis {token, action:"keys", reset?}     → روابط الأسر الأربع (للجنة)
// POST /api/oasis {token, action:"plans"}            → توزيعات الأسر كلها (للجنة)
// POST /api/oasis {token, action:"lock", locked}     → قفل التوزيع أو فتحه (للجنة)
// POST /api/oasis {action:"req", key, att, target, tk} → طلب الأسرة في دورها: المهاجم والهدف (خلال الوقت إن بدأه الحكم)
// POST /api/oasis {token, action:"reqSet", q, st}     → الحكم يعتمد الطلب أو يرفضه
// POST /api/oasis {action:"line", key, line}          → تشكيلة الأسرة: {cityId:"f"|"r"} (حين تفتحها اللجنة)
// POST /api/oasis {action:"prep", key, prep}          → تحضير الأسرة: {ab:[غائبون], sub:{غائب:نائب}, ex:{مدينة:مدافع}, gd:{مدينة أمامية:حارس}}
// POST /api/oasis {token, action:"lineOpen", open}    → فتح التشكيلة للأسر أو قفلها (للجنة)
// POST /api/oasis {action:"draft", key, att, target, dev} → اختيار الأسرة قبل الإرسال، يتزامن بين أجهزة الأسرة

import crypto from "node:crypto";
import { redis } from "./state.js";

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const PIN = process.env.COMMITTEE_PIN || "";
const MAX_BYTES = 400 * 1024;
const P = "ghiras:oasis:";
// v: يزيد مع كل تغيير (للاستطلاع)، وgv/sv: نسخة حالة اللعبة والإعدادات لمنع كتابة جهاز فوق تعديل جهاز آخر
const KEY = { g: P + "g", s: P + "s", v: P + "v", lock: P + "lock", gv: P + "gv", sv: P + "sv", lineOpen: P + "lineOpen" };
const famKey = (q) => `${P}key:${q}`, keyFam = (k) => `${P}fam:${k}`, planKey = (q) => `${P}plan:${q}`, reqKey = (q) => `${P}req:${q}`, draftKey = (q) => `${P}draft:${q}`, lineKey = (q) => `${P}line:${q}`, prepKey = (q) => `${P}prep:${q}`;
const TURN_MS = 60 * 1000, GRACE_MS = 4000;
const parse = (x) => { try { return x ? JSON.parse(x) : null; } catch { return null; } };

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
async function validSession(token) {
  if (!PIN || typeof token !== "string" || token.length < 20) return false;
  return (await redis(["GET", `ghiras:sess:${sha(token)}`])) === sha(PIN);
}
async function famOf(k) {
  if (typeof k !== "string" || !/^[A-Za-z0-9_-]{10,40}$/.test(k)) return -1;
  const q = await redis(["GET", keyFam(k)]);
  return q == null ? -1 : Number(q);
}
const okName = (x) => typeof x === "string" && x.length > 0 && x.length <= 40;
const okMap = (m, kre) => m && typeof m === "object" && !Array.isArray(m) && Object.keys(m).length <= 40 && Object.entries(m).every(([k, v]) => (kre ? kre.test(k) : okName(k)) && okName(v));
function validPrep(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  if (!Array.isArray(p.ab) || p.ab.length > 40 || !p.ab.every(okName)) return false;
  const id = /^[A-Za-z0-9_]{1,20}$/;
  return okMap(p.sub || {}) && okMap(p.ex || {}, id) && okMap(p.gd || {}, id) && JSON.stringify(p).length <= 6000;
}
function validPlan(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  const e = Object.entries(p);
  return e.length <= 30 && e.every(([k, v]) => /^[A-Za-z0-9_]{1,20}$/.test(k) && typeof v === "string" && v.length <= 60);
}

function validLine(l) {
  if (!l || typeof l !== "object" || Array.isArray(l)) return false;
  const e = Object.entries(l);
  return e.length >= 2 && e.length <= 20 && e.every(([k, v]) => /^[A-Za-z0-9_]{1,20}$/.test(k) && (v === "f" || v === "r")) && e.some(([, v]) => v === "f") && e.some(([, v]) => v === "r");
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
      const q = req.query || {};
      if (q.fam != null) {
        const f = await famOf(String(q.fam));
        if (f < 0) return res.status(404).json({ error: "رابط الأسرة غير صحيح أو تغيّر" });
        const [plan, locked, draft, line, lo, prep] = await redis(["MGET", planKey(f), KEY.lock, draftKey(f), lineKey(f), KEY.lineOpen, prepKey(f)]);
        return res.status(200).json({ q: f, plan: plan ? JSON.parse(plan) : null, locked: locked === "1", draft: parse(draft), line: parse(line), lo: lo === "1", prep: parse(prep) });
      }
      if (q.since != null && q.since !== "") {
        const v = Number((await redis(["GET", KEY.v])) || 0);
        if (v === Number(q.since)) return res.status(200).json({ same: true, v, now: Date.now() });
      }
      const [g, s, v, lock, gv, sv, lo, ...r] = await redis(["MGET", KEY.g, KEY.s, KEY.v, KEY.lock, KEY.gv, KEY.sv, KEY.lineOpen, reqKey(0), reqKey(1), reqKey(2), reqKey(3), lineKey(0), lineKey(1), lineKey(2), lineKey(3), prepKey(0), prepKey(1), prepKey(2), prepKey(3)]);
      return res.status(200).json({ v: Number(v || 0), g: g || null, s: s || null, gv: Number(gv || 0), sv: Number(sv || 0), l: lock === "1", r: r.slice(0, 4).map(parse), ln: r.slice(4, 8).map(parse), pr: r.slice(8, 12).map(parse), lo: lo === "1", now: Date.now() });
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ error: "طريقة غير مدعومة" });
    }
    let body;
    try { body = await readBody(req); } catch { return res.status(400).json({ error: "طلب غير صالح" }); }

    if (body.action === "plan") {
      const f = await famOf(body.key);
      if (f < 0) return res.status(404).json({ error: "رابط الأسرة غير صحيح أو تغيّر" });
      if ((await redis(["GET", KEY.lock])) === "1") return res.status(423).json({ error: "التوزيع مقفل، بدأت اللعبة" });
      if (!validPlan(body.plan)) return res.status(400).json({ error: "توزيع غير صالح" });
      await redis(["SET", planKey(f), JSON.stringify(body.plan)]);
      return res.status(200).json({ ok: true });
    }

    if (body.action === "line") {
      const f = await famOf(body.key);
      if (f < 0) return res.status(404).json({ error: "رابط الأسرة غير صحيح أو تغيّر" });
      if ((await redis(["GET", KEY.lineOpen])) !== "1") return res.status(423).json({ error: "التشكيلة مقفلة الآن، تفتحها اللجنة" });
      if (!validLine(body.line)) return res.status(400).json({ error: "تشكيلة غير صالحة: لا بد من فرد في الأمام وفرد في الخلف على الأقل" });
      await redis(["SET", lineKey(f), JSON.stringify(body.line)]);
      await redis(["INCR", KEY.v]);
      return res.status(200).json({ ok: true });
    }
    if (body.action === "prep") {
      const f = await famOf(body.key);
      if (f < 0) return res.status(404).json({ error: "رابط الأسرة غير صحيح أو تغيّر" });
      if ((await redis(["GET", KEY.lineOpen])) !== "1") return res.status(423).json({ error: "التحضير مقفل الآن، تفتحه اللجنة مع التوزيع" });
      if (!validPrep(body.prep)) return res.status(400).json({ error: "تحضير غير صالح" });
      await redis(["SET", prepKey(f), JSON.stringify(body.prep)]);
      await redis(["INCR", KEY.v]);
      return res.status(200).json({ ok: true });
    }
    if (body.action === "draft") {
      const f = await famOf(body.key);
      if (f < 0) return res.status(404).json({ error: "رابط الأسرة غير صحيح أو تغيّر" });
      const { att = "", target = "", dev = "" } = body;
      if (typeof att !== "string" || att.length > 60 || typeof target !== "string" || (target && !/^[A-Za-z0-9_]{1,20}$/.test(target)) || typeof dev !== "string" || dev.length > 20)
        return res.status(400).json({ error: "طلب غير صالح" });
      const t = Date.now();
      await redis(["SET", draftKey(f), JSON.stringify({ att, target, dev, t }), "EX", "43200"]);
      return res.status(200).json({ ok: true, t });
    }

    if (body.action === "req") {
      const f = await famOf(body.key);
      if (f < 0) return res.status(404).json({ error: "رابط الأسرة غير صحيح أو تغيّر" });
      const { att, target, tk } = body;
      if (typeof att !== "string" || !att || att.length > 60 || typeof target !== "string" || !/^[A-Za-z0-9_]{1,20}$/.test(target) || typeof tk !== "string" || tk.length > 40)
        return res.status(400).json({ error: "طلب غير صالح" });
      const gRaw = await redis(["GET", KEY.g]);
      const g = parse(gRaw);
      if (!g || !g.order || g.order[g.turn] !== f) return res.status(409).json({ error: "ليس دوركم الآن" });
      if (g.battle) return res.status(409).json({ error: "هناك هجوم جارٍ الآن" });
      const ms = [30000, 60000, 90000].includes(g.turnMs) ? g.turnMs : TURN_MS;
      if (g.turnAt && Date.now() - g.turnAt > ms + GRACE_MS) return res.status(410).json({ error: "انتهى الوقت، يختار الحكم عنكم" });
      await redis(["SET", reqKey(f), JSON.stringify({ att, target, tk, st: "sent", t: Date.now() })]);
      await redis(["INCR", KEY.v]);
      return res.status(200).json({ ok: true });
    }

    if (!(await validSession(body.token))) return res.status(401).json({ error: "للتعديل: ادخل برمز اللجنة" });

    if (body.action === "keys") {
      const keys = [];
      for (let q = 0; q < 4; q++) {
        let k = await redis(["GET", famKey(q)]);
        if (!k || body.reset) {
          if (k) await redis(["DEL", keyFam(k)]);
          k = crypto.randomBytes(12).toString("base64url");
          await redis(["SET", famKey(q), k]);
          await redis(["SET", keyFam(k), String(q)]);
        }
        keys.push(k);
      }
      return res.status(200).json({ keys });
    }
    if (body.action === "plans") {
      const r = await redis(["MGET", planKey(0), planKey(1), planKey(2), planKey(3), KEY.lock]);
      return res.status(200).json({ plans: r.slice(0, 4).map((p) => (p ? JSON.parse(p) : null)), locked: r[4] === "1" });
    }
    if (body.action === "lineOpen") {
      // التوزيع والتشكيلة يُفتحان ويُقفلان معًا
      await redis(["SET", KEY.lineOpen, body.open ? "1" : "0"]);
      await redis(["SET", KEY.lock, body.open ? "0" : "1"]);
      await redis(["INCR", KEY.v]);
      return res.status(200).json({ ok: true, open: !!body.open });
    }
    if (body.action === "lock") {
      await redis(["SET", KEY.lock, body.locked ? "1" : "0"]);
      await redis(["SET", KEY.lineOpen, body.locked ? "0" : "1"]);
      await redis(["INCR", KEY.v]);
      return res.status(200).json({ ok: true, locked: !!body.locked });
    }

    if (body.action === "reqSet") {
      const q = Number(body.q);
      if (![0, 1, 2, 3].includes(q) || !["done", "rejected"].includes(body.st)) return res.status(400).json({ error: "طلب غير صالح" });
      const cur = parse(await redis(["GET", reqKey(q)]));
      if (cur) { cur.st = body.st; await redis(["SET", reqKey(q), JSON.stringify(cur)]); await redis(["INCR", KEY.v]); }
      return res.status(200).json({ ok: true });
    }

    if (body.kind !== "g" && body.kind !== "s") return res.status(400).json({ error: "نوع غير معروف" });
    if (typeof body.data !== "string" || Buffer.byteLength(body.data) > MAX_BYTES) return res.status(413).json({ error: "بيانات غير صالحة" });
    try { JSON.parse(body.data); } catch { return res.status(400).json({ error: "بيانات غير صالحة" }); }
    // كتابة مشروطة: إن كتب جهاز آخر بعد آخر نسخة رآها هذا الجهاز نرجع الحالة الجديدة ليدمج تعديله عليها
    const vk = KEY[body.kind + "v"];
    if (body.base != null) {
      const [cur, data] = await redis(["MGET", vk, KEY[body.kind]]);
      if (Number(cur || 0) !== Number(body.base)) return res.status(409).json({ error: "تغيّرت الحالة من جهاز آخر", data: data || null, base: Number(cur || 0) });
    }
    await redis(["SET", KEY[body.kind], body.data]);
    const nb = await redis(["INCR", vk]);
    const v = await redis(["INCR", KEY.v]);
    return res.status(200).json({ ok: true, v: Number(v), base: Number(nb) });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "خطأ في الخادم" });
  }
}
