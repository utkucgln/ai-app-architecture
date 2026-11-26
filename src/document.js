import { Marked } from 'marked';
import { CLOSED, STATUS } from './questionnaire.js';

const cell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\s*\r?\n\s*/g, ' ').trim();
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const MERMAID = /```mermaid\s*\n([\s\S]*?)```/g;

/** Mermaid sources in a Markdown text, in order. */
export function mermaidBlocks(markdown) {
  return [...String(markdown).matchAll(MERMAID)].map((m) => m[1].trim());
}

/** Shifts headings so a drafted section nests under the document's "##" chapter. */
export function nestHeadings(markdown, minLevel = 3) {
  const lines = String(markdown || '').trim().split('\n');
  let inFence = false;
  const levels = lines.filter((l) => {
    if (/^```/.test(l)) inFence = !inFence;
    return !inFence && /^#{1,6}\s/.test(l);
  }).map((l) => l.match(/^#+/)[0].length);
  const shift = levels.length ? Math.max(0, minLevel - Math.min(...levels)) : 0;
  inFence = false;
  return lines.map((l) => {
    if (/^```/.test(l)) inFence = !inFence;
    if (inFence || !shift || !/^#{1,6}\s/.test(l)) return l;
    return `${'#'.repeat(Math.min(6, l.match(/^#+/)[0].length + shift))}${l.replace(/^#+/, '')}`;
  }).join('\n');
}

/**
 * Builds the architecture document from the three drafted sections and the live questionnaires.
 * Facts that only exist as proposals are listed under "Open points and assumptions".
 */
export function assembleDocument({ title, date = new Date(), version = 1, personas, questionnaires, sections, openPoints = [], assumptions = [], reviewLog = [], requestedBy = '', company = null }) {
  const lead = personas.find((p) => p.lead) || personas[0];
  const bySection = (key) => personas.find((p) => p.sections === key);
  const coverageRows = personas.map((p) => {
    const c = questionnaires.get(p.id).coverage();
    return `| ${p.name} (AI ${p.role}) | ${c.total} | ${c.answered} | ${c.standard ?? 0} | ${c.partial} | ${c.proposed} | ${c.asked + c.notDiscussed} |`;
  });
  const usedBy = new Map();
  for (const p of personas) {
    for (const q of questionnaires.get(p.id).list()) {
      if (q.standard) usedBy.set(q.standard.docId, [...(usedBy.get(q.standard.docId) || []), `${p.name}: ${q.area}`]);
    }
  }
  const allText = Object.values(sections).join('\n');
  const applied = (company?.artifacts || []).filter((a) => usedBy.has(a.id) || allText.includes(a.id));
  const standards = applied.length
    ? [`This design follows these ${company.name} artifacts. Questions they answer were not asked in the meeting.`, '',
      '| Artifact | Title | Version | Owner | Questions it answered |', '|---|---|---|---|---|',
      ...applied.map((a) => `| ${a.id} | ${cell(a.title)} | ${cell(a.version)} | ${cell(a.owner)} | ${cell((usedBy.get(a.id) || ['Cited in the chapters']).join('; '))} |`)].join('\n')
    : 'No company artifacts were loaded for this meeting.';
  const chapter = (n, heading, key) => {
    const owner = bySection(key);
    const body = sections[key] ? nestHeadings(sections[key]) : '_This section was not drafted._';
    return `## ${n}. ${heading}\n\n_Drafted by ${owner ? `${owner.name} (AI ${owner.role})` : 'the agent team'}; reviewed by the other agents._\n\n${body}\n`;
  };
  const open = openPoints.length
    ? ['| # | Raised by | Design area | Point | Status | Current note |', '|---|---|---|---|---|---|',
      ...openPoints.map((o, i) => `| OP-${String(i + 1).padStart(2, '0')} | ${cell(o.owner)} | ${cell(o.area)} | ${cell(o.question)} | ${cell(o.status)} | ${cell(o.note)} |`)].join('\n')
    : 'No open points: every question was answered in the meeting or closed by the agents (as an answer or an agreed recommended default), and the agents agreed the document.';
  const assumed = assumptions.length
    ? ['The agents could not get these from the meeting and agreed a recommended default based on the reference standard. They are used in the design above; confirm or correct them.', '',
      '| # | Raised by | Design area | Question | Recommended default |', '|---|---|---|---|---|',
      ...assumptions.map((a, i) => `| AS-${String(i + 1).padStart(2, '0')} | ${cell(a.owner)} | ${cell(a.area)} | ${cell(a.question)} | ${cell(a.note)} |`)].join('\n')
    : 'None: every design decision comes from the meeting.';
  const reviews = reviewLog.length ? reviewLog.map((r) => `- ${r}`).join('\n') : '- No review comments were recorded.';
  const appendix = personas.map((p, i) => {
    const q = questionnaires.get(p.id);
    const rows = q.list().map((item) => `| ${item.id} | ${cell(item.area)} | ${cell(item.question)} | ${cell(item.priority)} | ${cell(item.answer) || '—'} | ${cell(item.status)} | ${cell(item.source || '')} |`);
    return `### Appendix ${String.fromCharCode(65 + i)}. ${p.name} (AI ${p.role}) questionnaire\n\n*${cell(q.bank.title)}*\n\n` +
      `| # | Design area | Question | Priority | Answer / notes | Status | Source |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}\n`;
  }).join('\n');

  return `# ${title} — AI application architecture

_Version ${version} · ${date.toLocaleString()} · drafted by ${personas.map((p) => `${p.name} (AI ${p.role})`).join(', ')}${requestedBy ? ` · requested by ${requestedBy}` : ''}_

> **Status: draft for human review.** Content is based on what was said and written in the meeting.
> Items marked *proposed* are recommended defaults that the meeting has not confirmed. AI agents do not approve architecture, security or compliance; the corporate review gates still apply.

## 1. Questionnaire coverage

| Persona | Questions | Answered in meeting | Company standard | Partially answered | Proposed (to confirm) | Not answered |
|---|---|---|---|---|---|---|
${coverageRows.join('\n')}

Open points: **${openPoints.length}** · assumptions to confirm: **${assumptions.length}** (see section 5). Lead author: ${lead.name}.

### Company standards applied

${standards}

${chapter(2, 'Architecture', 'architecture')}
${chapter(3, 'Development approach and tasks', 'development')}
${chapter(4, 'Security architecture', 'security')}
## 5. Open points and assumptions to confirm

### 5.1 Open points

${open}

### 5.2 Assumptions to confirm (recommended defaults)

${assumed}

## 6. Agent review log

${reviews}

## Appendices — questionnaires with captured answers

${appendix}`;
}

/**
 * Splits what is not yet confirmed into open points (gaps only the organisation can close, or
 * nothing known at all) and assumptions (recommended defaults the agents agreed, to be confirmed).
 */
export function collectOpenPoints(personas, questionnaires, unresolved = []) {
  const points = [];
  const assumptions = [];
  for (const p of personas) {
    for (const q of questionnaires.get(p.id).list()) {
      if (CLOSED.has(q.status)) continue;
      if (q.status === STATUS.PROPOSED && !q.needsHuman) {
        assumptions.push({ owner: p.name, area: q.area, question: q.question, note: q.answer });
        continue;
      }
      points.push({ owner: p.name, area: q.area, question: q.question, status: q.status, note: q.answer || (q.needsHuman ? 'Needs a decision from the organisation.' : '') });
    }
  }
  for (const r of unresolved) points.push({ owner: r.from, area: 'Agent review', question: r.issue, status: 'Unresolved review comment', note: r.fix || '' });
  return { points, assumptions };
}

/** HTML version with each Mermaid block replaced by its rendered SVG (or the source if rendering failed). */
export function renderHtml(markdown, { title = 'Architecture', diagrams = [] } = {}) {
  let index = 0;
  const withPlaceholders = String(markdown).replace(MERMAID, () => `\n\nDIAGRAMPLACEHOLDER${index++}\n\n`);
  // Drafts derive from meeting speech, which is untrusted: raw HTML is shown as text, never executed.
  const md = new Marked({
    gfm: true,
    renderer: {
      html: ({ text }) => escapeHtml(text),
      link({ href, tokens }) {
        const text = this.parser.parseInline(tokens);
        return /^(https?:|mailto:|#)/i.test(href || '') ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${text}</a>` : text;
      },
    },
  });
  let html = md.parse(withPlaceholders);
  html = html.replace(/<p>DIAGRAMPLACEHOLDER(\d+)<\/p>/g, (_m, i) => {
    const d = diagrams[Number(i)];
    if (d?.svg) return `<figure class="diagram">${d.svg}</figure>`;
    return `<figure class="diagram"><pre><code>${escapeHtml(d?.source || '')}</code></pre><figcaption>Diagram source (could not be rendered${d?.error ? `: ${escapeHtml(d.error)}` : ''}).</figcaption></figure>`;
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font: 15px/1.55 "Segoe UI", system-ui, sans-serif; color: #1f2430; max-width: 1180px; margin: 0 auto; padding: 32px 40px 80px; }
  h1 { font-size: 28px; border-bottom: 3px solid #0f6cbd; padding-bottom: 8px; }
  h2 { font-size: 21px; margin-top: 40px; color: #0f3d6e; border-bottom: 1px solid #e5e7eb; padding-bottom: 4px; }
  h3 { font-size: 17px; margin-top: 26px; color: #0f6cbd; }
  h4 { font-size: 15px; margin-top: 18px; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0 20px; font-size: 13px; }
  th, td { border: 1px solid #d9dee7; padding: 6px 8px; vertical-align: top; text-align: left; }
  th { background: #eef4fb; }
  tr:nth-child(even) td { background: #fafbfd; }
  blockquote { margin: 16px 0; padding: 10px 16px; background: #fff8e6; border-left: 4px solid #f0a30a; }
  code { background: #f3f4f6; padding: 1px 4px; border-radius: 3px; }
  pre code { display: block; padding: 12px; overflow: auto; }
  figure.diagram { margin: 18px 0; padding: 12px; border: 1px solid #e5e7eb; border-radius: 8px; overflow: auto; text-align: center; }
  figure.diagram svg { max-width: 100%; height: auto; }
  @media print { body { padding: 0; } h2 { break-before: page; } }
</style></head><body>
${html}
</body></html>`;
}
