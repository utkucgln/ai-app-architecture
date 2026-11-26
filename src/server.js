import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer } from 'ws';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json; charset=utf-8' };
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLocalRequest(req) {
  const host = req.headers.host || '';
  if (!LOCAL_HOSTS.has(host.replace(/:\d+$/, ''))) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Serves the dashboard + agent page (and optional read-only folders) and routes WebSockets. */
export function createBridgeServer({ publicDir, staticDirs = {}, routes = {}, onAgent, onDashboard }) {
  const server = http.createServer(async (req, res) => {
    if (!isLocalRequest(req)) {
      res.writeHead(403).end();
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    if (routes[url.pathname]) {
      try {
        const { type = 'text/html; charset=utf-8', body } = await routes[url.pathname](req);
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body);
      } catch (error) {
        res.writeHead(500).end(String(error.message));
      }
      return;
    }
    const mount = Object.keys(staticDirs).find((prefix) => url.pathname.startsWith(prefix));
    const baseDir = mount ? staticDirs[mount] : publicDir;
    let file;
    try {
      file = mount ? decodeURIComponent(url.pathname.slice(mount.length)) : url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const resolved = path.resolve(baseDir, file);
    if (!resolved.startsWith(path.resolve(baseDir) + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(resolved);
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(resolved)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });

  const agents = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const dashboards = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    // Sockets carry ACS tokens and meeting control: only this local app (or local Node scripts, which send no Origin).
    if (!isLocalRequest(req)) {
      socket.destroy();
      return;
    }
    if (url.pathname === '/ws/agent') {
      agents.handleUpgrade(req, socket, head, (ws) => onAgent(ws, url.searchParams.get('persona')));
    } else if (url.pathname === '/ws/dashboard') {
      dashboards.handleUpgrade(req, socket, head, (ws) => onDashboard(ws));
    } else {
      socket.destroy();
    }
  });

  const broadcast = (msg) => {
    const data = JSON.stringify(msg);
    for (const client of dashboards.clients) if (client.readyState === 1) client.send(data);
  };

  return { server, broadcast };
}
