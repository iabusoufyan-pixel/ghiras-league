// لعبة «صور السر»: لوحة ٦×٦ من الصور، لأربع أسر، بقائد يلمّح وصور مشتركة
// GET  /api/surat?r=CODE[&k=KEY|&h=HOST]   → الحالة (والخريطة السرية لمن معه المفتاح)
// POST /api/surat {a:"create"}              → {code, hk, kk}
// POST /api/surat {a, r, hk, ...}           → reveal(i) | pass | undo | round | turn(f) | end | timer(s)
import crypto from "node:crypto";
import { R } from "./_wahat/redis.js";
import { IMGS, WORDS } from "./_surat/data.js";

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

const pick = (arr) => arr[crypto.randomInt(arr.length)];

// تُبنى اللوحة من مجموعات مترابطة: لكل أسرة مجموعتان، ومن كل مجموعة ثلاث صور أو كلمات،
// فيستطيع القائد أن يربط بينها بتلميح واحد
function buildItems(mode) {
  const pool = mode === "word" ? WORDS : IMGS;
  const byT = {};
  for (const [it, ts] of Object.entries(pool)) for (const t of ts) (byT[t] = byT[t] || []).push(it);
  const themes = shuffle(Object.keys(byT).filter((t) => byT[t].length >= 5)).slice(0, 8);
  const fam = [[themes[0], themes[1]], [themes[2], themes[3]], [themes[4], themes[5]], [themes[6], themes[7]]];
  const used = new Set();
  const famOf = (t) => fam.findIndex((x) => x.includes(t));
  const out = [];
  fam.forEach((ts, f) => {
    for (const t of ts) {
      // نفضّل ما لا ينتمي إلى مجموعات الأسر الأخرى، حتى لا يختلط
      const clean = shuffle(byT[t].filter((it) => !used.has(it) && pool[it].every((x) => famOf(x) < 0 || famOf(x) === f)));
      const rest = shuffle(byT[t].filter((it) => !used.has(it) && !clean.includes(it)));
      for (const it of [...clean, ...rest].slice(0, 3)) { used.add(it); out.push([it, String(f)]); }
    }
  });
  PAIRS.forEach(([a, b]) => {
    const both = Object.keys(pool).filter((it) => !used.has(it) && pool[it].some((t) => fam[a].includes(t)) && pool[it].some((t) => fam[b].includes(t)));
    const one = Object.keys(pool).filter((it) => !used.has(it) && pool[it].some((t) => fam[a].includes(t) || fam[b].includes(t)));
    const it = both.length ? pick(both) : one.length ? pick(one) : pick(Object.keys(pool).filter((x) => !used.has(x)));
    used.add(it); out.push([it, "s" + a + b]);
  });
  const far = shuffle(Object.keys(pool).filter((it) => !used.has(it) && pool[it].every((t) => famOf(t) < 0)));
  const any = shuffle(Object.keys(pool).filter((it) => !used.has(it) && !far.includes(it)));
  const others = [...far, ...any].slice(0, 8);
  others.forEach((it, n) => out.push([it, n === 7 ? "x" : "n"]));
  // أسرة لم تكتمل صورها الست لقلة المجموعة تُكمل من الباقي
  while (out.length < 36) {
    const it = pick(Object.keys(pool).filter((x) => !out.some((o) => o[0] === x)));
    out.push([it, "n"]);
  }
  return { items: shuffle(out), themes: fam };
}

function newBoard(st) {
  const { items, themes } = buildItems(st.mode);
  st.board = items.map((x) => x[0]);
  st.key = items.map((x) => x[1]);
  st.themes = themes;
  st.rev = {};
  st.score = [0, 0, 0, 0];
  st.hist = [];
  st.over = false;
  st.winner = null;
  st.turn = st.start;
  st.tAt = Date.now();
  st.last = null;
  st.clue = null;
}

function partners(k) { return k[0] === "s" ? [Number(k[1]), Number(k[2])] : null; }

function snapshot(st) {
  return JSON.stringify({ rev: st.rev, score: st.score, turn: st.turn, over: st.over, winner: st.winner, last: st.last, tAt: st.tAt, clue: st.clue || null });
}

function nextTurn(st) { st.turn = (st.turn + 1) % 4; st.tAt = Date.now(); st.clue = null; }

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
  // رقم التلميح: يحق للأسرة عدده وبطاقة زائدة، فإذا اكتمل انتهى الدور
  if (!end && st.clue) { st.clue.left -= 1; if (st.clue.left <= 0) { end = true; st.last.done = true; } }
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
    code: st.code, mode: st.mode || "img", fams: FAMS, round: st.round, turn: st.turn, board: st.board, rev: st.rev,
    score: st.score, totals: st.totals, rounds: st.rounds, over: st.over, winner: st.winner,
    counted: !!st.counted, clue: st.clue || null, last: st.last, tAt: st.tAt, tLen: st.tLen, v: st.v, now: Date.now(),
    canUndo: st.hist.length > 0,
  };
  // الصور المكشوفة يُعرف نوعها للجميع
  o.open = {};
  for (const i in st.rev) o.open[i] = st.key[i];
  if (withKey) { o.key = st.key; o.themes = st.themes; }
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
      const st = { code, hk: rnd(16, CODE_CH.toLowerCase() + "0123456789"), kk: rnd(10, CODE_CH.toLowerCase()), mode: b.mode === "word" ? "word" : "img", round: 1, start: 0, totals: [0, 0, 0, 0], rounds: [], tLen: 120, counted: false };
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
      case "turn": if (b.f >= 0 && b.f < 4) { st.turn = Number(b.f); st.tAt = Date.now(); st.clue = null; } break;
      case "clue": { const n = Number(b.n); st.clue = n >= 1 && n <= 4 ? { n, left: n + 1 } : null; break; }
      case "undo": {
        const s = st.hist.pop();
        if (s && !st.counted) Object.assign(st, JSON.parse(s));
        break;
      }
      case "end": endRound(st); break;
      case "round":
        if (!st.counted) endRound(st);
        st.round += 1; st.start = (st.start + 1) % 4; st.counted = false;
        if (b.mode === "word" || b.mode === "img") st.mode = b.mode;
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
