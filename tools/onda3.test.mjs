import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoreBridge, resyncOnGap } from '../js/core/CoreBridge.js';

function transport() {
  let receive;
  const commands = [];
  const core = {
    onMessage(callback) { receive = callback; },
    postMessage(raw) { commands.push(JSON.parse(raw)); },
  };
  return {
    core, commands,
    event(seq) { receive({ kind: 'event', type: 'test:event', seq }); },
    answer(command, result) { receive({ kind: 'response', id: command.id, ok: true, result }); },
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const snapshot = seq => ({ seq, state: {} });

test('aplica o snapshot do handshake antes dos eventos recebidos durante a abertura', async () => {
  const wire = transport();
  const bridge = new CoreBridge({ core: wire.core });
  const seen = [];
  bridge.on('*', event => seen.push(event.seq));
  bridge.on('bridge:gap', () => seen.push('gap'));
  const connected = bridge.connect(snap => seen.push(`snapshot ${snap.seq}`));
  wire.event(12);
  wire.event(10);
  wire.event(11);
  assert.deepEqual(seen, []);
  wire.answer(wire.commands[0], { protocol: 1, snapshot: snapshot(10) });
  await connected;
  assert.deepEqual(seen, ['snapshot 10', 11, 12]);
});

test('um segundo gap durante a ressincronização dispara outro snapshot', async () => {
  const wire = transport();
  const bridge = new CoreBridge({ core: wire.core });
  const seen = [];
  bridge.on('*', event => seen.push(event.seq));
  const resync = resyncOnGap(bridge, snap => seen.push(`snapshot ${snap.seq}`), () => {});
  const connected = bridge.connect(() => {});
  wire.answer(wire.commands[0], { protocol: 1, snapshot: snapshot(10) });
  await connected;
  wire.event(12);
  wire.event(14);
  assert.equal(resync.pending, true);
  assert.deepEqual(seen, []);
  wire.answer(wire.commands[1], snapshot(11));
  await tick();
  assert.deepEqual(seen, ['snapshot 11', 12]);
  assert.equal(wire.commands[2].cmd, 'state.snapshot');
  wire.answer(wire.commands[2], snapshot(13));
  await tick();
  assert.deepEqual(seen, ['snapshot 11', 12, 'snapshot 13', 14]);
  assert.equal(resync.pending, false);
});

test('timeout da Bridge envia session.cancel com o identificador da operação', async () => {
  const wire = transport();
  const bridge = new CoreBridge({ core: wire.core, timeoutMs: 20 });
  await assert.rejects(bridge.invoke('sequence.start'), { code: 'TIMEOUT' });
  const [command, cancel] = wire.commands;
  assert.equal(cancel.cmd, 'session.cancel');
  assert.equal(cancel.args.operationId, command.args.operationId);
  assert.equal(cancel.args.deadlineMs, command.args.deadlineMs);
});

test('mock aceita o handshake e não aplica um comando que expirou na fila', async () => {
  globalThis.window = {};
  globalThis.document = { getElementById: () => null };
  const { installMockCore } = await import('../js/mock/mockNativeCore.js');
  const core = installMockCore({ latencyMs: 25 });
  try {
    const bridge = new CoreBridge({ core, timeoutMs: 250 });
    await bridge.connect(() => {});
    const impatient = new CoreBridge({ core, timeoutMs: 5 });
    await assert.rejects(impatient.invoke('sequence.start'), { code: 'TIMEOUT' });
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(core.__mock.sim.state, 'IDLE');
  } finally {
    clearInterval(core.__mock.sim.timer);
    delete globalThis.document;
    delete globalThis.window;
  }
});
