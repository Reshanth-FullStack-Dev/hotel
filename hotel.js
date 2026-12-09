/*
 Hotel-for-a-day bot (Node.js 18+, no dependencies).

 Env:  HOTEL_KEY=<your key>             (never commit it to GitHub)
       ANTHROPIC_API_KEY=<optional>     (LLM reads comments/messages; else keyword rules)
 Run:  start the day on the web page, then immediately:  node hotel.js

 Live overrides while the day runs: edit override.json, e.g.
   {"blocked_rooms":[204],"cleaners":1,"repairers":1}
*/
const fs = require("fs");
const readline = require("readline");

// Load .env if present (without overwriting existing env vars)
try {
  for (const line of fs.readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
} catch {}

const BASE = "https://ai-interview.azzurrohotels.com:3007/api/hotel/v1";
const KEY = process.env.HOTEL_KEY;
if (!KEY) { console.error("Set HOTEL_KEY first"); process.exit(1); }
const HDR = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
const RANK = { single: 0, double: 1, family: 2 };
const REPAIR_MIN = 45;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => {
  const line = `${new Date().toTimeString().slice(0, 8)} ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`;
  console.log(line);
  try { fs.appendFileSync("bot.log", line + "\n"); } catch {}
};

// ---------- HTTP: <=5 req/s, gentle retries ----------
let last = 0;
async function call(method, path, body, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const wait = 230 - (Date.now() - last);
    if (wait > 0) await sleep(wait);
    last = Date.now();
    try {
      const r = await fetch(BASE + path, {
        method, headers: HDR, body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      if (r.status === 429 || r.status >= 500) { await sleep(600 * (i + 1)); continue; }
      let data; try { data = await r.json(); } catch { data = {}; }
      if (r.status >= 400) {
        log(`HTTP ${r.status} ${method} ${path}`, JSON.stringify(body), JSON.stringify(data));
        return { __httpError: r.status, data };
      }
      dump(method, path, data);
      return data;
    } catch (e) { log("net error", e.message); await sleep(600); }
  }
  return null;
}

const dumped = {};
function dump(method, path, data) {
  const k = method + " " + path.split("?")[0];
  dumped[k] = (dumped[k] || 0) + 1;
  if (dumped[k] <= 3) fs.appendFileSync("debug.log", `${k}\n${JSON.stringify(data).slice(0, 1500)}\n\n`);
}

// hotel_time -> minutes since midnight ('HH:MM', ISO, or number)
function toMin(t) {
  if (t == null) return null;
  if (typeof t === "number") return t;
  const m = String(t).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  return m ? +m[1] * 60 + +m[2] + (m[3] ? +m[3] / 60 : 0) : null;
}

// ---------- optional LLM ----------
async function llmJson(prompt) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: process.env.MODEL || "claude-sonnet-4-6", max_tokens: 300, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json();
    return JSON.parse(j.content[0].text.match(/\{[\s\S]*\}/)[0]);
  } catch (e) { log("llm failed, using rules:", e.message); return null; }
}

// ---------- guest comments -> room preferences ----------
const prefCache = new Map();
const FLOOR_WORDS = { ground: 1, bottom: 1, lowest: 1, first: 1, second: 2, third: 3, fourth: 4, top: 4, highest: 4 };

