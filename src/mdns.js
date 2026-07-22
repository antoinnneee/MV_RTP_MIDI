'use strict';

const dgram = require('node:dgram');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const MDNS_ADDRESS = '224.0.0.251';
const MDNS_PORT = 5353;
const SERVICE_TYPE = '_apple-midi._udp.local';
const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_AAAA = 28;
const TYPE_SRV = 33;
const TYPE_ANY = 255;
const CLASS_IN = 1;

function encodeName(name) {
  const parts = String(name).replace(/\.$/, '').split('.');
  const chunks = [];
  for (const part of parts) {
    const encoded = Buffer.from(part, 'utf8');
    if (encoded.length > 63) throw new RangeError('Étiquette DNS trop longue.');
    chunks.push(Buffer.from([encoded.length]), encoded);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function decodeName(packet, start, depth = 0) {
  if (depth > 10) throw new Error('Boucle de compression DNS.');
  const labels = [];
  let cursor = start;
  let nextOffset = start;
  let jumped = false;
  while (cursor < packet.length) {
    const length = packet[cursor];
    if ((length & 0xc0) === 0xc0) {
      if (cursor + 1 >= packet.length) throw new Error('Pointeur DNS incomplet.');
      const pointer = ((length & 0x3f) << 8) | packet[cursor + 1];
      const nested = decodeName(packet, pointer, depth + 1);
      if (nested.name) labels.push(nested.name);
      if (!jumped) nextOffset = cursor + 2;
      jumped = true;
      break;
    }
    cursor += 1;
    if (length === 0) {
      if (!jumped) nextOffset = cursor;
      break;
    }
    if (cursor + length > packet.length) throw new Error('Nom DNS incomplet.');
    labels.push(packet.subarray(cursor, cursor + length).toString('utf8'));
    cursor += length;
    if (!jumped) nextOffset = cursor;
  }
  return { name: labels.join('.'), nextOffset };
}

function question(name, type = TYPE_PTR) {
  const encoded = encodeName(name);
  const part = Buffer.alloc(encoded.length + 4);
  encoded.copy(part, 0);
  part.writeUInt16BE(type, encoded.length);
  part.writeUInt16BE(CLASS_IN, encoded.length + 2);
  return part;
}

function record(name, type, value, ttl = 120, flush = false) {
  const encodedName = encodeName(name);
  let data;
  if (type === TYPE_PTR) data = encodeName(value);
  else if (type === TYPE_A) data = Buffer.from(String(value).split('.').map(Number));
  else if (type === TYPE_TXT) data = Buffer.from([0]);
  else if (type === TYPE_SRV) {
    const target = encodeName(value.target);
    data = Buffer.alloc(6 + target.length);
    data.writeUInt16BE(0, 0);
    data.writeUInt16BE(0, 2);
    data.writeUInt16BE(value.port, 4);
    target.copy(data, 6);
  } else {
    throw new Error(`Type DNS non pris en charge: ${type}`);
  }
  const result = Buffer.alloc(encodedName.length + 10 + data.length);
  encodedName.copy(result, 0);
  let cursor = encodedName.length;
  result.writeUInt16BE(type, cursor);
  result.writeUInt16BE(CLASS_IN | (flush ? 0x8000 : 0), cursor + 2);
  result.writeUInt32BE(ttl, cursor + 4);
  result.writeUInt16BE(data.length, cursor + 8);
  data.copy(result, cursor + 10);
  return result;
}

function buildQuery(name = SERVICE_TYPE, type = TYPE_PTR) {
  const q = question(name, type);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4);
  return Buffer.concat([header, q]);
}

function ipv4Addresses() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
    }
  }
  return [...new Set(addresses)];
}

function safeHostname() {
  const clean = os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
  return `${clean || 'rtp-midi'}.local`;
}

function buildResponse(sessionName, port, ttl = 120) {
  const instance = `${sessionName.replace(/\./g, '-')}.${SERVICE_TYPE}`;
  const hostname = safeHostname();
  const addresses = ipv4Addresses();
  const answers = [
    record(SERVICE_TYPE, TYPE_PTR, instance, ttl),
    record(instance, TYPE_SRV, { port, target: hostname }, ttl, true),
    record(instance, TYPE_TXT, '', ttl, true),
    ...addresses.map((address) => record(hostname, TYPE_A, address, ttl, true)),
  ];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(answers.length, 6);
  return Buffer.concat([header, ...answers]);
}

