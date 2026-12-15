// واجهة الغرف
// GET  /api/wahat?r=CODE&pid=..&since=V   → حالة الغرفة كما يراها هذا اللاعب، أو {same:true}
// POST /api/wahat {a:"create", teams:[أسماء], nq, tPick, tQ}  → {code, hk}
// POST /api/wahat {a:"join", r, n, t, pid?}                    → {pid}
// POST /api/wahat {a:"start"|"next"|"again", r, hk}            (للمضيف)
// POST /api/wahat {a:"pick", r, pid, id}                       → هدف فريق اللاعب
// POST /api/wahat {a:"answer", r, pid, c}                      → إجابة اللاعب (مرة واحدة)
// POST /api/wahat {a:"tick", r}                                → تقديم المرحلة إن انتهى وقتها
// POST /api/wahat {a:"team", r, pid, t}                         → تغيير فريق اللاعب (t=-1 متفرج)
// POST /api/wahat {a:"shuffle"|"reset"|"cfg", r, hk, ...}       (للمضيف في الانتظار)
// POST /api/wahat {a:"skip", r, hk}                             → تخطي السؤال الحالي وتسجيله للمراجعة
// GET  /api/wahat?solo=N                                        → أسئلة التحدي الفردي
import crypto from "node:crypto";
import { R, hobj } from "./_wahat/redis.js";
import { buildMap, legal, scores, nextQuestion, resolve, soloSet, NAMES, COLORS, PALETTE } from "./_wahat/game.js";

