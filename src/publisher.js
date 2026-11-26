import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ClientSecretCredential } from '@azure/identity';

const GRAPH = 'https://graph.microsoft.com/v1.0';

export const stamp = (date) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}${pad(date.getMinutes())}`;
};
export const safeName = (s) => String(s).replace(/["*:<>?/\\|#%]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);

/** Minimal Microsoft Graph client (client credentials), from ea-demo/src/sharepoint.js. */
export class GraphClient {
  constructor({ tenantId, clientId, clientSecret }) {
    this.credential = new ClientSecretCredential(tenantId, clientId, clientSecret);
  }

  async call(method, url, { body, headers = {}, raw = false, signal } = {}) {
    const { token } = await this.credential.getToken('https://graph.microsoft.com/.default');
    const response = await fetch(url.startsWith('http') ? url : `${GRAPH}${url}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Graph ${method} ${url} -> ${response.status}: ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : null;
  }

  upload(driveId, filePath, content, contentType) {
    const encoded = filePath.split('/').map(encodeURIComponent).join('/');
    return this.call('PUT', `/drives/${driveId}/root:/${encoded}:/content`, { body: content, raw: true, headers: { 'Content-Type': contentType } });
  }
}

/**
 * Saves the architecture package (document, questionnaires, transcript) to ./output and, when
 * SharePoint is configured, uploads the same files to <SP_ROOT_FOLDER>/<folder>/.
 */
export class Publisher {
  constructor(config, { outputDir, log = console, graph = null } = {}) {
    this.config = config;
    this.outputDir = outputDir;
    this.log = log;
    this.enabled = Boolean(config.clientId && config.clientSecret && config.driveId);
    this.graph = graph || (this.enabled ? new GraphClient(config) : null);
  }

  /** @param {{folder: string, files: {name: string, content: string|Buffer, type: string}[]}} pkg */
  async publish({ folder, files }) {
    const localDir = path.join(this.outputDir, safeName(folder));
    for (const file of files) {
      const target = path.join(localDir, ...file.name.split('/'));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, file.content);
    }
    const result = { localDir, location: `local folder ${localDir}`, url: null, fileUrls: {}, files: files.map((f) => f.name) };
    if (!this.enabled) return result;
    try {
      const base = `${this.config.rootFolder}/${safeName(folder)}`;
      for (const file of files) {
        const item = await this.graph.upload(this.config.driveId, `${base}/${file.name}`, Buffer.from(file.content), file.type);
        if (item?.webUrl) result.fileUrls[file.name] = item.webUrl;
      }
      const first = Object.values(result.fileUrls)[0];
      result.url = first ? first.slice(0, first.lastIndexOf('/')) : null;
      result.location = `SharePoint › ${base}`;
    } catch (error) {
      this.log.warn?.(`[publish] SharePoint upload failed, kept the local copy: ${error.message}`);
    }
    return result;
  }
}
