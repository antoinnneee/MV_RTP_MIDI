'use strict';

const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const {
  COMMANDS,
  randomUint32,
  readCommand,
  buildExchange,
  parseExchange,
  buildSync,
  parseSync,
  buildFeedback,
  parseFeedback,
  encodeRtpMidi,
  decodeRtpMidi,
  describeMidi,
} = require('./protocol');

function clockNow() {
  return process.hrtime.bigint() / 100000n;
}

function peerId(token) {
  return token.toString(16).padStart(8, '0');
}

function normalizeAddress(address) {
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}

class AppleMidiSession extends EventEmitter {
  constructor({ name = 'Sirènes RTP MIDI', port = 5004, autoAccept = true } = {}) {
    super();
    this.name = name;
    this.port = Number(port);
    this.autoAccept = Boolean(autoAccept);
    this.ssrc = randomUint32();
    this.sequence = randomUint32() & 0xffff;
    this.controlSocket = null;
    this.dataSocket = null;
    this.running = false;
    this.peers = new Map();
    this.syncTimer = null;
  }

  async start() {
    if (this.running) return;
    if (!Number.isInteger(this.port) || this.port < 1024 || this.port > 65534) {
      throw new RangeError('Le port de contrôle doit être compris entre 1024 et 65534.');
    }
    this.controlSocket = dgram.createSocket('udp4');
    this.dataSocket = dgram.createSocket('udp4');
    this.controlSocket.on('message', (packet, rinfo) => this.onControl(packet, rinfo));
    this.dataSocket.on('message', (packet, rinfo) => this.onData(packet, rinfo));
    this.controlSocket.on('error', (error) => this.emitLog('error', `Socket contrôle: ${error.message}`));
    this.dataSocket.on('error', (error) => this.emitLog('error', `Socket MIDI: ${error.message}`));
    try {
      await this.bindSocket(this.controlSocket, this.port);
      await this.bindSocket(this.dataSocket, this.port + 1);
    } catch (error) {
      await this.closeSockets();
      throw error;
    }
    this.running = true;
    this.syncTimer = setInterval(() => this.syncInitiators(), 10000);
    this.syncTimer.unref?.();
    this.emitLog('system', `Session « ${this.name} » en écoute sur UDP ${this.port}/${this.port + 1}`);
    this.emitState();
  }

  bindSocket(socket, port) {
    return new Promise((resolve, reject) => {
      const onError = (error) => { socket.off('listening', onListening); reject(error); };
      const onListening = () => { socket.off('error', onError); resolve(); };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(port, '0.0.0.0');
    });
  }

  publicPeer(peer) {
    return {
      id: peer.id,
      name: peer.name || peer.host,
      host: peer.host,
      controlPort: peer.controlPort,
      dataPort: peer.dataPort,
      dataReplyPort: peer.dataReplyPort ?? null,
      phase: peer.phase,
      connected: peer.phase === 'connected',
      initiator: peer.initiator,
      latencyMs: peer.latencyMs ?? null,
      clockOffsetMs: peer.clockOffsetMs ?? null,
      compatibilityMode: Boolean(peer.compatibilityMode),
      lastFeedback: peer.lastFeedback ?? null,
      sent: peer.sent || 0,
      received: peer.received || 0,
      lastSeen: peer.lastSeen || null,
    };
  }

  state() {
    return {
      running: this.running,
      name: this.name,
      port: this.port,
      dataPort: this.port + 1,
      autoAccept: this.autoAccept,
      ssrc: this.ssrc.toString(16).padStart(8, '0').toUpperCase(),
      peers: [...this.peers.values()].map((peer) => this.publicPeer(peer)),
    };
  }

  emitState() {
    this.emit('state', this.state());
  }

  emitLog(direction, message, extra = {}) {
    this.emit('log', { time: Date.now(), direction, message, ...extra });
  }

  sendSocket(socket, packet, port, host) {
    if (!socket || !port || !host) return;
    socket.send(packet, port, host, (error) => {
      if (error) this.emitLog('error', `Envoi vers ${host}:${port}: ${error.message}`);
    });
  }