const TTL = 12 * 3600;
const P = "wahat:r:";
const K = {
  s: (r) => P + r, v: (r) => P + r + ":v", p: (r) => P + r + ":p", lk: (r) => P + r + ":lk",
  pk: (r, q) => `${P}${r}:pk:${q}`, an: (r, q) => `${P}${r}:an:${q}`,
};
const qk = (st) => (st.qBase || 0) + st.qi;
const REVEAL_MS = 3500, RES_MS = 9000, GRACE = 600, CD_MS = 3000;
const CODE_CH = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const okCode = (r) => typeof r === "string" && /^[A-Z0-9]{4}$/.test(r);
const okPid = (p) => typeof p === "string" && /^[a-z0-9]{12}$/.test(p);
const rnd = (n, ch) => Array.from(crypto.randomBytes(n), (b) => ch[b % ch.length]).join("");
const clean = (s, max) => String(s || "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, max);

async function load(r) { const x = await R(["GET", K.s(r)]); return x ? JSON.parse(x) : null; }
async function save(st) {
  await R(["SET", K.s(st.code), JSON.stringify(st), "EX", TTL]);
  await bump(st.code);
}
async function bump(r) { await R(["INCR", K.v(r)]); await R(["EXPIRE", K.v(r), TTL]); }
async function players(r) {
  const o = hobj(await R(["HGETALL", K.p(r)]));
  for (const k in o) o[k] = JSON.parse(o[k]);
  return o;
}

function teamsWithPlayers(st, pl) { return [...new Set(Object.values(pl).map((p) => p.t))].filter((t) => t >= 0 && t < st.cfg.teams.length); }

// تقديم المرحلة: يُستدعى مع كل طلب؛ قفل قصير يمنع تقديمها مرتين معًا
async function advance(st, now, force) {
  const r = st.code;
  if (!["pick", "reveal", "q", "res"].includes(st.phase)) return false;
  const pl = force ? null : await players(r);
  let early = false;
  if (!force && st.phase === "pick") {
    const picks = hobj(await R(["HGETALL", K.pk(r, qk(st))]));
    const need = teamsWithPlayers(st, pl);
    early = need.length > 0 && need.every((t) => picks[t]);
  } else if (!force && st.phase === "q") {
    const n = await R(["HLEN", K.an(r, qk(st))]);
    const tot = Object.values(pl).filter((p) => p.t >= 0).length;
    early = tot > 0 && n >= tot;
  }
  if (!force && !early && now < st.pEnd + (st.phase === "q" ? GRACE : 0)) return false;
  const got = await R(["SET", K.lk(r), "1", "NX", "PX", 4000]);
  if (!got) return false;
  try {
    const fresh = await load(r);
    if (!fresh || fresh.phase !== st.phase || fresh.qi !== st.qi) return false;
    Object.assign(st, fresh);
    if (st.phase === "pick") {
      const raw = hobj(await R(["HGETALL", K.pk(r, qk(st))]));
      st.picks = {};
      for (const [t, id] of Object.entries(raw)) if (legal(st, Number(t), id)) st.picks[t] = id;
      st.phase = "reveal"; st.pEnd = now + REVEAL_MS;
    } else if (st.phase === "reveal") {
      // عدّ تنازلي ٣، ٢، ١ قبل ظهور السؤال للجميع في اللحظة نفسها
      nextQuestion(st);
      st.phase = "q"; st.qStart = now + CD_MS; st.pEnd = st.qStart + st.cfg.tQ * 1000;
    } else if (st.phase === "q") {
      const pl2 = await players(r);
      const an = hobj(await R(["HGETALL", K.an(r, qk(st))]));
      const tt = {}, answered = [];
      for (const [pid, j] of Object.entries(an)) {
        const p = pl2[pid]; if (!p) continue;
        const x = JSON.parse(j);
        if (!answered.includes(p.t)) answered.push(p.t);
        if (x.c === st.cur.a && (tt[p.t] == null || x.ms < tt[p.t])) tt[p.t] = x.ms;
      }
      st.last = resolve(st, st.picks || {}, tt, answered);
      st.log = (st.log || []).concat({ qi: st.qi, l: st.cur.l, a: st.cur.o[st.cur.a], f: st.last.fastest, res: st.last.res }).slice(-80);
      st.phase = "res"; st.pEnd = now + RES_MS;
    } else if (st.phase === "res") {
      if (st.qi + 1 >= st.cfg.nq) {
        st.phase = "end"; st.pEnd = 0;
        // الجولة لصاحب أعلى نقاط، والتعادل في القمة لا يعطي أحدًا جولة
        const sc = scores(st), top = Math.max(...sc), w = sc.filter((x) => x === top).length === 1 ? sc.indexOf(top) : -1;
        st.wins = st.wins || st.cfg.teams.map(() => 0);
        st.roundWinner = w;
        if (w >= 0) st.wins[w] += 1;
        st.matchOver = st.wins.some((x) => x >= (st.cfg.bo || 1));
      }
      else { st.qi += 1; st.picks = {}; st.last = null; st.cur = null; st.phase = "pick"; st.pEnd = now + st.cfg.tPick * 1000; }
    }
    await save(st);
    return true;
  } finally { await R(["DEL", K.lk(r)]); }
}

async function view(st, pid, now) {
  const r = st.code, pl = await players(r);
  const me = okPid(pid) ? pl[pid] : null, myT = me ? me.t : -1;
  const v = {
    code: r, cfg: st.cfg, phase: st.phase, qi: st.qi, pEnd: st.pEnd, now, nodes: st.nodes, scores: scores(st),
    roster: st.cfg.teams.map((_, t) => Object.values(pl).filter((p) => p.t === t).map((p) => p.n)),
    me: me ? { n: me.n, t: me.t } : null,
    round: st.round || 1, wins: st.wins || st.cfg.teams.map(() => 0), roundWinner: st.roundWinner ?? -1, matchOver: !!st.matchOver,
    spec: Object.values(pl).filter((p) => p.t < 0).map((p) => p.n),
    log: (st.log || []).slice(-40),
  };
  if (st.phase === "pick") {
    const pk = hobj(await R(["HGETALL", K.pk(r, qk(st))]));
    v.picked = st.cfg.teams.map((_, t) => !!pk[t]);
    if (myT >= 0) v.myPick = pk[myT] || null;
  }
  if (["reveal", "q", "res"].includes(st.phase)) v.picks = st.picks || {};
  // الوضع الغامض: صمود مواقع الخصوم مخفي حتى نهاية اللعبة
  if (st.cfg.mys && st.phase !== "end") v.nodes = st.nodes.map((n) => (n.o === myT && myT >= 0 ? n : { ...n, hp: null }));
  if (st.phase === "q") v.qStart = st.qStart;
  if (st.phase === "q" && now < st.qStart) { v.cd = true; v.answered = st.cfg.teams.map(() => 0); }
  else if (st.phase === "q") {
    const an = hobj(await R(["HGETALL", K.an(r, qk(st))]));
    v.cur = { l: st.cur.l, q: st.cur.q, o: st.cur.o };
    v.answered = st.cfg.teams.map((_, t) => Object.keys(an).filter((p) => pl[p] && pl[p].t === t).length);
    if (me && an[pid]) v.myAns = JSON.parse(an[pid]);
  }
  if (st.phase === "res") {
    v.cur = st.cur; v.last = st.last;
    const an = hobj(await R(["HGETALL", K.an(r, qk(st))]));
    if (me && an[pid]) v.myAns = JSON.parse(an[pid]);
  }
  return v;
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  let s = ""; for await (const c of req) { s += c; if (s.length > 20000) break; }
  try { return JSON.parse(s || "{}"); } catch { return {}; }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const now = Date.now();
  try {
    if (req.method === "GET" && req.query.solo) {
      return res.json({ qs: soloSet(Math.max(5, Math.min(40, Number(req.query.solo) || 30))) });
    }
    if (req.method === "GET") {
      const r = String(req.query.r || "").toUpperCase();
      if (!okCode(r)) return res.status(400).json({ error: "code" });
      const v = await R(["GET", K.v(r)]);
      if (v == null) return res.status(404).json({ error: "room" });
      if (req.query.since && String(req.query.since) === String(v)) return res.json({ same: true, now });
      const st = await load(r);
      if (!st) return res.status(404).json({ error: "room" });
      return res.json({ v: Number(v), ...(await view(st, req.query.pid, now)) });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "method" });
    const b = await readBody(req);
    if (b.a === "create") {
      const n = Math.max(2, Math.min(6, Array.isArray(b.teams) ? b.teams.length : 4));
      const cols = Array.isArray(b.colors) ? b.colors : [];
      const teams = Array.from({ length: n }, (_, i) => ({ n: clean(b.teams && b.teams[i], 20) || NAMES[i], c: PALETTE.includes(cols[i]) ? cols[i] : COLORS[i] }));
      const pick = (x, arr, d) => (arr.includes(Number(x)) ? Number(x) : d);
      const cfg = { teams, title: clean(b.title, 40), bo: pick(b.bo, [1, 2, 3], 1), mys: !!b.mys, nq: pick(b.nq, [5, 10, 15, 20, 30], 20), tPick: pick(b.tPick, [8, 10, 15, 20], 10), tQ: pick(b.tQ, [10, 15, 20, 30], 15) };
      let code = "";
      for (let k = 0; k < 8; k++) { code = rnd(4, CODE_CH); if (!(await R(["EXISTS", K.s(code)]))) break; }
      const hk = rnd(24, "abcdefghijklmnopqrstuvwxyz0123456789");
      const st = { code, hk, created: now, cfg, round: 1, wins: teams.map(() => 0), phase: "lobby", qi: 0, pEnd: 0, nodes: buildMap(n), used: [], picks: {}, cur: null, last: null };
      await save(st);
      return res.json({ code, hk });
    }
    const r = String(b.r || "").toUpperCase();
    if (!okCode(r)) return res.status(400).json({ error: "code" });
    const st = await load(r);
    if (!st) return res.status(404).json({ error: "room" });
    const host = typeof b.hk === "string" && b.hk === st.hk;

    if (b.a === "join") {
      // من لا يحدد فريقًا يدخل متفرجًا، ثم يختار فريقه
      const t = b.t == null ? -1 : Number(b.t), name = clean(b.n, 24);
      if (!name || !(t >= -1 && t < st.cfg.teams.length)) return res.status(400).json({ error: "bad" });
      const pid = okPid(b.pid) ? b.pid : rnd(12, "abcdefghijklmnopqrstuvwxyz0123456789");
      if ((await R(["HLEN", K.p(r)])) >= 60 && !okPid(b.pid)) return res.status(409).json({ error: "full" });
      await R(["HSET", K.p(r), pid, JSON.stringify({ n: name, t })]);
      await R(["EXPIRE", K.p(r), TTL]);
      await bump(r);
      return res.json({ pid });
    }
    if (b.a === "shuffle" || b.a === "reset" || b.a === "cfg") {
      if (!host) return res.status(403).json({ error: "host" });
      if (st.phase !== "lobby") return res.status(409).json({ error: "phase" });
      if (b.a === "cfg") {
        const pick = (x, arr, d) => (arr.includes(Number(x)) ? Number(x) : d);
        st.cfg.nq = pick(b.nq, [5, 10, 15, 20, 30], st.cfg.nq);
        st.cfg.tQ = pick(b.tQ, [10, 15, 20, 30], st.cfg.tQ);
        st.cfg.tPick = pick(b.tPick, [8, 10, 15, 20], st.cfg.tPick);
        st.cfg.bo = pick(b.bo, [1, 2, 3], st.cfg.bo || 1);
        if (typeof b.mys === "boolean") st.cfg.mys = b.mys;
        await save(st);
        return res.json({ ok: true });
      }
      const pl = await players(r), ids = Object.keys(pl), n = st.cfg.teams.length;
      for (let i = ids.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [ids[i], ids[j]] = [ids[j], ids[i]]; }
      // التوزيع العشوائي يبدأ من فريق عشوائي حتى لا يكون الفريق الأول دائمًا الأكبر
      const s0 = crypto.randomInt(n);
      const args = [];
      ids.forEach((id, i) => { args.push(id, JSON.stringify({ ...pl[id], t: b.a === "reset" ? -1 : (s0 + i) % n })); });
      if (args.length) await R(["HSET", K.p(r), ...args]);
      await bump(r);
      return res.json({ ok: true });
    }
    if (b.a === "tick") { await advance(st, now); return res.json({ ok: true }); }
    if (b.a === "skip") {
      if (!host) return res.status(403).json({ error: "host" });
      if (st.phase !== "q") return res.status(409).json({ error: "phase" });
      // يُحفظ السؤال المتخطى في قائمة مراجعة، ويأتي سؤال جديد بعدّ جديد ومفتاح إجابات جديد
      await R(["LPUSH", "wahat:skipped", JSON.stringify({ l: st.cur.l, q: st.cur.q, a: st.cur.o[st.cur.a], at: now })]);
      await R(["LTRIM", "wahat:skipped", 0, 499]);
      st.qBase = (st.qBase || 0) + 1000;
      nextQuestion(st);
      st.qStart = now + CD_MS; st.pEnd = st.qStart + st.cfg.tQ * 1000; st.skips = (st.skips || 0) + 1;
      await save(st);
      return res.json({ ok: true });
    }
    if (b.a === "start" || b.a === "next" || b.a === "again") {
      if (!host) return res.status(403).json({ error: "host" });
      if (b.a === "start" && st.phase === "lobby") { st.phase = "pick"; st.qi = 0; st.pEnd = now + st.cfg.tPick * 1000; await save(st); }
      else if (b.a === "next" && st.phase === "res") await advance(st, now, true);
      else if (b.a === "again" && st.phase === "end") {
        // مفاتيح الأسئلة تُبنى برقم السؤال، فنبدأ العدّ من رقم جديد حتى لا تختلط باللعبة السابقة
        // بعد حسم المباراة تبدأ مباراة جديدة من الصفر، وإلا فهي الجولة التالية
        const fresh = !!st.matchOver || b.fresh === true;
        Object.assign(st, { phase: "lobby", qi: 0, pEnd: 0, nodes: buildMap(st.cfg.teams.length), picks: {}, cur: null, last: null, log: [], qBase: (st.qBase || 0) + 1000,
          round: fresh ? 1 : (st.round || 1) + 1, wins: fresh ? st.cfg.teams.map(() => 0) : st.wins, matchOver: false, roundWinner: -1 });
        await save(st);
      }
      return res.json({ ok: true });
    }
    const pl = await players(r);
    const me = okPid(b.pid) ? pl[b.pid] : null;
    if (!me) return res.status(403).json({ error: "player" });
    if (b.a === "team") {
      const t = Number(b.t);
      if (!(t >= -1 && t < st.cfg.teams.length)) return res.status(400).json({ error: "bad" });
      // أثناء اللعب: المتفرج ينضم لأي فريق، أما من في فريق فلا ينتقل حتى لا يعرف أهداف فريقين
      if (st.phase !== "lobby" && st.phase !== "end" && me.t >= 0) return res.status(409).json({ error: "locked" });
      await R(["HSET", K.p(r), b.pid, JSON.stringify({ ...me, t })]);
      await bump(r);
      return res.json({ ok: true });
    }
    if (b.a === "pick") {
      if (st.phase !== "pick" || now > st.pEnd + GRACE) return res.status(409).json({ error: "phase" });
      if (me.t < 0) return res.status(403).json({ error: "spectator" });
      if (!legal(st, me.t, String(b.id))) return res.status(400).json({ error: "target" });
      await R(["HSET", K.pk(r, qk(st)), String(me.t), String(b.id)]);
      await R(["EXPIRE", K.pk(r, qk(st)), TTL]);
      await bump(r);
      await advance(st, now);
      return res.json({ ok: true });
    }
    if (b.a === "answer") {
      const c = Number(b.c);
      if (st.phase !== "q" || now < st.qStart || now > st.pEnd + GRACE || !(c >= 0 && c < 4)) return res.status(409).json({ error: "phase" });
      if (me.t < 0) return res.status(403).json({ error: "spectator" });
      const ok = await R(["HSETNX", K.an(r, qk(st)), b.pid, JSON.stringify({ c, ms: now - st.qStart })]);
      await R(["EXPIRE", K.an(r, qk(st)), TTL]);
      if (ok) { await bump(r); await advance(st, now); }
      return res.json({ ok: !!ok });
    }
    return res.status(400).json({ error: "action" });
  } catch (e) {
    return res.status(500).json({ error: "server", detail: String(e.message || e).slice(0, 200) });
  }
}
