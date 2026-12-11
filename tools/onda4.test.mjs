import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoreBridge } from '../js/core/CoreBridge.js';
import { installLabTransport, watchLabEvents } from '../js/core/LabTransport.js';

test('Torre recebe eventos v1 sem comandos e volta ao HTTP quando o SSE falha', async ({ mock }) => {
  mock.timers.enable({ apis: ['setInterval'] });
  let source;
  const commands = [];
  const states = [];
  const appliedHp = [];
  mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { cmd, id } = JSON.parse(body);
    commands.push(cmd);
    const result = cmd === 'session.hello'
      ? { protocol: 1, snapshot: { seq: 10, state: {} } }
      : { events: [], error: null };
    return Response.json({ v: 1, kind: 'response', id, ok: true, result });
  });
  const eventSource = class {
    constructor(url) {
      this.url = url;
      source = this;
    }
    close() { this.closed = true; }
  };
  globalThis.EventSource = eventSource;
  globalThis.window = {};
  const deliver = installLabTransport('perfil-teste');
  const bridge = new CoreBridge({ core: window.nativeCore });
  bridge.on('character:status', ({ data }) => appliedHp.push(data.hp));
  await bridge.connect(() => {});
  const polls = [];
  const stop = watchLabEvents({
    profileId: 'perfil-teste', after: bridge.lastSeq, onStatus: mode => states.push(mode),
    onEvent: event => deliver([event]),
    poll: () => { polls.push(bridge.invoke('session.poll', { after: bridge.lastSeq })); },
  });
  try {
    assert.equal(source.url, '/core/events?after=10&profileId=perfil-teste');
    source.onopen();
    const event = { v: 1, kind: 'event', seq: 11, ts: 123, type: 'character:status', data: { hp: 35 } };
    source.onmessage({ data: JSON.stringify(event) });
    mock.timers.tick(6000);
    assert.deepEqual(appliedHp, [35]);
    assert.deepEqual(commands, ['session.hello']);

    source.onerror();
    mock.timers.tick(3000);
    await Promise.all(polls);
    assert.deepEqual(commands, ['session.hello', 'session.poll']);
    source.onopen();
    mock.timers.tick(6000);
    assert.equal(polls.length, 1);
    assert.deepEqual(states, [false, true, false, true]);
  } finally {
    stop();
    delete globalThis.EventSource;
    delete globalThis.window;
  }
  assert.equal(source.closed, true);
  mock.timers.tick(3000);
  assert.equal(polls.length, 1);
});

test('Torre usa HTTP se o navegador não oferece EventSource', ({ mock }) => {
  mock.timers.enable({ apis: ['setInterval'] });
  let polls = 0;
  const stop = watchLabEvents({
    after: 0, onStatus: active => assert.equal(active, false),
    onEvent: assert.fail, poll: () => { polls++; },
  });
  try {
    mock.timers.tick(3000);
    assert.equal(polls, 1);
  } finally {
    stop();
  }
});