function parsePacket(packet) {
  if (!Buffer.isBuffer(packet) || packet.length < 12) return null;
  const result = {
    response: (packet.readUInt16BE(2) & 0x8000) !== 0,
    questions: [],
    records: [],
  };
  let cursor = 12;
  const questionCount = packet.readUInt16BE(4);
  const recordCount = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10);
  try {
    for (let index = 0; index < questionCount; index += 1) {
      const decoded = decodeName(packet, cursor);
      cursor = decoded.nextOffset;
      if (cursor + 4 > packet.length) return null;
      result.questions.push({ name: decoded.name, type: packet.readUInt16BE(cursor) });
      cursor += 4;
    }
    for (let index = 0; index < recordCount; index += 1) {
      const decoded = decodeName(packet, cursor);
      cursor = decoded.nextOffset;
      if (cursor + 10 > packet.length) return null;
      const type = packet.readUInt16BE(cursor);
      const ttl = packet.readUInt32BE(cursor + 4);
      const length = packet.readUInt16BE(cursor + 8);
      const dataOffset = cursor + 10;
      if (dataOffset + length > packet.length) return null;
      let value = null;
      if (type === TYPE_PTR) value = decodeName(packet, dataOffset).name;
      else if (type === TYPE_SRV && length >= 6) {
        value = { port: packet.readUInt16BE(dataOffset + 4), target: decodeName(packet, dataOffset + 6).name };
      } else if (type === TYPE_A && length === 4) {
        value = [...packet.subarray(dataOffset, dataOffset + 4)].join('.');
      } else if (type === TYPE_AAAA && length === 16) {
        const groups = [];
        for (let part = 0; part < 16; part += 2) groups.push(packet.readUInt16BE(dataOffset + part).toString(16));
        value = groups.join(':');
      }
      result.records.push({ name: decoded.name, type, ttl, value });
      cursor = dataOffset + length;
    }
  } catch {
    return null;
  }
  return result;
}

function recordCacheKey(item) {
  // Un paquet de navigation contient un PTR par instance, tous avec le même
  // propriétaire (_apple-midi._udp.local). La valeur fait donc partie de la
  // clé, sinon le dernier appareil reçu écrase tous les précédents.
  if (item.type === TYPE_PTR) return `${item.name}|${item.type}|${item.value}`;
  return `${item.name}|${item.type}`;
}

class MdnsAppleMidi extends EventEmitter {
  constructor({ name, port }) {
    super();
    this.name = name;
    this.port = port;
    this.socket = null;
    this.timer = null;
    this.records = new Map();
    this.services = new Map();
  }

  async start() {
    if (this.socket) return;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;
    socket.on('message', (packet) => this.onMessage(packet));
    socket.on('error', (error) => this.emit('warning', `Bonjour indisponible: ${error.message}`));
    await new Promise((resolve, reject) => {
      const onError = (error) => { socket.off('listening', onListening); reject(error); };
      const onListening = () => { socket.off('error', onError); resolve(); };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(MDNS_PORT);
    });
    try {
      socket.addMembership(MDNS_ADDRESS);
      socket.setMulticastTTL(255);
    } catch (error) {
      this.emit('warning', `Multicast indisponible: ${error.message}`);
    }
    this.announce();
    this.browse();
    this.timer = setInterval(() => {
      this.browse();
      this.expire();
    }, 5000);
    this.timer.unref?.();
  }

  send(packet) {
    if (!this.socket) return;
    this.socket.send(packet, MDNS_PORT, MDNS_ADDRESS, (error) => {
      if (error) this.emit('warning', `Erreur Bonjour: ${error.message}`);
    });
  }

  browse() {
    this.send(buildQuery());
  }

  announce(ttl = 120) {
    this.send(buildResponse(this.name, this.port, ttl));
  }

  onMessage(packet) {
    const parsed = parsePacket(packet);
    if (!parsed) return;
    if (!parsed.response) {
      if (parsed.questions.some((item) => item.name.toLowerCase() === SERVICE_TYPE && (item.type === TYPE_PTR || item.type === TYPE_ANY))) {
        this.announce();
      }
      return;
    }
    const now = Date.now();
    for (const item of parsed.records) {
      if (item.value !== null) {
        const key = recordCacheKey(item);
        if (item.ttl === 0) this.records.delete(key);
        else this.records.set(key, { ...item, seenAt: now });
      }
      if (item.type === TYPE_PTR && item.name.toLowerCase() === SERVICE_TYPE && item.value) {
        this.send(buildQuery(item.value, TYPE_ANY));
      }
    }
    this.rebuildServices();
  }

  rebuildServices() {
    const next = new Map();
    for (const entry of this.records.values()) {
      if (entry.type !== TYPE_PTR || entry.name.toLowerCase() !== SERVICE_TYPE) continue;
      const instance = entry.value;
      const srv = this.records.get(`${instance}|${TYPE_SRV}`);
      if (!srv?.value) continue;
      const a = this.records.get(`${srv.value.target}|${TYPE_A}`);
      if (!a?.value) continue;
      const name = instance.slice(0, -(SERVICE_TYPE.length + 1));
      if (name === this.name && srv.value.port === this.port && ipv4Addresses().includes(a.value)) continue;
      next.set(instance, {
        id: instance,
        name,
        host: a.value,
        port: srv.value.port,
        lastSeen: Math.max(entry.seenAt, srv.seenAt, a.seenAt),
      });
    }
    if (JSON.stringify([...next.values()]) !== JSON.stringify([...this.services.values()])) {
      this.services = next;
      this.emit('services', [...next.values()]);
    }
  }

  expire() {
    const cutoff = Date.now() - 30000;
    for (const [key, recordEntry] of this.records) {
      if (recordEntry.seenAt < cutoff || recordEntry.ttl === 0) this.records.delete(key);
    }
    this.rebuildServices();
  }

  async stop() {
    if (!this.socket) return;
    clearInterval(this.timer);
    this.announce(0);
    const socket = this.socket;
    this.socket = null;
    await new Promise((resolve) => socket.close(resolve));
  }
}

module.exports = {
  MdnsAppleMidi,
  SERVICE_TYPE,
  encodeName,
  decodeName,
  buildQuery,
  buildResponse,
  parsePacket,
  recordCacheKey,
};
