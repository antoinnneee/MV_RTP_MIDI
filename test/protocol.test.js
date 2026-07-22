'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  COMMANDS,
  buildExchange,
  parseExchange,
  buildSync,
  parseSync,
  buildFeedback,
  parseFeedback,
  encodeRtpMidi,
  decodeRtpMidi,
} = require('../src/protocol');
const { MdnsAppleMidi, buildQuery, buildResponse, parsePacket, SERVICE_TYPE } = require('../src/mdns');
const { decodeDnsSdEscapes, parseBrowseLine, parseResolveLine } = require('../src/native-mdns');

test('encode et décode une invitation AppleMIDI', () => {
  const packet = buildExchange(COMMANDS.INVITATION, 0x12345678, 0x90abcdef, 'Sirènes réseau');
  assert.deepEqual(parseExchange(packet), {
    command: 'IN', version: 2, token: 0x12345678, ssrc: 0x90abcdef, name: 'Sirènes réseau',
  });
});

test('encode les paquets de synchronisation et de feedback', () => {
  const timestamps = [123456789n, 234567890n, 345678901n];
  assert.deepEqual(parseSync(buildSync(42, 2, timestamps)), {
    command: 'CK', ssrc: 42, count: 2, timestamps,
  });
  assert.deepEqual(parseFeedback(buildFeedback(42, 65530)), {
    command: 'RS', ssrc: 42, sequence: 65530,
  });
});

test('encode et décode les messages RTP-MIDI courts et longs', () => {
  const note = encodeRtpMidi({ sequence: 7, timestamp: 1000, ssrc: 99, midi: [0x90, 60, 100] });
  const noteDecoded = decodeRtpMidi(note);
  assert.equal(noteDecoded.payloadType, 0x61);
  assert.equal(noteDecoded.marker, false);
  assert.equal(noteDecoded.sequence, 7);
  assert.deepEqual(noteDecoded.messages[0].bytes, [0x90, 60, 100]);

  const sysexBytes = [0xf0, ...Array.from({ length: 30 }, (_, index) => index), 0xf7];
  const sysex = decodeRtpMidi(encodeRtpMidi({ sequence: 8, timestamp: 1001, ssrc: 99, midi: sysexBytes }));
  assert.deepEqual(sysex.messages[0].bytes, sysexBytes);
});

test('construit des paquets Bonjour interopérables', () => {
  const query = parsePacket(buildQuery());
  assert.equal(query.response, false);
  assert.deepEqual(query.questions, [{ name: SERVICE_TYPE, type: 12 }]);

  const response = parsePacket(buildResponse('Test MIDI', 5004));
  assert.equal(response.response, true);
  assert.ok(response.records.some((record) => record.type === 12 && record.value === `Test MIDI.${SERVICE_TYPE}`));
  assert.ok(response.records.some((record) => record.type === 33 && record.value.port === 5004));
});

test('conserve plusieurs périphériques AppleMIDI découverts simultanément', () => {
  const discovery = new MdnsAppleMidi({ name: 'Session locale', port: 5004 });
  discovery.onMessage(buildResponse('MacBook régie', 6004));
  discovery.onMessage(buildResponse('iPad plateau', 7004));

  const pointers = [...discovery.records.values()].filter(
    (record) => record.type === 12 && record.name === SERVICE_TYPE,
  );
  assert.equal(pointers.length, 2);
  assert.deepEqual(pointers.map((record) => record.value).sort(), [
    `MacBook régie.${SERVICE_TYPE}`,
    `iPad plateau.${SERVICE_TYPE}`,
  ]);
});

test('interprète la sortie du navigateur Bonjour natif', () => {
  assert.equal(decodeDnsSdEscapes('CB4Tech\\032Studio2.local.'), 'CB4Tech Studio2.local.');
  assert.deepEqual(
    parseBrowseLine('15:32:58.785  Add     3 10 local. _apple-midi._udp. CB4Tech Studio2'),
    { action: 'Add', name: 'CB4Tech Studio2' },
  );
  assert.deepEqual(
    parseResolveLine('15:33:19.366 CB4Tech\\032Studio2._apple-midi._udp.local. can be reached at CB4Tech\\032Studio2.local.:42019 (interface 10)'),
    { hostname: 'CB4Tech Studio2.local', port: 42019 },
  );
});