  connect(host, port) {
    if (!this.running) throw new Error('La session locale doit être démarrée.');
    const normalizedHost = String(host || '').trim();
    const controlPort = Number(port);
    if (!normalizedHost) throw new Error('Adresse réseau manquante.');
    if (!Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65534) throw new Error('Port distant invalide.');
    const existing = [...this.peers.values()].find((peer) => peer.host === normalizedHost && peer.controlPort === controlPort && peer.phase !== 'closed');
    if (existing) return this.publicPeer(existing);
    const token = randomUint32();
    const peer = {
      id: peerId(token), token, host: normalizedHost, controlPort, dataPort: controlPort + 1,
      name: normalizedHost, remoteSsrc: null, initiator: true, phase: 'inviting-control',
      attempts: 0, sent: 0, received: 0, lastSeen: Date.now(), retryTimer: null,
    };
    this.peers.set(peer.id, peer);
    this.emitLog('system', `Invitation envoyée à ${normalizedHost}:${controlPort}`);
    this.sendInvitation(peer, 'control');
    this.emitState();
    return this.publicPeer(peer);
  }

  sendInvitation(peer, channel) {
    clearTimeout(peer.retryTimer);
    if (peer.attempts >= 12) {
      peer.phase = 'timeout';
      this.emitLog('error', `Aucune réponse de ${peer.host}:${peer.controlPort}`);
      this.emitState();
      return;
    }
    peer.attempts += 1;
    const socket = channel === 'control' ? this.controlSocket : this.dataSocket;
    const port = channel === 'control' ? peer.controlPort : peer.dataPort;
    this.sendSocket(socket, buildExchange(COMMANDS.INVITATION, peer.token, this.ssrc, this.name), port, peer.host);
    peer.retryTimer = setTimeout(() => this.sendInvitation(peer, channel), 1000);
    peer.retryTimer.unref?.();
  }

  findPeer(exchange, rinfo) {
    const direct = this.peers.get(peerId(exchange.token));
    if (direct) return direct;
    const address = normalizeAddress(rinfo.address);
    return [...this.peers.values()].find((peer) => peer.remoteSsrc === exchange.ssrc && normalizeAddress(peer.host) === address);
  }

  onControl(packet, rinfo) {
    const command = readCommand(packet);
    if (!command) return;
    if (command === COMMANDS.RECEIVER_FEEDBACK) {
      const feedback = parseFeedback(packet);
      const peer = feedback && [...this.peers.values()].find((item) => item.remoteSsrc === feedback.ssrc);
      if (peer) {
        peer.lastFeedback = feedback.sequence;
        peer.lastSeen = Date.now();
        this.emitState();
      }
      return;
    }
    const exchange = parseExchange(packet);
    if (!exchange) return;
    if (command === COMMANDS.INVITATION) this.acceptControlInvitation(exchange, rinfo);
    else if (command === COMMANDS.ACCEPTED) this.handleControlAccepted(exchange, rinfo);
    else if (command === COMMANDS.REJECTED) this.handleRejected(exchange);
    else if (command === COMMANDS.END_SESSION) this.handleEnd(exchange, rinfo);
  }

  acceptControlInvitation(exchange, rinfo) {
    const host = normalizeAddress(rinfo.address);
    if (!this.autoAccept) {
      this.sendSocket(this.controlSocket, buildExchange(COMMANDS.REJECTED, exchange.token, this.ssrc), rinfo.port, host);
      this.emitLog('system', `Invitation refusée: ${exchange.name || host}`);
      return;
    }
    const id = peerId(exchange.token);
    let peer = this.peers.get(id);
    if (!peer) {
      peer = {
        id, token: exchange.token, host, controlPort: rinfo.port, dataPort: null,
        name: exchange.name || host, remoteSsrc: exchange.ssrc, initiator: false,
        phase: 'awaiting-midi', sent: 0, received: 0, lastSeen: Date.now(),
      };
      this.peers.set(id, peer);
      this.emitLog('system', `Invitation acceptée: ${peer.name}`);
    }
    peer.lastSeen = Date.now();
    this.sendSocket(this.controlSocket, buildExchange(COMMANDS.ACCEPTED, exchange.token, this.ssrc, this.name), rinfo.port, host);
    this.emitState();
  }

  handleControlAccepted(exchange, rinfo) {
    const peer = this.findPeer(exchange, rinfo);
    if (!peer || !peer.initiator || peer.phase !== 'inviting-control') return;
    clearTimeout(peer.retryTimer);
    peer.host = normalizeAddress(rinfo.address);
    peer.controlPort = rinfo.port;
    peer.dataPort = rinfo.port + 1;
    peer.remoteSsrc = exchange.ssrc;
    peer.name = exchange.name || peer.name;
    peer.phase = 'inviting-midi';
    peer.attempts = 0;
    peer.lastSeen = Date.now();
    this.sendInvitation(peer, 'data');
    this.emitState();
  }

  handleRejected(exchange) {
    const peer = this.peers.get(peerId(exchange.token));
    if (!peer) return;
    clearTimeout(peer.retryTimer);
    peer.phase = 'rejected';
    this.emitLog('error', `Invitation refusée par ${peer.name}`);
    this.emitState();
  }

