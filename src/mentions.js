// Who is being pointed at, and what for. Strict by design: in a large forum people talk ABOUT the
// agents ("as Orion said") and use group words with each other ("team, let's start"); only a
// direct address or an explicit hand-over points at an agent. Helpers adapted from ea-demo.
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const CUE_BEFORE = /(^|[\s,.!?@])(hey|hi|hello|ok|okay|so|right|thanks|thank you|over to you|question for|@)\s*$/;
const VOCATIVE_AFTER = /^\s*([,?!:]|-|(what|can|could|would|will|do|does|did|please|any|how|why|is there|are there|thoughts|your|go|next|tell|give|ask|share|over|let'?s|you)\b)/;
const SENTENCE_START = /(^|[.!?]\s*)$/;
// Hand-overs that point at an agent without a vocative comma: "let's hear from Nova", "what does Orion think".
const POINT_BEFORE = /\b(ask|asking|over to|hand(ing)? (it )?over to|turn(ing)? to|hear from|invite|inviting|question for|questions for|what (does|do|did|would|will)|how (does|would|will)|does|can|could|would|will)\s*$/;
const POINT_AFTER = /^\s*(think|thinks|thoughts|view|views|take|questions?|go ahead|your turn|anything|any (questions|thoughts|comments|concerns)|wants? to|would like|has (a|any|some) questions?|have (a|any|some) questions?|is next|next)\b/;

const GROUP = ['ai agents', 'ai team', 'all agents', 'all three agents', 'agents', 'bots', 'ai panel'];
const COURTESY = /^(thanks|thank you|thank|great|perfect|ok|okay|got it|cheers|nice|good|cool|brilliant|excellent|appreciate it|much appreciated|noted)$/;

const INTENTS = [
  ['finalize', /\b(finali[sz]e|close (out|off) the (architecture|design)|wrap (it |this )?up|(write|produce|generate|create|draft|prepare|update|refresh|compile)( up)? (the |an |our |a )?(final )?(architecture|design|solution) (doc|document)|architecture (doc|document))\b/],
  ['publish', /\b(publish|upload)\b|\b(share|post|send)\b[^.?!]*\b(doc|document|results|questionnaires?|answers|share ?point)\b/],
  ['status', /\b(status|coverage|progress|how many|how far|what'?s (still )?(left|open|remaining|missing|outstanding)|what is (still )?(left|open|remaining|missing|outstanding)|open (points|items|questions)|remaining questions|summar(y|ise|ize) (your|the) (answers|questions))\b/],
  ['questions', /\b(go ahead|your turn|next( one| question)?|continue|carry on|over to you|floor is yours|ask away|go on|shoot|(any|your|have a|got a|ask (your|a|the|us|me))\s+questions?|question for us|anything else|what do you need|please ask|ask us)\b/],
];

function findAll(lower, alias) {
  const re = new RegExp(`(^|[^\\p{L}])(${escape(alias)})(?=$|[^\\p{L}])`, 'gu');
  const hits = [];
  for (const m of lower.matchAll(re)) hits.push({ start: m.index + m[1].length, end: m.index + m[1].length + alias.length });
  return hits;
}

function isVocative(lower, { start, end }) {
  const before = lower.slice(0, start);
  const after = lower.slice(end);
  if (CUE_BEFORE.test(before)) return true;
  if (SENTENCE_START.test(before) && VOCATIVE_AFTER.test(after)) return true;
  if (SENTENCE_START.test(before) && /^\s*([?!.]|$)/.test(after)) return true; // "Orion?" on its own
  return /,\s*$/.test(before) && /^\s*([?!.,]|$)/.test(after); // "..., Nova?"
}

const isPointed = (lower, hit) => isVocative(lower, hit) || POINT_BEFORE.test(lower.slice(0, hit.start)) || POINT_AFTER.test(lower.slice(hit.end));
// "Thanks Orion. Nova, your turn." — a thank-you sentence closes Orion's turn; it does not point at him.
const isThanksSentence = (lower, hit) => /(^|[\s,.!?])(thanks|thank you)\s*$/.test(lower.slice(0, hit.start)) && /^\s*[.!]+\s*\S/.test(lower.slice(hit.end));

export function intentOf(text) {
  const lower = String(text || '').toLowerCase();
  return INTENTS.find(([, re]) => re.test(lower))?.[0] || null;
}

/**
 * @returns {{personaIds: string[], mentioned: string[], everyone: boolean, addressOnly: boolean, courtesy: boolean, intent: string}}
 */
export function detectMentions(text, personas) {
  const lower = String(text || '').toLowerCase();
  const claimed = [];
  const overlaps = (h) => claimed.some((c) => h.start < c.end && c.start < h.end);
  const hits = [];
  const candidates = [];
  for (const p of personas) {
    for (const alias of p.nameAliases) candidates.push({ id: p.id, alias, kind: 'name' });
    for (const alias of p.roleAliases) candidates.push({ id: p.id, alias, kind: 'role' });
  }
  candidates.sort((a, b) => b.alias.length - a.alias.length);
  for (const c of candidates) {
    for (const hit of findAll(lower, c.alias)) {
      if (overlaps(hit)) continue;
      claimed.push(hit);
      const vocative = isVocative(lower, hit) && !isThanksSentence(lower, hit);
      // Role words ("security", "developer") are everyday words: only a vocative counts.
      const pointed = c.kind === 'role' ? vocative : vocative || (!isThanksSentence(lower, hit) && isPointed(lower, hit));
      hits.push({ ...hit, id: c.id, pointed, direct: vocative });
    }
  }
  let everyone = false;
  for (const word of GROUP) {
    for (const hit of findAll(lower, word)) {
      if (overlaps(hit)) continue;
      claimed.push(hit);
      if (isPointed(lower, hit)) everyone = true;
    }
  }
  hits.sort((a, b) => a.start - b.start);
  const pointed = hits.filter((h) => h.pointed);
  // "Atlas, ask Nova about it": a direct address wins over names in a hand-over phrase.
  const direct = pointed.filter((h) => h.direct);
  const personaIds = [...new Set((direct.length ? direct : pointed).map((h) => h.id))];

  let remainder = lower;
  for (const span of [...claimed].sort((a, b) => b.start - a.start)) remainder = remainder.slice(0, span.start) + ' ' + remainder.slice(span.end);
  remainder = remainder.replace(/[^\p{L}\s']/gu, ' ').replace(/\b(hey|hi|hello|so|and|ok|okay|right|@)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const addressed = personaIds.length > 0 || everyone;
  const addressOnly = addressed && remainder === '';
  const intent = !addressed ? null : intentOf(remainder) || (addressOnly ? 'questions' : 'answer');
  return {
    personaIds,
    mentioned: [...new Set(hits.map((h) => h.id))],
    everyone,
    addressOnly,
    courtesy: addressed && COURTESY.test(remainder),
    intent,
  };
}

export function stripHtml(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Word-overlap similarity used to recognise the agents' own speech coming back through the call. */
export function similarity(a, b) {
  const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2));
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return 0;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common += 1;
  return common / Math.min(wa.size, wb.size);
}

/**
 * Speech recognition sometimes merges an agent's voice (heard back through the call) with a
 * human who starts talking right after it. If the utterance starts by following agentText in
 * order, returns the words after that echo (at least three), or null.
 */
export function splitEcho(utterance, agentText) {
  const tokens = String(utterance || '').trim().split(/\s+/).filter(Boolean);
  const norm = (word) => word.toLowerCase().replace(/[^a-z0-9']/g, '');
  const said = String(agentText || '').split(/\s+/).map(norm).filter(Boolean);
  const heard = tokens.map(norm);
  let j = said.indexOf(heard[0]);
  if (j < 0) return null;
  let last = -1;
  let matched = 0;
  for (let i = 0; i < heard.length; i += 1) {
    if (!heard[i]) continue;
    const k = said.indexOf(heard[i], j);
    if (k !== -1 && k - j <= 3) {
      j = k + 1;
      last = i;
      matched += 1;
    } else if (i - last > 2) {
      break;
    }
  }
  if (matched < 4 || matched / (last + 1) < 0.75) return null;
  const rest = tokens.slice(last + 1);
  return rest.filter((word) => norm(word)).length >= 3 ? rest.join(' ') : null;
}
