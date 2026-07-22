'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { AppleMidiSession } = require('../src/session');
const {
  COMMANDS,
  readCommand,
  parseExchange,
  buildExchange,
  decodeRtpMidi,
} = require('../src/protocol');

function waitFor(predicate, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeout) {
        clearInterval(timer);
        reject(new Error('Délai de test dépassé.'));
      }
    }, 15);
  });
}

test('deux sessions établissent les deux canaux et échangent du MIDI', async (context) => {
  const first = new AppleMidiSession({ name: 'Premier', port: 46104 });
  const second = new AppleMidiSession({ name: 'Second', port: 46114 });
  context.after(async () => {
    await first.stop();
    await second.stop();
  });
  await first.start();
  await second.start();

  const received = [];
  second.on('midi', (message) => received.push(message));
  first.connect('127.0.0.1', 46114);

  await waitFor(() => first.state().peers[0]?.connected && second.state().peers[0]?.connected);
  assert.equal(first.state().peers[0].name, 'Second');
  assert.equal(second.state().peers[0].name, 'Premier');

  first.sendMidi([0x90, 64, 112]);
  await waitFor(() => received.length === 1);
  assert.deepEqual(received[0].bytes, [0x90, 64, 112]);
  assert.equal(received[0].peer.name, 'Premier');
});

test('conserve le port MIDI annoncé quand le matériel répond depuis son port de contrôle', async (context) => {
  const local = new AppleMidiSession({ name: 'Application', port: 46204 });
  const control = dgram.createSocket('udp4');
  const data = dgram.createSocket('udp4');
  const remoteSsrc = 0x42424242;
  const received = [];

  context.after(async () => {
    await local.stop();
    await Promise.all([control, data].map((socket) => new Promise((resolve) => {
      try { socket.close(resolve); } catch { resolve(); }
    })));
  });

  control.on('message', (packet, rinfo) => {
    if (readCommand(packet) !== COMMANDS.INVITATION) return;
    const exchange = parseExchange(packet);
    control.send(
      buildExchange(COMMANDS.ACCEPTED, exchange.token, remoteSsrc, 'BlueBird test'),
      rinfo.port,
      rinfo.address,
    );
  });

  data.on('message', (packet, rinfo) => {
    if (readCommand(packet) === COMMANDS.INVITATION) {
      const exchange = parseExchange(packet);
      // Reproduit le firmware BlueBird : l'acceptation du canal de données
      // part du socket de contrôle, même si le RTP est attendu sur le suivant.
      control.send(
        buildExchange(COMMANDS.ACCEPTED, exchange.token, remoteSsrc, 'BlueBird test'),
        rinfo.port,
        rinfo.address,
      );
      return;
    }
    const decoded = decodeRtpMidi(packet);
    if (decoded) received.push(decoded);
  });

  await Promise.all([
    new Promise((resolve) => control.bind(46214, '127.0.0.1', resolve)),
    new Promise((resolve) => data.bind(46215, '127.0.0.1', resolve)),
  ]);
  await local.start();
  local.connect('127.0.0.1', 46214);

  await waitFor(() => local.state().peers[0]?.connected);
  const peer = local.state().peers[0];
  assert.equal(peer.controlPort, 46214);
  assert.equal(peer.dataReplyPort, 46214);
  assert.equal(peer.dataPort, 46215);

  local.sendMidi([0x90, 60, 100]);
  await waitFor(() => received.length === 1);
  assert.deepEqual(received[0].messages[0].bytes, [0x90, 60, 100]);
});
