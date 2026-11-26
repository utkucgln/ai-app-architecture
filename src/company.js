import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Marked } from 'marked';

const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const STOP = new Set('a an and are as at be by for from has have how in is it its may must no not of on or our per the their this to via what when where which who will with without we you your do does any all can should only into than then them they these those use used using'.split(' '));
const tokens = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}#\s-]/gu, ' ').split(/[\s-]+/).filter((t) => t.length > 1 && !STOP.has(t));

/**
 * Parses one company artifact: a "---" metadata block (key: value), Markdown body, and a
 * "## Questionnaire answers" section with lines "- <bank>#<n> [(partial)]: <answer>", where <bank>
 * is the question bank file name without ".md" (architect, developer, security).
 */
export function parseArtifact(markdown, file = '') {
  const text = String(markdown).replace(/\r\n/g, '\n');
  const meta = {};
  let body = text;
  const front = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (front) {
    for (const line of front[1].split('\n')) {
      const m = line.match(/^([\w-]+):\s*(.*)$/);
      if (m) meta[m[1].toLowerCase()] = m[2].trim();
    }
    body = text.slice(front[0].length);
  }
  const answers = [];
  const answerHeading = body.search(/^##\s+Questionnaire answers\s*$/m);
  const content = (answerHeading >= 0 ? body.slice(0, answerHeading) : body).trim();
  if (answerHeading >= 0) {
    for (const line of body.slice(answerHeading).split('\n')) {
      const m = line.match(/^\s*-\s*([a-z][\w-]*)#(\d+)\s*(\(partial\))?\s*:\s*(.+)$/i);
      if (m) answers.push({ bank: m[1].toLowerCase(), id: Number(m[2]), partial: Boolean(m[3]), text: m[4].trim() });
    }
  }
  const sections = [];
  let current = { heading: meta.title || file, lines: [] };
  for (const line of content.split('\n')) {
    const h = line.match(/^#{1,3}\s+(.+)$/);
    if (h) {
      if (current.lines.join('').trim()) sections.push(current);
      current = { heading: h[1].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.join('').trim()) sections.push(current);
  const id = meta.id || path.basename(file, '.md');
  return {
    id, file,
    title: meta.title || id,
    owner: meta.owner || '',
    version: meta.version || '',
    status: meta.status || '',
    updated: meta.updated || '',
    summary: meta.summary || '',
    content,
    answers,
    sections: sections.map((s) => ({ heading: s.heading, text: s.lines.join('\n').trim() })),
  };
}

/**
 * The organisation's standards the agents already know: loaded from the company folder,
 * used to pre-fill the questionnaires, to brief the agents and for cheap local retrieval
 * (keyword scoring, no model calls) when they answer, ask or draft.
 */
export class CompanyKnowledge {
  constructor(artifacts = []) {
    this.artifacts = artifacts;
    this.chunks = artifacts.flatMap((a) => a.sections.map((s) => ({ artifact: a, heading: s.heading, text: s.text, terms: tokens(`${a.title} ${s.heading} ${s.text}`) })));
    const df = new Map();
    for (const c of this.chunks) for (const t of new Set(c.terms)) df.set(t, (df.get(t) || 0) + 1);
    this.idf = (t) => Math.log(1 + this.chunks.length / (1 + (df.get(t) || 0)));
  }

  static load(dir) {
    if (!dir || !existsSync(dir)) return new CompanyKnowledge([]);
    const files = readdirSync(dir).filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md').sort();
    return new CompanyKnowledge(files.map((f) => parseArtifact(readFileSync(path.join(dir, f), 'utf8'), f)));
  }

  get size() {
    return this.artifacts.length;
  }

  get profile() {
    return this.artifacts.find((a) => /profile/i.test(a.title)) || this.artifacts[0] || null;
  }

  get name() {
    return this.profile?.title.split(/\s+[—-]\s+/)[0] || '';
  }

  get(id) {
    return this.artifacts.find((a) => a.id === id) || null;
  }

  /** Standard answers for one question bank ("architect", "developer", "security"). */
  answersFor(bank) {
    return this.artifacts.flatMap((a) => a.answers.filter((x) => x.bank === bank).map((x) => ({ ...x, docId: a.id, docTitle: a.title })));
  }

  /** Pre-fills a questionnaire with the company standards; returns how many questions were covered. */
  applyTo(questionnaire, bank) {
    let n = 0;
    for (const a of this.answersFor(bank)) if (questionnaire.applyStandard({ id: a.id, text: a.text, docId: a.docId, partial: a.partial })) n += 1;
    return n;
  }

  /** One-line catalogue for prompts. */
  catalog() {
    return this.artifacts.map((a) => `- ${a.id} ${a.title} (v${a.version}): ${a.summary}`).join('\n');
  }

  /** Short briefing for the agents' instructions. */
  briefing({ maxChars = 1500 } = {}) {
    const p = this.profile;
    if (!p) return '';
    const who = p.sections.find((s) => /who we are/i.test(s.heading))?.text || p.summary;
    return `${who.replace(/\n{2,}/g, '\n').slice(0, maxChars)}`;
  }

  /** Most relevant artifact passages for a query, as "[ID § heading]" blocks within maxChars. */
  search(query, { limit = 3, maxChars = 2500 } = {}) {
    const q = [...new Set(tokens(query))];
    if (!q.length || !this.chunks.length) return [];
    const scored = this.chunks.map((c) => {
      const tf = new Map();
      for (const t of c.terms) tf.set(t, (tf.get(t) || 0) + 1);
      const score = q.reduce((sum, t) => sum + (tf.has(t) ? this.idf(t) * (1 + Math.log(tf.get(t))) : 0), 0) / Math.sqrt(1 + c.terms.length / 60);
      return { c, score };
    }).filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
    const out = [];
    let used = 0;
    for (const { c } of scored) {
      const room = maxChars - used - (out.length ? 2 : 0);
      const block = `[${c.artifact.id} § ${c.heading}]\n${c.text}`.slice(0, Math.max(0, room));
      if (block.length < 80) break;
      out.push({ id: c.artifact.id, heading: c.heading, text: block });
      used += block.length + (out.length > 1 ? 2 : 0);
    }
    return out;
  }

  context(query, options) {
    return this.search(query, options).map((r) => r.text).join('\n\n');
  }

  summary() {
    return this.artifacts.map(({ id, title, owner, version, status, updated, summary, file, answers }) => ({ id, title, owner, version, status, updated, summary, file, answers: answers.length }));
  }

  /** Read-only artifact browser page served at /company. */
  renderPage({ questionnaires = new Map(), personas = [] } = {}) {
    const md = new Marked({ gfm: true, renderer: { html: ({ text }) => escapeHtml(text) } });
    const bankOf = new Map(personas.map((p) => [p.bank.replace(/\.md$/i, '').toLowerCase(), p]));
    const questionText = (bank, id) => {
      const persona = bankOf.get(bank);
      const item = persona && questionnaires.get(persona.id)?.get(id);
      return item ? `${persona.name} · ${item.area}` : `${bank} #${id}`;
    };
    const nav = this.artifacts.map((a) => `<a href="#${escapeHtml(a.id)}"><b>${escapeHtml(a.id)}</b> ${escapeHtml(a.title)}</a>`).join('');
    const docs = this.artifacts.map((a) => `
      <article id="${escapeHtml(a.id)}">
        <div class="meta"><span class="badge">${escapeHtml(a.status)}</span> ${escapeHtml(a.id)} · v${escapeHtml(a.version)} · ${escapeHtml(a.owner)} · updated ${escapeHtml(a.updated)} · <code>company/${escapeHtml(a.file)}</code></div>
        ${md.parse(a.content)}
        ${a.answers.length ? `<details open><summary>Answers ${a.answers.length} questionnaire question(s) — the agents will not ask these</summary><table><thead><tr><th>Question</th><th>Coverage</th><th>Standard answer</th></tr></thead><tbody>
          ${a.answers.map((x) => `<tr><td>${escapeHtml(questionText(x.bank, x.id))}<div class="meta">${escapeHtml(x.bank)} #${x.id}</div></td><td>${x.partial ? 'Partial — project detail still asked' : 'Full'}</td><td>${escapeHtml(x.text)}</td></tr>`).join('')}
        </tbody></table></details>` : ''}
      </article>`).join('');
    const total = this.artifacts.reduce((n, a) => n + a.answers.length, 0);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(this.name || 'Company')} · AI standards</title>
<style>
  body { margin: 0; font: 14px/1.55 "Segoe UI", system-ui, sans-serif; color: #1f2430; background: #f4f6fa; }
  header { background: #0b2545; color: #fff; padding: 14px 24px; } header h1 { margin: 0; font-size: 18px; } header small { opacity: .8; }
  .wrap { display: grid; grid-template-columns: 300px 1fr; gap: 16px; padding: 16px 24px; }
  nav { position: sticky; top: 16px; align-self: start; background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px; max-height: calc(100vh - 110px); overflow: auto; }
  nav a { display: block; padding: 6px 8px; border-radius: 6px; color: #1f2430; text-decoration: none; font-size: 13px; } nav a:hover { background: #eef4fb; }
  article { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 8px 24px 20px; margin-bottom: 16px; }
  article h1 { font-size: 20px; color: #0f3d6e; } article h2 { font-size: 16px; color: #0f6cbd; margin-top: 22px; }
  .meta { color: #6b7280; font-size: 12px; margin-top: 12px; } .badge { background: #dcfce7; color: #166534; border-radius: 999px; padding: 1px 8px; font-size: 11px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; margin: 10px 0; } th, td { border: 1px solid #d9dee7; padding: 6px 8px; text-align: left; vertical-align: top; } th { background: #eef4fb; }
  blockquote { margin: 10px 0; padding: 6px 12px; background: #fff8e6; border-left: 4px solid #f0a30a; }
  details summary { cursor: pointer; color: #5b21b6; font-weight: 600; margin-top: 14px; }
  code { background: #f3f4f6; padding: 1px 4px; border-radius: 3px; }
</style></head><body>
<header><h1>${escapeHtml(this.name || 'Company')} · AI standards known to the agents</h1><small>${this.artifacts.length} artifacts · ${total} questionnaire answers pre-filled · read-only view of the <code>company/</code> folder</small></header>
<div class="wrap"><nav>${nav}</nav><main>${docs || '<article><p>No company artifacts loaded.</p></article>'}</main></div>
</body></html>`;
  }
}
