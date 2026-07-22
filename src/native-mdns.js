'use strict';

const dns = require('node:dns').promises;
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const SERVICE_NAME = '_apple-midi._udp';

function decodeDnsSdEscapes(value) {
  return String(value || '').replace(/\\(\d{3})/g, (_, digits) => String.fromCharCode(Number(digits)));
}

function parseBrowseLine(line) {
  const match = String(line).match(/^\S+\s+(Add|Rmv)\s+\S+\s+\S+\s+\S+\s+_apple-midi\._udp\.\s+(.+?)\s*$/);
  if (!match) return null;
  return { action: match[1], name: decodeDnsSdEscapes(match[2]) };
}

function parseResolveLine(line) {
  const match = String(line).match(/can be reached at\s+(.+):(\d+)\s+\(interface\s+\d+\)/);
  if (!match) return null;
  return {
    hostname: decodeDnsSdEscapes(match[1]).replace(/\.$/, ''),
    port: Number(match[2]),
  };
}

class NativeAppleMidiBrowser extends EventEmitter {
  constructor() {
    super();
    this.browser = null;
    this.resolvers = new Map();
    this.services = new Map();
    this.stopping = false;
    this.buffer = '';
  }

  command() {
    if (process.platform === 'win32') return 'dns-sd.exe';
    if (process.platform === 'darwin') return 'dns-sd';
    return null;
  }

  start() {
    const command = this.command();
    if (!command || this.browser) return false;
    this.stopping = false;
    const child = spawn(command, ['-B', SERVICE_NAME, 'local.'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.browser = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onBrowseData(chunk));
    child.on('error', (error) => {
      if (!this.stopping) this.emit('warning', `Navigateur Bonjour natif indisponible: ${error.message}`);
    });
    child.on('close', () => {
      if (this.browser === child) this.browser = null;
    });
    return true;
  }

  onBrowseData(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() || '';
    for (const line of lines) {
      const event = parseBrowseLine(line);
      if (!event) continue;
      if (event.action === 'Add') this.resolve(event.name);
      else this.remove(event.name);
    }
  }

  resolve(name) {
    if (this.resolvers.has(name)) return;
    const command = this.command();
    if (!command) return;
    const child = spawn(command, ['-L', name, SERVICE_NAME, 'local.'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.resolvers.set(name, child);
    let buffer = '';
    const finish = () => {
      clearTimeout(timeout);
      if (this.resolvers.get(name) === child) this.resolvers.delete(name);
      try { child.kill(); } catch { /* already stopped */ }
    };
    const timeout = setTimeout(finish, 5000);
    timeout.unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        const endpoint = parseResolveLine(line);
        if (!endpoint) continue;
        dns.lookup(endpoint.hostname, { family: 4 }).then(({ address }) => {
          this.services.set(name, {
            id: `${name}.${SERVICE_NAME}.local`,
            name,
            host: address,
            port: endpoint.port,
            lastSeen: Date.now(),
          });
          this.emit('services', [...this.services.values()]);
        }).catch((error) => {
          this.emit('warning', `Adresse Bonjour introuvable pour ${name}: ${error.message}`);
        });
        finish();
        break;
      }
    });
    child.on('error', (error) => {
      finish();
      if (!this.stopping) this.emit('warning', `Résolution Bonjour impossible pour ${name}: ${error.message}`);
    });
    child.on('close', () => finish());
  }

  remove(name) {
    const resolver = this.resolvers.get(name);
    if (resolver) {
      try { resolver.kill(); } catch { /* already stopped */ }
      this.resolvers.delete(name);
    }
    if (this.services.delete(name)) this.emit('services', [...this.services.values()]);
  }

  stop() {
    this.stopping = true;
    for (const resolver of this.resolvers.values()) {
      try { resolver.kill(); } catch { /* already stopped */ }
    }
    this.resolvers.clear();
    if (this.browser) {
      try { this.browser.kill(); } catch { /* already stopped */ }
      this.browser = null;
    }
    this.services.clear();
  }
}

module.exports = {
  NativeAppleMidiBrowser,
  decodeDnsSdEscapes,
  parseBrowseLine,
  parseResolveLine,
};