  onData(packet, rinfo) {
    const command = readCommand(packet);
    if (command) {
      if (command === COMMANDS.SYNC) this.handleSync(packet, rinfo);
      else {
        const exchange = parseExchange(packet);
        if (!exchange) return;
        if (command === COMMANDS.INVITATION) this.acceptDataInvitation(exchange, rinfo);
        else if (command === COMMANDS.ACCEPTED) this.handleDataAccepted(exchange, rinfo);
        else if (command === COMMANDS.REJECTED) this.handleRejected(exchange);
        else if (command === COMMANDS.END_SESSION) this.handleEnd(exchange, rinfo);
      }
      return;
    }
    const decoded = decodeRtpMidi(packet);
    if (!decoded || decoded.payloadType !== 0x61) return;
    const host = normalizeAddress(rinfo.address);
    const peer = [...this.peers.values()].find((item) => item.remoteSsrc === decoded.ssrc || (item.host === host && item.dataPort === rinfo.port));
    if (!peer || peer.phase !== 'connected') return;
    peer.lastSeen = Date.now();
    peer.received = (peer.received || 0) + decoded.messages.length;
    for (const midi of decoded.messages) {
      this.emitLog('in', describeMidi(midi.bytes), { peerId: peer.id, peerName: peer.name, bytes: midi.bytes, delta: midi.delta });
      this.emit('midi', { peer: this.publicPeer(peer), bytes: midi.bytes, delta: midi.delta, timestamp: decoded.timestamp });
    }
    this.sendSocket(this.controlSocket, buildFeedback(this.ssrc, decoded.sequence), peer.controlPort, peer.host);
    this.emitState();
  }

  acceptDataInvitation(exchange, rinfo) {
    const peer = this.peers.get(peerId(exchange.token));
    if (!peer || peer.initiator || peer.phase !== 'awaiting-midi') {
      this.sendSocket(this.dataSocket, buildExchange(COMMANDS.REJECTED, exchange.token, this.ssrc), rinfo.port, normalizeAddress(rinfo.address));
      return;
    }
    peer.host = normalizeAddress(rinfo.address);
    peer.dataPort = rinfo.port;
    peer.remoteSsrc = exchange.ssrc;
    peer.name = exchange.name || peer.name;
    peer.compatibilityMode = rinfo.port === peer.controlPort;
    peer.phase = 'connected';
    peer.lastSeen = Date.now();
    if (peer.compatibilityMode) {
      this.emitLog('warning', `${peer.name} utilise un port AppleMIDI unique : mode matériel activé.`);
    }
    this.sendSocket(this.dataSocket, buildExchange(COMMANDS.ACCEPTED, exchange.token, this.ssrc, this.name), rinfo.port, peer.host);
    this.emitLog('system', `Connecté à ${peer.name}`);
    this.emitState();
  }

  handleDataAccepted(exchange, rinfo) {
    const peer = this.findPeer(exchange, rinfo);
    if (!peer || !peer.initiator || peer.phase !== 'inviting-midi') return;
    clearTimeout(peer.retryTimer);
    const expectedDataPort = peer.dataPort || (peer.controlPort + 1);
    peer.host = normalizeAddress(rinfo.address);
    // Some hardware (including BlueBird) listens for RTP-MIDI on control + 1,
    // but sends the data-channel acceptance from its control socket. The UDP
    // source of the reply is therefore not necessarily the RTP destination.
    peer.dataReplyPort = rinfo.port;
    peer.dataPort = expectedDataPort;
    peer.remoteSsrc = exchange.ssrc;
    peer.name = exchange.name || peer.name;
    peer.compatibilityMode = false;
    peer.phase = 'connected';
    peer.lastSeen = Date.now();
    if (rinfo.port !== expectedDataPort) {
      this.emitLog('warning', `${peer.name} a répondu depuis UDP ${rinfo.port}; les données MIDI restent dirigées vers UDP ${expectedDataPort}.`);
    }
    this.emitLog('system', `Connecté à ${peer.name}`);
    this.sendClock(peer, 0, [clockNow(), 0n, 0n]);
    setTimeout(() => peer.phase === 'connected' && this.sendClock(peer, 0, [clockNow(), 0n, 0n]), 1000).unref?.();
    this.emitState();
  }

  sendClock(peer, count, timestamps) {
    this.sendSocket(this.dataSocket, buildSync(this.ssrc, count, timestamps), peer.dataPort, peer.host);
  }

