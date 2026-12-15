// منطق لعبة «واحات»: الخريطة، الأهداف المسموحة، حلّ نتيجة السؤال، النقاط
import { BANK } from "./bank.js";

export const FULL = { city: 2, well: 1, castle: 3, center: 3 };
export const PTS = { city: 1, well: 1, castle: 3, center: 5 };
export const COLORS = ["#2e7d32", "#8d5524", "#c62828", "#1565c0", "#6a1b9a", "#ef6c00"];
// ألوان يختار منها المضيف لون كل فريق
export const PALETTE = [...COLORS, "#00838f", "#ad1457", "#455a64", "#9e9d24"];
export const NAMES = ["النخيل", "السدر", "الطلح", "الغضا", "الأثل", "السمر"];

export function buildMap(n) {
  const nodes = [], C = 500;
  const dd = (Math.min(26, (360 / n) * 0.26) * Math.PI) / 180;
  const P = (r, b) => ({ x: Math.round(C + r * Math.cos(b)), y: Math.round(C + r * Math.sin(b)) });
  for (let i = 0; i < n; i++) {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
    nodes.push({ id: "k" + i, k: "castle", s: i, o: i, hp: FULL.castle, ...P(405, a) });
    nodes.push({ id: `c${i}a`, k: "city", s: i, o: i, hp: FULL.city, ...P(200, a) });
    nodes.push({ id: `c${i}b`, k: "city", s: i, o: i, hp: FULL.city, ...P(305, a - dd) });
    nodes.push({ id: `c${i}c`, k: "city", s: i, o: i, hp: FULL.city, ...P(305, a + dd) });
    nodes.push({ id: "w" + i, k: "well", s: -1, o: -1, hp: FULL.well, ...P(n === 2 ? 300 : 335, a + Math.PI / n) });
  }
  nodes.push({ id: "g", k: "center", s: -1, o: -1, hp: FULL.center, x: C, y: C });
  return nodes;
}

export function legal(st, t, id) {
  const n = st.nodes.find((x) => x.id === id);
  if (!n || n.o === t) return false;
  if (n.k === "castle") return n.s === t || st.nodes.some((x) => x.k === "city" && x.s === n.s && x.o === t);
  if (n.k === "center") {
    const w = st.nodes.filter((x) => x.k === "well");
    return w.filter((x) => x.o === t).length >= Math.min(2, w.length);
  }
  return true;
}

export function scores(st) {
  const s = st.cfg.teams.map(() => 0);
  for (const n of st.nodes) if (n.o >= 0) s[n.o] += PTS[n.k];
  return s;
}

const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// أسئلة التحدي الفردي: تُرسل مع موضع الجواب لأن اللاعب يلعب وحده على جهازه
export function soloSet(n) {
  const pool = shuffle(BANK.slice()).slice(0, n);
  return pool.map((b) => { const order = shuffle([0, 1, 2, 3]); return { l: b.l, q: b.q, o: order.map((k) => b.o[k]), a: order.indexOf(0) }; });
}

export function nextQuestion(st) {
  let pool = BANK.filter((b) => !st.used.includes(b.i));
  if (!pool.length) { st.used = []; pool = BANK.slice(); }
  // الحرف أولًا عشوائيًا، ثم سؤال منه، حتى لا تطغى الحروف الكثيرة الأسئلة
  const letters = [...new Set(pool.map((b) => b.l))];
  const L = letters[Math.floor(Math.random() * letters.length)];
  const cands = pool.filter((b) => b.l === L);
  const b = cands[Math.floor(Math.random() * cands.length)];
  st.used.push(b.i);
  const order = shuffle([0, 1, 2, 3]);
  st.cur = { i: b.i, l: b.l, q: b.q, o: order.map((k) => b.o[k]), a: order.indexOf(0) };
}

// tt: {فريق: زمن أول إجابة صحيحة بالملّي ثانية}، answered: الفرق التي أجاب منها أحد
export function resolve(st, picks, tt, answered) {
  const n = st.cfg.teams.length, res = [], took = new Set();
  const order = Object.keys(tt).map(Number).sort((a, b) => tt[a] - tt[b]);
  const fastest = order.length ? order[0] : -1;
  for (let t = 0; t < n; t++) {
    if (tt[t] != null) continue;
    res.push({ t, id: picks[t] || null, r: answered.includes(t) ? "miss" : "none" });
  }
  for (const t of order) {
    const id = picks[t];
    if (!id) { res.push({ t, id: null, r: "nopick", x2: t === fastest }); continue; }
    const nd = st.nodes.find((x) => x.id === id);
    if (!nd || !legal(st, t, id)) { res.push({ t, id, r: "bad" }); continue; }
    if (took.has(id)) { res.push({ t, id, r: "late" }); continue; }
    if (nd.o >= 0 && tt[nd.o] != null && tt[nd.o] < tt[t]) { res.push({ t, id, r: "blk", by: nd.o }); continue; }
    const dmg = t === fastest ? 2 : 1;
    nd.hp -= dmg;
    if (nd.hp <= 0) { nd.o = t; nd.hp = FULL[nd.k]; took.add(id); res.push({ t, id, r: "take", x2: dmg > 1 }); }
    else res.push({ t, id, r: "hit", x2: dmg > 1 });
  }
  return { res, tt, fastest };
}
