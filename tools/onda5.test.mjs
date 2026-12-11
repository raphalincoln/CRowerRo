import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVENT_QUEUE_LIMIT, EventQueue, drainInBackground } from '../js/core/EventQueue.js';
import { selectRoute } from '../js/core/routes.js';
import { createInitialState, reduce } from '../js/core/store.js';

test('rotas do laboratório, do cliente offline, do ensaio e do mock', () => {
  const host = { lab: true, native: false };
  assert.equal(selectRoute('', host).page, 'profiles');
  assert.deepEqual(selectRoute('?offline=42', host), { page: 'offline', profileId: '42' });
  assert.equal(selectRoute('?ensaio', host).page, 'test-login');
  assert.equal(selectRoute('?ensaio=demo', host).testSession, 'demo');
  assert.equal(selectRoute('?perfil=42', host).profileId, '42');
  assert.equal(selectRoute('?consulta', host).useMock, false);
  assert.equal(selectRoute('?mock&autostart', host).useMock, true);
  assert.equal(selectRoute('', { lab: false, native: false }).useMock, true);
  assert.equal(selectRoute('', { lab: false, native: true }).useMock, false);
});

test('aba oculta sem frames nem timers disponíveis mantém só 1.024 eventos', ({ mock }) => {
  mock.timers.enable({ apis: ['setInterval'] });
  const document = Object.assign(new EventTarget(), { hidden: true });
  const queue = new EventQueue();
  const batches = [];
  const stop = drainInBackground(document, () => batches.push(queue.drain()));
  try {
    for (let seq = 1; seq <= 50_000; seq++) {
      queue.push(seq);
      assert.ok(queue.size <= EVENT_QUEUE_LIMIT);
    }
    assert.equal(batches.length, 0);
    assert.equal(queue.size, 1024);
    mock.timers.tick(1000);
    assert.equal(batches[0].dropped, 48_976);
    assert.equal(batches[0].events[0], 48_977);
    assert.equal(batches[0].events.at(-1), 50_000);
    assert.equal(queue.size, 0);

    queue.push(50_001);
    document.hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(batches[1], { events: [50_001], dropped: 0 });
  } finally {
    stop();
  }
});

test('snapshots equivalentes preservam fatias e uma alteração preserva os demais itens', () => {
  const snap = {
    character: { name: 'Aprendiz', hp: 40, saleInventory: [512, 602] },
    world: { ts: 1, nodes: [{ id: 1, x: 0 }, { id: 2, x: 0 }] },
    actions: [{ ok: true, ts: 1 }],
  };
  const before = reduce(createInitialState(), { type: 'snapshot', data: snap });
  const identical = reduce(before, { type: 'snapshot', data: structuredClone(snap) });
  assert.equal(identical, before);
  const after = reduce(before, {
    type: 'world:nodes', ts: 2, data: { nodes: [{ id: 1, x: 0 }, { id: 2, x: 1 }] },
  });
  assert.notEqual(after.world.nodes, before.world.nodes);
  assert.equal(after.world.nodes[0], before.world.nodes[0]);
  assert.notEqual(after.world.nodes[1], before.world.nodes[1]);
  assert.equal(after.character, before.character);
  assert.equal(after.actions, before.actions);
  const sameNodes = reduce(after, { type: 'world:nodes', ts: 3, data: structuredClone(after.world) });
  assert.equal(sameNodes.world.nodes, after.world.nodes);
});
