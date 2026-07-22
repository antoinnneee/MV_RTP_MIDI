'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AppleMidiSession } = require('../src/session');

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
