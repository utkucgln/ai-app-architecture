import path from 'node:path';
import { ROOT } from './config.js';

const MERMAID_JS = path.join(ROOT, 'node_modules', 'mermaid', 'dist', 'mermaid.min.js');

/** Renders Mermaid source to SVG in a local headless browser (no external service). From ea-demo. */
export async function renderMermaid(browser, source) {
  const context = await browser.newContext({ javaScriptEnabled: true });
  try {
    const page = await context.newPage();
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.addScriptTag({ path: MERMAID_JS });
    return await page.evaluate(async (code) => {
      window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default', htmlLabels: false, flowchart: { htmlLabels: false } });
      const { svg } = await window.mermaid.render('architecture', code);
      return svg;
    }, source);
  } finally {
    await context.close().catch(() => {});
  }
}
