'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { AppleMidiSession } = require('./session');
const { MdnsAppleMidi } = require('./mdns');
const { NativeAppleMidiBrowser } = require('./native-mdns');

const APP_ROOT = path.resolve(__dirname, '..');
const PUBLIC_ROOT = path.join(APP_ROOT, 'public');
const SETTINGS_FILENAME = path.basename(process.env.RTP_MIDI_SETTINGS_FILE || 'settings.json');
const SETTINGS_PATH = path.join(APP_ROOT, SETTINGS_FILENAME);
const HTTP_PORT = Number(process.env.RTP_MIDI_HTTP_PORT || 4780);

const DEFAULT_SETTINGS = {
  name: process.env.RTP_MIDI_SESSION_NAME || 'Sirènes · RTP MIDI',
  port: Number(process.env.RTP_MIDI_PORT || 5004),
  autoAccept: true,
  autoStart: true,
};

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function localAddresses() {
  const result = [];
  for (const [adapter, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) result.push({ adapter, address: entry.address });
    }
  }
  return result;
}

class Runtime {
  constructor() {
    this.settings = loadSettings();
    this.session = null;
    this.mdns = null;
    this.nativeMdns = null;
    this.discoverySources = { internal: [], native: [] };
    this.discovered = [];
    this.logs = [];
    this.clients = new Set();
    this.lastError = null;
  }

  addLog(entry) {
    this.logs.push(entry);
    if (this.logs.length > 250) this.logs.splice(0, this.logs.length - 250);
    this.broadcast('log', entry);
  }

  state() {
    return {
      session: this.session ? this.session.state() : {
        running: false,
        name: this.settings.name,
        port: this.settings.port,
        dataPort: this.settings.port + 1,
        autoAccept: this.settings.autoAccept,
        ssrc: '—',
        peers: [],
      },
      discovered: this.discovered,
      addresses: localAddresses(),
      logs: this.logs.slice(-100),
      lastError: this.lastError,
    };
  }

  broadcast(event, payload) {
    const message = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const response of this.clients) response.write(message);
  }

  broadcastState() {
    this.broadcast('state', this.state());
  }

  updateDiscovery(source, services) {
    this.discoverySources[source] = services;
    const localIps = new Set(localAddresses().map((item) => item.address));
    const merged = new Map();
    for (const service of [...this.discoverySources.internal, ...this.discoverySources.native]) {
      if (service.name === this.settings.name && service.port === this.settings.port && localIps.has(service.host)) continue;
      merged.set(`${service.host}:${service.port}`, service);
    }
    this.discovered = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
    this.broadcastState();
  }

  async startSession(nextSettings = {}) {
    const port = Number(nextSettings.port ?? this.settings.port);
    const name = String(nextSettings.name ?? this.settings.name).trim().slice(0, 80);
    const autoAccept = nextSettings.autoAccept === undefined ? this.settings.autoAccept : Boolean(nextSettings.autoAccept);
    if (!name) throw new Error('Le nom de session ne peut pas être vide.');
    if (!Number.isInteger(port) || port < 1024 || port > 65534) throw new Error('Le port doit être compris entre 1024 et 65534.');
    await this.stopSession();
    this.settings = { ...this.settings, name, port, autoAccept, autoStart: true };
    fs.writeFileSync(SETTINGS_PATH, `${JSON.stringify(this.settings, null, 2)}\n`);
    const session = new AppleMidiSession({ name, port, autoAccept });
    this.session = session;
    session.on('log', (entry) => this.addLog(entry));
    session.on('state', () => this.broadcastState());
    session.on('midi', (message) => this.broadcast('midi', message));
    try {
      await session.start();
      this.lastError = null;
    } catch (error) {
      this.lastError = error.message;
      this.addLog({ time: Date.now(), direction: 'error', message: `Démarrage impossible: ${error.message}` });
      this.session = null;
      this.broadcastState();
      throw error;
    }
    const mdns = new MdnsAppleMidi({ name, port });
    this.mdns = mdns;
    mdns.on('services', (services) => {
      this.updateDiscovery('internal', services);
    });
    mdns.on('warning', (message) => this.addLog({ time: Date.now(), direction: 'warning', message }));
    try {
      await mdns.start();
    } catch (error) {
      this.addLog({ time: Date.now(), direction: 'warning', message: `Découverte Bonjour indisponible: ${error.message}. La connexion manuelle reste active.` });
      this.mdns = null;
    }
    const nativeMdns = new NativeAppleMidiBrowser();
    this.nativeMdns = nativeMdns;
    nativeMdns.on('services', (services) => this.updateDiscovery('native', services));
    nativeMdns.on('warning', (message) => this.addLog({ time: Date.now(), direction: 'warning', message }));
    nativeMdns.start();
    this.broadcastState();
  }

  async stopSession() {
    if (this.nativeMdns) {
      this.nativeMdns.stop();
      this.nativeMdns = null;
    }
    if (this.mdns) {
      const mdns = this.mdns;
      this.mdns = null;
      try { await mdns.stop(); } catch { /* socket already closed */ }
    }
    if (this.session) {
      const session = this.session;
      this.session = null;
      await session.stop();
    }
    this.discovered = [];
    this.discoverySources = { internal: [], native: [] };
    this.broadcastState();
  }

  async shutdown() {
    await this.stopSession();
    for (const client of this.clients) client.end();
  }
}

