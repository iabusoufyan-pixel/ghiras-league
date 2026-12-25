// لعبة «صور السر»: لوحة ٦×٦ من الصور، لأربع أسر، بقائد يلمّح وصور مشتركة
// GET  /api/surat?r=CODE[&k=KEY|&h=HOST]   → الحالة (والخريطة السرية لمن معه المفتاح)
// POST /api/surat {a:"create"}              → {code, hk, kk}
// POST /api/surat {a, r, hk, ...}           → reveal(i) | pass | undo | round | turn(f) | end | timer(s)
import crypto from "node:crypto";
import { R } from "./_wahat/redis.js";
import { IMGS } from "./_surat/imgs.js";

const TTL = 24 * 3600;
const KEY = (r) => "surat:r:" + r;
const CODE_CH = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const rnd = (n, ch) => Array.from(crypto.randomBytes(n), (b) => ch[b % ch.length]).join("");
const okCode = (r) => typeof r === "string" && /^[A-Z0-9]{4}$/.test(r);
const FAMS = [
  { n: "النخيل", c: "#2f7d4f" },
  { n: "السدر", c: "#2b6cb0" },
  { n: "الطلح", c: "#d9822b" },
  { n: "الغضا", c: "#8c2f4b" },
];
// الشراكات في الصور المشتركة
const PAIRS = [[0, 1], [1, 2], [2, 3], [3, 0]];

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function newBoard(st) {
  const imgs = shuffle([...IMGS]).slice(0, 36);
  const key = [];
  for (let f = 0; f < 4; f++) for (let i = 0; i < 6; i++) key.push(String(f));
  PAIRS.forEach(([a, b]) => key.push("s" + a + b));
  for (let i = 0; i < 7; i++) key.push("n");
  key.push("x");
  st.board = imgs;
  st.key = shuffle(key);
  st.rev = {};
  st.score = [0, 0, 0, 0];
  st.hist = [];
  st.over = false;
  st.winner = null;
  st.turn = st.start;
  st.tAt = Date.now();
  st.last = null;
}

function partners(k) { return k[0] === "s" ? [Number(k[1]), Number(k[2])] : null; }

function snapshot(st) {
  return JSON.stringify({ rev: st.rev, score: st.score, turn: st.turn, over: st.over, winner: st.winner, last: st.last, tAt: st.tAt });
}

function nextTurn(st) { st.turn = (st.turn + 1) % 4; st.tAt = Date.now(); }

// هل كشفت أسرة كل صورها الست؟
function checkOver(st) {
  for (let f = 0; f < 4; f++) {
    const own = st.key.map((k, i) => (k === String(f) ? i : -1)).filter((i) => i >= 0);
    if (own.every((i) => st.rev[i] !== undefined)) { st.over = true; st.winner = f; return; }
  }
}

function reveal(st, i) {
  if (st.over || !(i >= 0 && i < 36) || st.rev[i] !== undefined) return;
  st.hist.push(snapshot(st));
  if (st.hist.length > 40) st.hist.shift();
  const f = st.turn, k = st.key[i];
  st.rev[i] = f;
  let end = false, msg;
  if (k === String(f)) { st.score[f] += 1; msg = "ok"; }
  else if (k[0] === "s") {
    const p = partners(k);
    if (p.includes(f)) { st.score[f] += 2; msg = "shared"; }
    else { st.score[p[0]] += 1; st.score[p[1]] += 1; end = true; msg = "sharedOther"; }
  } else if (k === "n") { end = true; msg = "neutral"; }
  else if (k === "x") { st.score[f] -= 3; end = true; msg = "trap"; }
  else { st.score[Number(k)] += 1; end = true; msg = "gift"; }
  st.last = { i, f, k, msg, at: Date.now() };
  checkOver(st);
  if (end && !st.over) nextTurn(st);
}

function endRound(st) {
  if (st.counted) return;
  st.totals = st.totals.map((t, f) => t + st.score[f]);
  st.rounds.push([...st.score]);
  st.counted = true;
  st.over = true;
}

function publicState(st, withKey, isHost) {
  const o = {
    code: st.code, fams: FAMS, round: st.round, turn: st.turn, board: st.board, rev: st.rev,
    score: st.score, totals: st.totals, rounds: st.rounds, over: st.over, winner: st.winner,
    counted: !!st.counted, last: st.last, tAt: st.tAt, tLen: st.tLen, v: st.v, now: Date.now(),
    canUndo: st.hist.length > 0,
  };
  // الصور المكشوفة يُعرف نوعها للجميع
  o.open = {};
  for (const i in st.rev) o.open[i] = st.key[i];
  if (withKey) o.key = st.key;
  if (isHost) o.kk = st.kk;
  return o;
}

async function load(r) { const x = await R(["GET", KEY(r)]); return x ? JSON.parse(x) : null; }
async function save(st) { st.v = (st.v || 0) + 1; await R(["SET", KEY(st.code), JSON.stringify(st), "EX", TTL]); }

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    if (req.method === "GET") {
      const r = String(req.query.r || "").toUpperCase();
      if (!okCode(r)) return res.status(400).json({ error: "code" });
      const st = await load(r);
      if (!st) return res.status(404).json({ error: "notfound" });
      if (req.query.since && Number(req.query.since) === st.v) return res.json({ same: true, v: st.v });
      const isHost = !!req.query.h && req.query.h === st.hk;
      const withKey = isHost || (!!req.query.k && req.query.k === st.kk);
      return res.json(publicState(st, withKey, isHost));
    }
    if (req.method !== "POST") return res.status(405).end();
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    if (b.a === "create") {
      let code;
      for (let t = 0; t < 8; t++) { code = rnd(4, CODE_CH); if (!(await load(code))) break; }
      const st = { code, hk: rnd(16, CODE_CH.toLowerCase() + "0123456789"), kk: rnd(10, CODE_CH.toLowerCase()), round: 1, start: 0, totals: [0, 0, 0, 0], rounds: [], tLen: 120, counted: false };
      newBoard(st);
      await save(st);
      return res.json({ code, hk: st.hk, kk: st.kk });
    }
    const r = String(b.r || "").toUpperCase();
    if (!okCode(r)) return res.status(400).json({ error: "code" });
    const st = await load(r);
    if (!st) return res.status(404).json({ error: "notfound" });
    if (b.hk !== st.hk) return res.status(403).json({ error: "host" });
    switch (b.a) {
      case "reveal": reveal(st, Number(b.i)); break;
      case "pass": if (!st.over) { st.hist.push(snapshot(st)); nextTurn(st); } break;
      case "turn": if (b.f >= 0 && b.f < 4) { st.turn = Number(b.f); st.tAt = Date.now(); } break;
      case "undo": {
        const s = st.hist.pop();
        if (s && !st.counted) Object.assign(st, JSON.parse(s));
        break;
      }
      case "end": endRound(st); break;
      case "round":
        if (!st.counted) endRound(st);
        st.round += 1; st.start = (st.start + 1) % 4; st.counted = false;
        newBoard(st);
        break;
      case "timer": st.tLen = [0, 60, 90, 120, 180].includes(Number(b.s)) ? Number(b.s) : 120; st.tAt = Date.now(); break;
      case "reset":
        st.round = 1; st.start = 0; st.totals = [0, 0, 0, 0]; st.rounds = []; st.counted = false;
        newBoard(st);
        break;
      default: return res.status(400).json({ error: "action" });
    }
    await save(st);
    return res.json(publicState(st, true, true));
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