  handleSync(packet, rinfo) {
    const sync = parseSync(packet);
    if (!sync) return;
    const host = normalizeAddress(rinfo.address);
    const peer = [...this.peers.values()].find((item) => item.remoteSsrc === sync.ssrc || (item.host === host && item.dataPort === rinfo.port));
    if (!peer) return;
    const now = clockNow();
    peer.lastSeen = Date.now();
    if (sync.count === 0) {
      this.sendClock(peer, 1, [sync.timestamps[0], now, 0n]);
    } else if (sync.count === 1 && peer.initiator) {
      const roundTrip = now - sync.timestamps[0];
      const offset = ((now + sync.timestamps[0]) / 2n) - sync.timestamps[1];
      peer.latencyMs = Number(roundTrip) / 20;
      peer.clockOffsetMs = Number(offset) / 10;
      this.sendClock(peer, 2, [sync.timestamps[0], sync.timestamps[1], now]);
      this.emitState();
    } else if (sync.count === 2 && !peer.initiator) {
      const roundTrip = sync.timestamps[2] - sync.timestamps[0];
      const offset = ((sync.timestamps[2] + sync.timestamps[0]) / 2n) - sync.timestamps[1];
      peer.latencyMs = Number(roundTrip) / 20;
      peer.clockOffsetMs = Number(offset) / 10;
      this.emitState();
    }
  }

  syncInitiators() {
    for (const peer of this.peers.values()) {
      if (peer.phase === 'connected' && peer.initiator) this.sendClock(peer, 0, [clockNow(), 0n, 0n]);
    }
  }

  sendMidi(bytes, targetId = 'all') {
    if (!this.running) throw new Error('La session locale est arrêtée.');
    const midi = [...bytes].map(Number);
    if (!midi.length || midi.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
      throw new Error('Les données MIDI doivent être des octets entre 0 et 255.');
    }
    const targets = [...this.peers.values()].filter((peer) => peer.phase === 'connected' && (targetId === 'all' || peer.id === targetId));
    if (!targets.length) throw new Error('Aucun périphérique connecté ne correspond à la cible.');
    const sequence = this.sequence++ & 0xffff;
    const timestamp = Number(clockNow() & 0xffffffffn);
    for (const peer of targets) {
      const packet = encodeRtpMidi({
        sequence,
        timestamp: peer.compatibilityMode ? 0 : timestamp,
        ssrc: this.ssrc,
        midi,
        marker: false,
      });
      this.sendSocket(this.dataSocket, packet, peer.dataPort, peer.host);
      peer.sent = (peer.sent || 0) + 1;
      peer.lastSeen = Date.now();
    }
    this.emitLog('out', describeMidi(midi), { peerId: targetId, peerName: targetId === 'all' ? 'Tous les pairs' : targets[0].name, bytes: midi });
    this.emitState();
    return targets.length;
  }

  panic(targetId = 'all') {
    let count = 0;
    for (let channel = 0; channel < 16; channel += 1) {
      count += this.sendMidi([0xb0 | channel, 123, 0], targetId);
      count += this.sendMidi([0xb0 | channel, 121, 0], targetId);
    }
    return count;
  }

  disconnect(id, notify = true) {
    const peer = this.peers.get(id);
    if (!peer) return false;
    clearTimeout(peer.retryTimer);
    if (notify && this.running) {
      const packet = buildExchange(COMMANDS.END_SESSION, peer.token, this.ssrc, this.name);
      this.sendSocket(this.controlSocket, packet, peer.controlPort, peer.host);
      if (peer.dataPort) this.sendSocket(this.dataSocket, packet, peer.dataPort, peer.host);
    }
    this.peers.delete(id);
    this.emitLog('system', `Déconnecté de ${peer.name}`);
    this.emitState();
    return true;
  }

  handleEnd(exchange, rinfo) {
    const peer = this.findPeer(exchange, rinfo);
    if (peer) this.disconnect(peer.id, false);
  }

  async closeSockets() {
    const sockets = [this.controlSocket, this.dataSocket].filter(Boolean);
    this.controlSocket = null;
    this.dataSocket = null;
    await Promise.all(sockets.map((socket) => new Promise((resolve) => {
      try { socket.close(resolve); } catch { resolve(); }
    })));
  }

  async stop() {
    if (!this.controlSocket && !this.dataSocket) return;
    clearInterval(this.syncTimer);
    for (const id of [...this.peers.keys()]) this.disconnect(id, true);
    this.running = false;
    await this.closeSockets();
    this.emitLog('system', 'Session RTP-MIDI arrêtée');
    this.emitState();
  }
}

module.exports = { AppleMidiSession, clockNow };