function json(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('Requête trop volumineuse.'));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('Corps JSON invalide.')); }
    });
    request.on('error', reject);
  });
}

function serveStatic(requestPath, response) {
  const relative = requestPath === '/' ? 'index.html' : decodeURIComponent(requestPath).replace(/^\/+/, '');
  const filename = path.resolve(PUBLIC_ROOT, relative);
  if (!filename.startsWith(`${PUBLIC_ROOT}${path.sep}`) && filename !== path.join(PUBLIC_ROOT, 'index.html')) {
    response.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(filename, (error, content) => {
    if (error) {
      response.writeHead(error.code === 'ENOENT' ? 404 : 500).end('Not found');
      return;
    }
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
    response.writeHead(200, { 'Content-Type': types[path.extname(filename)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    response.end(content);
  });
}

function createServer(runtime) {
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/api/state') return json(response, 200, runtime.state());
    if (request.method === 'GET' && url.pathname === '/api/events') {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      response.write(`event: state\ndata: ${JSON.stringify(runtime.state())}\n\n`);
      runtime.clients.add(response);
      request.on('close', () => runtime.clients.delete(response));
      return;
    }
    if (request.method === 'POST' && url.pathname.startsWith('/api/')) {
      try {
        const body = await readJson(request);
        if (url.pathname === '/api/session/start') {
          await runtime.startSession(body);
          return json(response, 200, runtime.state());
        }
        if (url.pathname === '/api/session/stop') {
          runtime.settings.autoStart = false;
          fs.writeFileSync(SETTINGS_PATH, `${JSON.stringify(runtime.settings, null, 2)}\n`);
          await runtime.stopSession();
          return json(response, 200, runtime.state());
        }
        if (!runtime.session?.running) throw new Error('Démarrez d’abord la session locale.');
        if (url.pathname === '/api/connect') return json(response, 200, runtime.session.connect(body.host, body.port));
        if (url.pathname === '/api/disconnect') return json(response, 200, { disconnected: runtime.session.disconnect(String(body.id)) });
        if (url.pathname === '/api/send') return json(response, 200, { recipients: runtime.session.sendMidi(body.bytes, body.target || 'all') });
        if (url.pathname === '/api/panic') return json(response, 200, { messages: runtime.session.panic(body.target || 'all') });
        return json(response, 404, { error: 'Route API inconnue.' });
      } catch (error) {
        runtime.addLog({ time: Date.now(), direction: 'error', message: error.message });
        return json(response, 400, { error: error.message });
      }
    }
    if (request.method === 'GET' || request.method === 'HEAD') return serveStatic(url.pathname, response);
    response.writeHead(405).end('Method Not Allowed');
  });
}

function openInterface(url) {
  if (process.env.RTP_MIDI_NO_OPEN === '1') return;
  let command;
  let args;
  if (process.platform === 'win32') {
    command = 'cmd.exe';
    args = ['/d', '/s', '/c', 'start', '""', url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // L'URL reste affichée dans le terminal si aucun navigateur n'est disponible.
  }
}

async function main() {
  const runtime = new Runtime();
  const server = createServer(runtime);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(HTTP_PORT, '127.0.0.1', resolve);
  });
  console.log(`\n  SIRÈNES · RTP MIDI`);
  console.log(`  Interface : http://127.0.0.1:${HTTP_PORT}`);
  console.log(`  Arrêt      : Ctrl+C\n`);
  if (runtime.settings.autoStart) {
    const requestedPort = Number(runtime.settings.port);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidatePort = requestedPort + attempt * 2;
      try {
        await runtime.startSession({ ...runtime.settings, port: candidatePort });
        if (attempt > 0) {
          runtime.addLog({
            time: Date.now(),
            direction: 'warning',
            message: `UDP ${requestedPort}/${requestedPort + 1} occupés : paire ${candidatePort}/${candidatePort + 1} sélectionnée automatiquement.`,
          });
        }
        break;
      } catch (error) {
        if (!String(error.message).includes('EADDRINUSE') || attempt === 9) break;
      }
    }
  }
  setTimeout(() => openInterface(`http://127.0.0.1:${HTTP_PORT}`), 250).unref?.();
  const shutdown = async () => {
    await runtime.shutdown();
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { Runtime, createServer, localAddresses, openInterface };