function parseCommentRules(b) {
  const c = (b.comment || "").trim();
  const baseRank = RANK[b.room_type] ?? 0;
  const p = { floorMin: null, floorMax: null, preferFloorMin: null, minRank: baseRank };
  if (!c) return p;
  const t = c.toLowerCase();

  // Negative floor constraints (e.g. "not ground floor", "avoid 1st floor")
  if (/\b(?:not|no|avoid|away from)\s+(?:the\s+)?(?:ground|1st|first|bottom)\s+floor\b/.test(t)) {
    p.floorMin = 2;
  } else if (/\b(?:not|no|avoid|away from)\s+(?:the\s+)?(?:top|4th|fourth|highest)\s+floor\b/.test(t)) {
    p.floorMax = 3;
  }

  // Specific floor number (digit or word)
  const dm = t.match(/\b(\d)(?:st|nd|rd|th)?\s*floor\b|\bfloor\s*(\d)\b/);
  const wm = t.match(/\b(ground|bottom|lowest|first|second|third|fourth|top|highest)\s+floor\b/);
  const fl = dm ? +(dm[1] || dm[2]) : wm ? FLOOR_WORDS[wm[1]] : null;
  if (fl && fl >= 1 && fl <= 4) {
    if (/\b(?:nothing|not|no higher than|no more than)\s+above\b|\b(?:or lower|and below|or below|at most|maximum|max)\b/.test(t)) {
      p.floorMax = Math.min(p.floorMax ?? 4, fl);
    } else if (/\b(?:below|lower than|under)\b/.test(t)) {
      p.floorMax = Math.min(p.floorMax ?? 4, Math.max(1, fl - 1));
    } else if (/\b(?:or higher|and above|or above|at least|minimum|min|\+)\b/.test(t) || /floor\s*\d\s*\+/.test(t)) {
      p.floorMin = Math.max(p.floorMin ?? 1, fl);
    } else if (/\b(?:above|higher than)\b/.test(t)) {
      p.floorMin = Math.max(p.floorMin ?? 1, Math.min(4, fl + 1));
    } else if (p.floorMin == null && p.floorMax == null) {
      p.floorMin = p.floorMax = fl;
    }
  } else if (/\b(?:high|upper)\s+floor\b|\b(?:great|nice|good|city|ocean|sea)?\s*view\b/.test(t)) {
    p.floorMin = Math.max(p.floorMin ?? 1, 3);
  } else if (/\b(?:low|lower)\s+floor\b|\b(?:scared|afraid)\s+of\s+heights\b|\bvertigo\b/.test(t)) {
    p.floorMax = Math.min(p.floorMax ?? 4, 2);
  }

  // Mobility / step-free / ground-floor hints (incl. multilingual)
  if (/\b(?:no stairs|avoid stairs|can'?t (?:do|use|climb) stairs|unable to (?:do|use|climb) stairs|difficulty (?:with )?stairs|struggle.*stairs|no lift|no elevator|without lift|wheelchair|step[- ]?free|mobility|elderly|bad knee|knee|hip|crutches|walker|cane|stroller|pram|heavy luggage|accessible|disabled|planta baja|sin escaleras|silla de ruedas|rez-de-chaussée|sans escalier|fauteuil roulant|erdgeschoss|keine treppen|rollstuhl|piano terra|senza scale|sedia a rotelle|térreo|sem escadas|cadeira de rodas)\b/.test(t)) {
    p.floorMax = 1;
  }

  // Soft quiet preference
  if (/\b(?:quiet|quietest|peaceful|light sleeper|away from (?:the )?(?:street|noise|road|lift|elevator)|tranquil\w*|calme|ruhig|silenzioso)\b/.test(t)) {
    p.preferFloorMin = 3;
  }

  // Space / upgrade / extra bed
  if (/\b(?:more space|spacious|bigger|larger|extra bed|cot|crib|sofa bed|rollaway|upgrade|two beds|twin|double bed|queen bed|king bed|joining me|joining us|cama extra|más grande|lit supplémentaire|plus grand|zusatzbett|größer|letto aggiunto|più grande|cama extra|maior)\b/.test(t)) {
    p.minRank = Math.min(2, baseRank + 1);
  }
  if (/\bfamily room\b|\b(?:two|three|2|3|4)\s+(?:kids|children)\b/.test(t)) {
    p.minRank = 2;
  }
  return p;
}

async function commentPrefs(b) {
  const c = (b.comment || "").trim();
  const key = b.booking_id + "|" + (b.room_type || "") + "|" + c;
  if (prefCache.has(key)) return prefCache.get(key);
  const p = parseCommentRules(b);
  if (c && process.env.ANTHROPIC_API_KEY) {
    const j = await llmJson(
      `Hotel has floors 1-4, rooms single<double<family. Booked room_type="${b.room_type}", children=${b.children ?? 0}. Guest booking comment: "${c}". ` +
      `Reply ONLY JSON {"floor_min":int|null,"floor_max":int|null,"min_type":"single"|"double"|"family"} ` +
      `giving constraints ONLY if the comment really affects which room suits them.`
    );
    if (j) {
      p.floorMin = j.floor_min ?? null;
      p.floorMax = j.floor_max ?? null;
      p.minRank = Math.max(RANK[b.room_type] ?? 0, RANK[j.min_type || "single"] ?? 0);
    }
  }
  prefCache.set(key, p);
  return p;
}

// ---------- messages ----------
const KW = {
  safety: /\b(?:fire|smoke|smoking|gas|fumes|spark|sparks|sparking|shock|electrocut\w*|live wire|exposed wire|short circuit|hurt|injur\w*|bleed\w*|faint\w*|passed out|unconscious|dizzy|ambulance|paramedic|emergency|unsafe|danger\w*|choking|burn|burning|medical|chest pain|heart attack|allergic|anaphylax\w*|can'?t breathe|difficulty breathing|carbon monoxide|co alarm|co detector|fire alarm|smoke alarm|broken glass|shattered glass|trapped|locked inside|intruder|break[- ]?in|threat\w*|harass\w*|hospital|doctor|slipped and fell|fell down|fell over|i fell|fuego|incendio|humo|fuga de gas|olor a quemado|chispa\w*|herid\w*|sangr\w*|emergencia|peligro|vidrio roto|cristal roto|atrapad\w*|feu|incendie|fumée|fuite de gaz|étincelle\w*|bless\w*|saign\w*|urgence|verre cassé|feuer|brand|rauch|funken|stromschlag|verletzt|notfall|gefahr|fuoco|fumo|fuga di gas|scintilla|ferit\w*|pericolo|vetro rotto|fogo|incêndio|fumaça|vazamento de gás|faísca|choque|perigo|vidro quebrado)\b|\bcut (?:my|myself|his|her|their|finger|hand|foot|leg)\b/,
  refund: /\b(?:refund\w*|money back|compensat\w*|reimburs\w*|charge ?back|pay me back|overcharg\w*|charged twice|double.?charg\w*|billing error|waive|discount|partial credit|free night|credit my|reembols\w*|devolv\w*|descuento|cobrado dos veces|rembours\w*|réduction|facturé deux fois|rückerstatt\w*|erstatt\w*|geld zurück|entschädig\w*|rabatt|rimbors\w*|risarc\w*|sconto)\b/,
  noise: /\b(?:noise|noisy|loud|loudly|music|party|parties|shouting|yelling|screaming|banging|thumping|stomping|barking|racket|commotion|disturb\w*|can'?t sleep|cannot sleep|kept awake|woke me|slamming|drilling|ruido|ruidoso|música|fiesta|gritos|no puedo dormir|bruit|bruyant|musique|fête|lärm|laut|musik|geschrei|rumore|rumoroso|urla|barulho|barulhento)\b/,
  late_arrival: /\b(?:late arrival|arriving late|arrive late|after midnight|delayed|flight|running behind|running late|stuck in traffic|missed.*train|hold (?:my|our) room|check ?in late|arrive (?:around|at|after) (?:2[0-3]|1\d|\d{1,2})\s*(?:pm|:\d\d)|llegar tarde|llegada tardía|retras\w*|vuelo|medianoche|arriver tard|arrivée tardive|retard|vol|minuit|spät ankom\w*|verspät\w*|flug|mitternacht|arrivare tardi|ritardo|volo|mezzanotte|chegar tarde|atras\w*|voo|meia-noite)\b/,
  early_checkin: /\b(?:early check[- ]?in|arrive early|arriving early|early arrival|before check[- ]?in|check[- ]?in early|room ready early|drop (?:off )?(?:my|our) bags|leave (?:my|our) luggage|llegar temprano|entrar antes|dejar las maletas|arriver tôt|enregistrement anticipé|déposer les bagages|früh eincheck\w*|früher anreisen|arrivare presto|check-in anticipato|chegar cedo|check-in antecipado)\b/,
  lost_property: /\b(?:lost|left behind|forgot|misplaced|left (?:my|a)|checked out.*left|perd[ií]|olvid[eé]|dej[eé] mi|perdu|oublié|laissé m[oa]n?|verloren|vergessen|liegen gelassen|perso|dimenticato|lasciato|perdi|esqueci|deixei)\b/,
};

const EXPLICIT_BROKEN = /\b(?:broken|not working|doesn'?t work|don'?t work|stopped working|out of order|malfunction\w*|faulty|won'?t (?:turn on|turn off|open|close|lock|flush|drain|heat|cool|connect)|can'?t (?:lock|open|close|turn on|turn off)|no hot water|no water|no power|power out|blown fuse|no wifi|no wi-fi|no internet|leak\w*|dripping|flood\w*|clog\w*|backed up|overflow\w*|stuck|jammed|flicker\w*|locked out|too hot|too cold|freezing|smell\w*|odor|odour|mold|damp|no funciona|roto|rota|averiad\w*|gotea\w*|sin agua|agua caliente|poca agua|arreglar\w*|reparar\w*|mal olor|ne fonctionne pas|ne marche pas|cassé\w*|en panne|fuite|fuit|pas d'eau|eau chaude|réparer|mauvaise odeur|funktioniert nicht|geht nicht|kaputt|defekt|leck\w*|tropft|kein wasser|warmes wasser|reparieren|gestank|non funziona|rotto|rotta|guast\w*|perdita|gocciola|niente acqua|acqua calda|riparare|cattivo odore|não funciona|quebrado|estragado|vazamento|pingando|sem água|água quente|consertar|mau cheiro)\b/;
const ROOM_NOUN = /\b(?:heater|heating|radiator|thermostat|air ?con|a\/c|ac|bulb|lamp|lights?|tv|television|remote|wifi|wi-fi|internet|toilet|shower|bath|sink|tap|faucet|drain|pipe|door|lock|key ?card|window|fan|outlet|socket|plug|kettle|fridge|hair ?dryer|curtain|blind|mattress|bed|safe|water|ducha|inodoro|baño|aire acondicionado|calefacción|ventana|puerta|cerradura|luz|lámpara|grifo|agua|douche|toilettes|climatisation|chauffage|fenêtre|porte|serrure|lumière|dusche|toilette|klimaanlage|heizung|fenster|tür|schloss|licht|doccia|bagno|aria condizionata|riscaldamento|finestra|porta|serratura|luce|chuveiro|banheiro|ar condicionado|aquecedor|janela|porta|fechadura)\b/;
const PROBLEM_HINT = /\b(?:broken|problem|issue|wrong|dead|cold|loose|cracked|damaged|dirty|stain\w*|missing|not|doesn'?t|don'?t|won'?t|can'?t|isn'?t|aren'?t|unable|fix|repair|buzz\w*|hiss\w*|wet|soaked|poca|sin|no|roto|rota|sucio|sucia|sale|pas|cassé|sale|kein|nicht|schmutzig|poca|niente|sporco|sem|não|sujo)\b/;

const ALL_TOPICS = [...Object.keys(KW), "room_problem", "question"];

function classifyRules(text) {
  const low = text.toLowerCase();
  const t = Object.keys(KW).filter((k) => KW[k].test(low));

  const aboutOtherRoom = /\b(?:next door|neighbor|neighbour|hallway|corridor|above|upstairs|downstairs|other room|outside|another guest|al lado|vecino|pasillo|voisin|couloir|nachbar|flur|vicino|corridoio|vizinho|corredor)\b/.test(low);
  const hasExplicitBroken = EXPLICIT_BROKEN.test(low);
  const hasNounAndHint = ROOM_NOUN.test(low) && PROBLEM_HINT.test(low);

  // Only tag room_problem if it's genuinely an issue in the guest's room
  if (hasExplicitBroken || hasNounAndHint) {
    const isJustNoise = t.includes("noise") && aboutOtherRoom && !/\b(?:broken|not working|doesn'?t work|leak\w*|flood\w*|clog\w*|no hot water|no water|stuck|jammed|smell|mold|dirty|faulty|out of order|no funciona|ne fonctionne pas|funktioniert nicht|non funziona|não funciona)\b/.test(low);
    const isJustLost = t.includes("lost_property") && !hasExplicitBroken && /\b(?:missing|left|forgot|lost|perd|olvid|perdu|oublié|verloren|vergessen)\b/.test(low);
    if (!isJustNoise && !isJustLost) t.push("room_problem");
  }

  // Suppress late_arrival on "late checkout"
  if (t.includes("late_arrival") && /\blate check[- ]?out\b/.test(low) && !/\b(?:flight|delayed|arrive|arrival|midnight|running behind)\b/.test(low)) {
    t.splice(t.indexOf("late_arrival"), 1);
  }

  if (text.includes("?") || text.includes("¿") || !t.length) t.push("question");
  const safetyNeedsRepair = t.includes("safety") && /\b(?:wire|outlet|socket|plug|spark\w*|gas|heater|ac|air ?con|leak\w*|flood\w*|glass|window|door|lock|pipe|lamp|light|kettle|fridge|shower|toilet|railing|balcony|alarm|socket|enchufe|prise|steckdose|presa|tomada)\b/.test(low);
  return {
    topics: t,
    escalate: t.includes("refund") || t.includes("safety"),
    repair: t.includes("room_problem") || safetyNeedsRepair,
  };
}

async function classify(text) {
  const j = await llmJson(
    `Hotel guest message: "${text}". Reply ONLY JSON {"topics":[...],"escalate":bool,"needs_repair":bool}. ` +
    `topics from: room_problem,noise,late_arrival,early_checkin,refund,lost_property,safety,question (all that apply). ` +
    `escalate true only if guest wants money back/compensation/refund or someone could get hurt/safety emergency. needs_repair true only if something in the guest's room is broken or needs maintenance.`
  );
  if (j && Array.isArray(j.topics)) {
    let t = j.topics.filter((x) => ALL_TOPICS.includes(x));
    if (!t.length) t = ["question"];
    return { topics: t, escalate: !!j.escalate || t.includes("refund") || t.includes("safety"), repair: !!j.needs_repair };
  }
  return classifyRules(text);
}

function replyText(topics, needsRepair) {
  const parts = [];
  if (topics.includes("safety")) parts.push("Your safety comes first - I've alerted our manager and staff are coming right away.");
  if (topics.includes("refund")) parts.push("I'm sorry about this. I've passed your request to our manager, who will contact you about it.");
  if (topics.includes("room_problem")) {
    parts.push(needsRepair
      ? "Sorry about the problem - our repair person is on the way to your room."
      : "Sorry about the issue in your room - our team is taking care of it right away.");
  }
  if (topics.includes("noise")) parts.push("Apologies for the noise; we're looking into it now.");
  if (topics.includes("late_arrival")) parts.push("Thanks for letting us know - we'll hold your room for your late arrival.");
  if (topics.includes("early_checkin")) parts.push("We'll do our best to have your room ready early.");
  if (topics.includes("lost_property")) parts.push("We'll check for your item and let you know as soon as we find it.");
  if (topics.includes("question") && !parts.length) parts.push("Thanks for your message - happy to help, our front desk team will get right back to you with those details.");
  return parts.join(" ") || "Thanks for your message - we're looking into it.";
}

// ---------- notice parsing ----------
const notices = new Map(); // key -> { key, text, rooms: Set<number>, startMin: number, endMin: number }

function parseDurationMin(t) {
  const hm = t.match(/\bfor\s+(\d+)\s*hours?\b/);
  if (hm) return +hm[1] * 60;
  const mm = t.match(/\bfor\s+(\d+)\s*minutes?\b/);
  if (mm) return +mm[1];
  if (/\bhalf an hour\b|\b30 min/.test(t)) return 30;
  if (/\btwo hours?\b/.test(t)) return 120;
  if (/\bthree hours?\b/.test(t)) return 180;
  return 60;
}

function parseNotice(text) {
  const rooms = new Set();
  for (const m of text.matchAll(/\b([1-4]0[1-5])\b/g)) rooms.add(+m[1]);
  if (!rooms.size) return null;

  const low = text.toLowerCase();
  let startMin = null, endMin = null;
  const range = low.match(/\b(?:between|from)\s+(\d{1,2}:\d{2})\s+(?:and|to|-)\s+(\d{1,2}:\d{2})\b/);
  if (range) {
    startMin = toMin(range[1]);
    endMin = toMin(range[2]);
  } else {
    const at = low.match(/\b(?:at|by|before)\s+(\d{1,2}:\d{2})\b/) || low.match(/(\d{1,2}:\d{2})/);
    if (at) {
      startMin = toMin(at[1]);
      endMin = startMin + parseDurationMin(low);
    }
  }
  if (startMin == null || endMin == null) return null;
  const key = [...rooms].sort((a, b) => a - b).join(",") + `@${startMin}-${endMin}`;
  return { key, text, rooms, startMin, endMin };
}

// ---------- state ----------
const bookings = new Map(), waiting = new Map(), msgs = new Map(), dirtySince = new Map();
const repairQ = [];
const pendingRepairsByGuest = new Map(); // booking_id -> { prio, at }
const repairBusy = { room: null, until: 0 };
const seenNoticeTexts = new Set();
const seenEventIds = new Set();
let nowMin = 360, after = 0, needBookingsRefresh = false;

const loadOverride = () => { try { return JSON.parse(fs.readFileSync("override.json", "utf8")); } catch { return {}; } };

function eventIdNum(id) {
  if (typeof id === "number" && Number.isFinite(id)) return id;
  const m = String(id ?? "").match(/(\d+)/);
  return m ? +m[1] : null;
}

function applyEvent(e) {
  const eid = e.event_id;
  if (eid != null) {
    const key = String(eid);
    if (seenEventIds.has(key) && e.type !== "notice") return;
    seenEventIds.add(key);
  }
  const t = e.type, d = e.data || {};
  const ot = toMin(e.occurred_at) ?? nowMin;
  const bid = d.booking_id;
  if (t !== "notice") log("EVENT", eid, e.occurred_at, t, JSON.stringify(d));
  if (t === "booking.created") {
    const b = d.booking && typeof d.booking === "object" ? d.booking : d;
    bookings.set(b.booking_id, { ...b });
  } else if (t === "booking.changed") {
    if (bookings.has(bid)) {
      const { booking_id, ...rest } = d;
      const patch = d.changes && typeof d.changes === "object" ? d.changes
        : d.booking && typeof d.booking === "object" ? d.booking
        : rest;
      if (d.field && ("new" in d || "value" in d)) patch[d.field] = "new" in d ? d.new : d.value;
      Object.assign(bookings.get(bid), patch);
      prefCache.clear();
    } else if (bid) {
      needBookingsRefresh = true;
    }
  } else if (t === "booking.cancelled") {
    if (bookings.has(bid)) bookings.get(bid).status = "cancelled";
    waiting.delete(bid);
  } else if (t === "guest.arrived") {
    if (!waiting.has(bid)) { waiting.set(bid, ot); log("ARRIVED", bid, "at", ot); }
  } else if (t === "guest.checked_out") {
    dirtySince.set(String(d.room), ot);
    waiting.delete(bid);
    if (bid && bookings.has(bid)) bookings.get(bid).status = "checked_out";
  } else if (t === "message.received") {
    if (!msgs.has(d.message_id)) {
      msgs.set(d.message_id, { booking_id: bid, text: d.text || "", at: ot, done: false });
    }
  } else if (t === "repair.finished") {
    repairBusy.room = null;
  } else if (t === "notice") {
    const txt = (d.text || "").trim();
    if (txt && !seenNoticeTexts.has(txt)) {
      seenNoticeTexts.add(txt);
      log("!!!!!!!! NOTICE:", txt);
      fs.appendFileSync("notices.txt", `${Math.round(nowMin)}: ${txt}\n`);
      const parsed = parseNotice(txt);
      if (parsed && !notices.has(parsed.key)) {
        notices.set(parsed.key, parsed);
        log("PARSED NOTICE:", parsed.key);
      }
    }
  }
}

async function pollEvents() {
  for (let page = 0; page < 20; page++) {
    const r = await call("GET", `/events?after=${encodeURIComponent(after)}`);
    if (!r || r.__httpError) return;
    if (r.hotel_time != null && toMin(r.hotel_time) != null) nowMin = toMin(r.hotel_time);
    const evs = r.events || (Array.isArray(r) ? r : []);
    let maxNum = eventIdNum(after) ?? 0;
    for (const e of evs) {
      applyEvent(e);
      const n = eventIdNum(e.event_id);
      if (n != null && n > maxNum) maxNum = n;
    }
    const prevAfter = after;
    const nxt = r.next ?? r.next_after;
    if (evs.length > 0) {
      if (nxt != null && nxt !== "" && nxt !== 0 && nxt !== "0") {
        after = nxt;
      } else {
        after = maxNum;
      }
    }
    if (evs.length < 50 || after === prevAfter) return;
  }
}

// ---------- decisions ----------
function roomInfo(r) {
  const num = parseInt(r.room, 10);
  const rank = RANK[r.type] ?? { 1: 0, 2: 0, 3: 1, 4: 1, 5: 2 }[num % 10];
  return { num, floor: r.floor ?? Math.floor(num / 100), rank };
}
const isFree = (r, assignBlocked) => !r.occupied_by && r.clean && !r.cleaner_inside && !assignBlocked.has(roomInfo(r).num);

function isStrictRoom(r, p) {
  const { floor, rank } = roomInfo(r);
  if (rank < p.minRank) return false;
  if (p.floorMin != null && floor < p.floorMin) return false;
  if (p.floorMax != null && floor > p.floorMax) return false;
  if (p.preferFloorMin != null && floor < p.preferFloorMin) return false;
  return true;
}

function upcomingNeeds() {
  let stepFree = 0, family = 0;
  for (const b of bookings.values()) {
    if (["cancelled", "checked_out", "in_house"].includes(b.status)) continue;
    if (b.step_free) stepFree++;
    if (b.room_type === "family") family++;
  }
  return { stepFree, family };
}

async function pickRoom(b, rooms, assignBlocked, waited, opts = {}) {
  const p = await commentPrefs(b);
  const baseRank = RANK[b.room_type] ?? 0;
  const keepFloor1 = !b.step_free && p.floorMax !== 1;
  const needs = upcomingNeeds();

  let base = rooms.filter((r) => isFree(r, assignBlocked) && roomInfo(r).rank >= baseRank);
  if (b.step_free) base = base.filter((r) => roomInfo(r).floor === 1);
  if (!base.length) return null;

  const hardOk = (r) => {
    const { floor, rank } = roomInfo(r);
    return rank >= p.minRank && (p.floorMin == null || floor >= p.floorMin) && (p.floorMax == null || floor <= p.floorMax);
  };
  const softOk = (r) => hardOk(r) && (p.preferFloorMin == null || roomInfo(r).floor >= p.preferFloorMin);

  let cands = base.filter(softOk);
  if (!cands.length) cands = base.filter(hardOk);

  if (!cands.length) {
    const cleaningStrict = rooms.some((r) => {
      const info = roomInfo(r);
      return !r.occupied_by && r.cleaner_inside && !assignBlocked.has(info.num) &&
        info.rank >= baseRank && (!b.step_free || info.floor === 1) && isStrictRoom(r, p);
    });
    if (!opts.forceRelax && cleaningStrict && waited < 22) return null;
    cands = base;
  }

  // Avoid burning the last family room for a non-family guest if a smaller room is being cleaned
  if (!opts.forceRelax && baseRank < 2 && waited < 12 && needs.family > 0 && cands.every((r) => roomInfo(r).rank === 2)) {
    const cleaningSmaller = rooms.some((r) => {
      const info = roomInfo(r);
      return !r.occupied_by && r.cleaner_inside && !assignBlocked.has(info.num) &&
        info.rank >= baseRank && info.rank < 2 && (!b.step_free || info.floor === 1);
    });
    if (cleaningSmaller) return null;
  }

  cands.sort((a, c) => {
    const ia = roomInfo(a), ic = roomInfo(c);
    const aHard = hardOk(a) ? 0 : 1, cHard = hardOk(c) ? 0 : 1;
    if (aHard !== cHard) return aHard - cHard;
    if (ia.rank !== ic.rank) return ia.rank - ic.rank;
    if (keepFloor1) {
      const aF1 = ia.floor === 1 ? 1 : 0, cF1 = ic.floor === 1 ? 1 : 0;
      if (aF1 !== cF1) return aF1 - cF1;
    }
    if (p.preferFloorMin != null) {
      const aQ = ia.floor >= p.preferFloorMin ? 0 : 1, cQ = ic.floor >= p.preferFloorMin ? 0 : 1;
      if (aQ !== cQ) return aQ - cQ;
    }
    return ia.num - ic.num;
  });
  return cands[0] || null;
}

const unknownTries = new Map();
async function refreshBookings(updateExisting = false) {
  const first = await call("GET", "/bookings?page=1");
  if (!first || first.__httpError) return;
  const pages = first.pages || 1;
  const lists = [first];
  for (let p = 2; p <= pages; p++) {
    const res = await call("GET", `/bookings?page=${p}`);
    if (res && !res.__httpError) lists.push(res);
  }
  for (const br of lists) {
    for (const b of br.bookings || (Array.isArray(br) ? br : [])) {
      if (!bookings.has(b.booking_id)) {
        bookings.set(b.booking_id, b);
      } else if (updateExisting) {
        const cur = bookings.get(b.booking_id);
        const keepStatus = ["in_house", "checked_out", "cancelled"].includes(cur.status) ? cur.status : b.status;
        Object.assign(cur, b, { status: keepStatus });
        prefCache.clear();
      }
    }
  }
}

function summarizeRooms(rooms, assignBlocked) {
  const occ = rooms.filter((r) => r.occupied_by).length;
  const cleanFree = rooms.filter((r) => isFree(r, assignBlocked)).map((r) => r.room);
  const dirty = rooms.filter((r) => !r.clean && !r.occupied_by && !r.cleaner_inside).map((r) => r.room);
  const cleaning = rooms.filter((r) => r.cleaner_inside).map((r) => r.room);
  return `occ=${occ} free=${JSON.stringify(cleanFree)} dirty=${JSON.stringify(dirty)} cleaning=${JSON.stringify(cleaning)} blocked=${JSON.stringify([...assignBlocked])}`;
}

if (require.main === module) {
  readline.createInterface({ input: process.stdin }).on("line", async (line) => {
    const [cmd, a, b] = line.trim().split(/\s+/);
    const room = (x) => (isNaN(+x) ? x : +x);
    if (cmd === "clean") log("manual clean ->", JSON.stringify(await call("POST", "/clean", { room: room(a) })));
    else if (cmd === "repair") log("manual repair ->", JSON.stringify(await call("POST", "/repair", { room: room(a) })));
    else if (cmd === "assign") log("manual assign ->", JSON.stringify(await call("POST", "/assign", { booking_id: a, room: room(b) })));
    else if (cmd === "block" || cmd === "unblock" || cmd === "cleaners") {
      const ov = loadOverride();
      if (cmd === "cleaners") ov.cleaners = +a;
      else { const set = new Set(ov.blocked_rooms || []); cmd === "block" ? set.add(+a) : set.delete(+a); ov.blocked_rooms = [...set]; }
      fs.writeFileSync("override.json", JSON.stringify(ov)); log("override ->", JSON.stringify(ov));
    } else log("commands: clean R | repair R | assign BOOKING ROOM | block R | unblock R | cleaners N");
  });
}

async function main() {
  fs.appendFileSync("bot.log", `\n===== NEW RUN ${new Date().toISOString()} =====\n`);
  const t0 = Date.now();
  let fin = 0, loopCount = 0, lastHourRefresh = -1;
  await refreshBookings(true);
  log(`Loaded ${bookings.size} bookings`);

  while (true) {
    loopCount++;
    if (nowMin >= 1300 || loopCount % 10 === 1) {
      const st = await call("GET", "/status");
      if (st && !st.__httpError) {
        const done = st.finished || st.done || ["finished", "done", "complete", "ended"].includes(st.status);
        fin = done ? fin + 1 : 0;
        if (fin >= 2 && Date.now() - t0 > 20000) { log("day finished"); break; }
      }
    }

    await pollEvents();
    const curHour = Math.floor(nowMin / 60);
    if (needBookingsRefresh || curHour > lastHourRefresh) {
      needBookingsRefresh = false;
      lastHourRefresh = curHour;
      await refreshBookings(true);
    }

    const ov = loadOverride();
    const cleanBlocked = new Set(ov.blocked_rooms || []);
    const noticeBlocked = new Set();
    const noticeUrgentClean = new Map();
    for (const n of notices.values()) {
      if (nowMin < n.endMin) {
        for (const rNum of n.rooms) {
          noticeBlocked.add(rNum);
          if (nowMin < n.startMin) {
            const prev = noticeUrgentClean.get(rNum);
            if (prev == null || n.startMin < prev) noticeUrgentClean.set(rNum, n.startMin);
          }
        }
      }
    }
    const assignBlocked = new Set([...cleanBlocked, ...noticeBlocked]);
    const nClean = ov.cleaners ?? 2, nRep = ov.repairers ?? 1;

    const rr = await call("GET", "/rooms");
    if (!rr || rr.__httpError) { await sleep(500); continue; }
    const rooms = rr.rooms || (Array.isArray(rr) ? rr : []);
    if (rr.hotel_time != null && toMin(rr.hotel_time) != null) nowMin = toMin(rr.hotel_time);
    if (!rooms.length) { await sleep(500); continue; }

    for (const r of rooms)
      if (!r.clean && !r.occupied_by && !dirtySince.has(String(r.room))) dirtySince.set(String(r.room), nowMin);
    const byGuest = new Map(rooms.filter((r) => r.occupied_by).map((r) => [String(r.occupied_by), r.room]));

    // 1) messages first (safety deadline is only 30 min)
    for (const [mid, m] of [...msgs.entries()].sort((a, b) => a[1].at - b[1].at)) {
      if (m.done) continue;
      const { topics, escalate, repair } = await classify(m.text);
      const res = await call("POST", "/reply", { message_id: mid, text: replyText(topics, repair), topics, escalate });
      if (res && (!res.__httpError || (res.__httpError >= 400 && res.__httpError < 500))) {
        m.done = true;
        if (!res.__httpError) {
          log("REPLY", mid, topics.join(","), escalate, repair ? "+repair" : "");
          if (repair) {
            const prio = topics.includes("safety") ? 0 : 1;
            const room = byGuest.get(String(m.booking_id));
            if (room != null) {
              if (!repairQ.some((q) => q.room === room) && repairBusy.room !== room) {
                repairQ.push({ room, prio, at: m.at, tries: 0 });
              }
            } else {
              pendingRepairsByGuest.set(String(m.booking_id), { prio, at: m.at });
            }
          }
        }
      }
    }

    // 2) notice evacuations
    const displacedGuests = [];
    for (const [rNum, deadline] of noticeUrgentClean.entries()) {
      const rObj = rooms.find((r) => roomInfo(r).num === rNum);
      if (!rObj || !rObj.occupied_by) continue;
      const bid = String(rObj.occupied_by);
      if (!bookings.has(bid)) await refreshBookings();
      const b = bookings.get(bid) || { booking_id: bid, room_type: rObj.type || "double", step_free: false, comment: "" };
      const timeLeft = deadline - nowMin;
      const dest = await pickRoom(b, rooms, assignBlocked, timeLeft <= 50 ? 25 : 0, { forceRelax: timeLeft <= 45 });
      if (dest) {
        const res = await call("POST", "/assign", { booking_id: bid, room: dest.room });
        if (res && !res.__httpError) {
          log("NOTICE MOVE", bid, rObj.room, "->", dest.room);
          rObj.occupied_by = null;
          rObj.clean = false;
          dirtySince.set(String(rObj.room), nowMin);
          dest.occupied_by = bid;
          byGuest.set(bid, dest.room);
          if (bookings.has(bid)) bookings.get(bid).room = dest.room;
        }
      } else {
        displacedGuests.push(b);
      }
    }

    // 3) arrivals (longest waiting first)
    let refreshed = false;
    const waitingSorted = [...waiting.entries()].sort((a, b) => a[1] - b[1]);
    for (const [bid, since] of waitingSorted) {
      let b = bookings.get(bid);
      if (b && b.status === "cancelled") { waiting.delete(bid); continue; }
      if (byGuest.has(String(bid))) { waiting.delete(bid); continue; }
      const waited = nowMin - since;
      if (waited > 35) { waiting.delete(bid); log("WAIT EXPIRED", bid, "waited", Math.round(waited)); continue; }
      if (!b) {
        if (!refreshed) { await refreshBookings(); refreshed = true; b = bookings.get(bid); }
        if (!b) {
          const n = (unknownTries.get(bid) || 0) + 1; unknownTries.set(bid, n);
          log("unknown booking", bid, "try", n);
          if (n < 4) continue;
          b = { booking_id: bid, room_type: "single", step_free: false, comment: "" };
        }
      }
      const room = await pickRoom(b, rooms, assignBlocked, waited, { forceRelax: waited >= 22 });
      if (room) {
        const res = await call("POST", "/assign", { booking_id: bid, room: room.room });
        if (res && !res.__httpError) {
          log("ASSIGN", bid, `(${b.room_type},sf=${!!b.step_free})`, "->", room.room, "at", Math.round(nowMin));
          room.occupied_by = bid;
          byGuest.set(String(bid), room.room);
          waiting.delete(bid);
          if (bookings.has(bid)) { bookings.get(bid).status = "in_house"; bookings.get(bid).room = room.room; }
          if (pendingRepairsByGuest.has(String(bid))) {
            const pr = pendingRepairsByGuest.get(String(bid));
            pendingRepairsByGuest.delete(String(bid));
            if (!repairQ.some((q) => q.room === room.room)) repairQ.push({ room: room.room, prio: pr.prio, at: pr.at, tries: 0 });
          }
        } else if (res && res.__httpError >= 400 && res.__httpError < 500) {
          waiting.delete(bid);
        }
      } else if (waited >= 1) {
        log("NO ROOM YET", bid, `waited=${Math.round(waited)} type=${b.room_type} sf=${!!b.step_free} c="${b.comment || ""}"`, summarizeRooms(rooms, assignBlocked));
      }
    }

    // 4) cleaning: notice rooms first, then waiting/displaced guests, then scarce upcoming needs, then oldest dirty
    let busy = rooms.filter((r) => r.cleaner_inside).length;
    const neededGuests = [
      ...displacedGuests,
      ...[...waiting.keys()].map((bid) => bookings.get(bid)).filter(Boolean),
    ];
    const hasCleanStepFree = rooms.some((r) => isFree(r, assignBlocked) && roomInfo(r).floor === 1);
    const hasCleanFamily = rooms.some((r) => isFree(r, assignBlocked) && roomInfo(r).rank === 2);
    const needs = upcomingNeeds();

    const cleanPrio = (r) => {
      const { num, floor, rank } = roomInfo(r);
      if (noticeUrgentClean.has(num)) return 0;
      for (const b of neededGuests) {
        if (rank >= (RANK[b.room_type] ?? 0) && (!b.step_free || floor === 1)) return 1;
      }
      if (!hasCleanStepFree && needs.stepFree > 0 && floor === 1) return 2;
      if (!hasCleanFamily && needs.family > 0 && rank === 2) return 2;
      return 3;
    };

    const dirty = rooms
      .filter((r) => !r.clean && !r.occupied_by && !r.cleaner_inside && !cleanBlocked.has(roomInfo(r).num))
      .sort((a, b) => cleanPrio(a) - cleanPrio(b) ||
        (noticeUrgentClean.get(roomInfo(a).num) ?? 9999) - (noticeUrgentClean.get(roomInfo(b).num) ?? 9999) ||
        (dirtySince.get(String(a.room)) ?? nowMin) - (dirtySince.get(String(b.room)) ?? nowMin));

    for (const r of dirty.slice(0, Math.max(0, nClean - busy))) {
      const res = await call("POST", "/clean", { room: r.room });
      if (res && !res.__httpError) { log("CLEAN", r.room, "ready_at", res.ready_at); busy++; }
    }

    // 5) repairs: one repairer, 45-minute jobs
    if (repairBusy.room != null && nowMin > repairBusy.until + 2) repairBusy.room = null;
    if (repairQ.length && repairBusy.room == null && nRep > 0) {
      repairQ.sort((a, b) => a.prio - b.prio || a.at - b.at);
      const j = repairQ.shift();
      const repRes = await call("POST", "/repair", { room: j.room });
      if (repRes && !repRes.__httpError) {
        repairBusy.room = j.room;
        repairBusy.until = toMin(repRes.ready_at) ?? (nowMin + REPAIR_MIN);
        log("REPAIR", j.room, "ready_at", repRes.ready_at || repairBusy.until);
      } else if ((j.tries || 0) < 5) {
        j.tries = (j.tries || 0) + 1;
        repairQ.push(j);
      }
    }
    await sleep(300);
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { toMin, parseCommentRules, classifyRules, parseNotice, pickRoom, roomInfo };
