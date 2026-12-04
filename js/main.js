/**
 * Composição da Torre de Controle.
 *
 *   nativeCore ──JSON──▶ CoreBridge ──evt──▶ fila ──(rAF)──▶ reduce() ──▶ componentes
 *        ▲                                                                   │
 *        └──────────────────── invoke(cmd) ◀────────────────────────────────┘
 *
 * - Eventos NÃO tocam no DOM ao chegar: entram numa fila. A cada frame a fila é
 *   drenada, o estado é reduzido uma vez e cada componente renderiza só se a sua
 *   fatia mudou. Rajadas de 100 eventos custam o mesmo que 1 em layout/paint.
 * - O canvas é desenhado todo frame (interpolação), independente de eventos.
 * - Aba oculta: rAF para; um timer de 1 s drena a fila para não acumular memória.
 */
import { CoreBridge } from './core/CoreBridge.js';
import { createInitialState, reduce } from './core/store.js';
import { StatusPanel } from './ui/StatusPanel.js';
import { CharacterPanel } from './ui/CharacterPanel.js';
import { MonsterControl } from './ui/MonsterControl.js';
import { MonsterStrategies } from './ui/MonsterStrategies.js';
import { EventConsole } from './ui/EventConsole.js';
import { StrategyMatrix } from './ui/StrategyMatrix.js';
import { NavMap } from './ui/NavMap.js';
import { Controls } from './ui/Controls.js';
import { waitForAccess } from './ui/AccessProfile.js';

const $ = (s) => document.querySelector(s);

async function boot() {
  // Sem host nativo (ou ?mock na URL) → carrega o mock. Em produção este import nunca roda.
  const params = new URLSearchParams(location.search);
  const useMock = !window.nativeCore || params.has('mock');
  if (useMock && !params.has('autostart')) await waitForAccess($('#access-form'));
  $('#access-screen').hidden = true;
  $('.topbar').hidden = false;
  $('.layout').hidden = false;
  if (useMock) {
    const { installMockCore } = await import('./mock/mockNativeCore.js');
    installMockCore();
  }

  const bridge = new CoreBridge({ timeoutMs: 4000 });
  let state = createInitialState();
  const queue = [];
  const enqueue = (e) => queue.push(e);

  const eventConsole = new EventConsole($('.panel--console'));
  const log = (sev, msg, src) => eventConsole.log(sev, msg, src);
  const status = new StatusPanel($('#status-panel'));
  const character = new CharacterPanel($('#char-panel'));
  const monsterStrategies = useMock ? new MonsterStrategies($('#monster-strategy-editor')) : null;
  const monsters = new MonsterControl($('#monster-panel'), bridge, log, monsterStrategies);
  const strategy = new StrategyMatrix($('#strategy-form'), bridge, log);
  const map = new NavMap($('#map'), $('#map-stats'));
  const controls = new Controls({ bar: $('#controls'), badge: $('#sys-state'), bridge, enqueue, log });

  // ---- telemetria da UI
  const tLink = $('#t-link'), tEps = $('#t-eps'), tFps = $('#t-fps'), tSeq = $('#t-seq');
  const setLink = (s) => { tLink.dataset.link = s; tLink.textContent = s === 'connected' ? 'OK' : s === 'down' ? 'FORA' : '…'; };
  bridge.on('bridge:status', ({ status }) => { setLink(status); controls.setConnected(status === 'connected'); });

  // ---- event sourcing: todo evento do core entra na fila do frame
  bridge.on('*', enqueue);

  // ---- perda de sequência → snapshot autoritativo
  let resyncing = false;
  bridge.on('bridge:gap', async ({ expected, received }) => {
    log('WARN', `Gap de sequência (esperado ${expected}, recebido ${received}); ressincronizando`, 'bridge');
    if (resyncing) return;
    resyncing = true;
    try {
      const snap = await bridge.invoke('state.snapshot');
      bridge.resetSequence(snap.seq);
      enqueue({ type: 'snapshot', ts: Date.now(), data: snap.state });
      log('INFO', `Snapshot aplicado (seq ${snap.seq})`, 'bridge');
    } catch (err) {
      log('CRITICAL', `Falha na ressincronização: ${err.message}`, 'bridge');
    } finally {
      resyncing = false;
    }
  });

  // ---- ferramentas do mock
  if (useMock) {
    $('#mock-tools').hidden = false;
    $('#mock-tools').addEventListener('click', (e) => {
      const action = e.target.dataset?.mock;
      if (action === 'fault') window.nativeCore.__mock.injectFault();
      if (action === 'gap') window.nativeCore.__mock.dropEvents(5);
    });
  }

  // ---- loop
  let evtWindow = 0;
  function flush() {
    if (!queue.length) return;
    const batch = queue.splice(0);
    for (const e of batch) {
      try { state = reduce(state, e); } catch (err) { console.error('[reduce]', e.type, err); }
    }
    evtWindow += batch.length;
    controls.update(state);
    status.update(state);
    character.update(state);
    strategy.update(state);
    monsters.update(state);
    map.setWorld(state.world);
    map.setSystemState(state.system.state);
    eventConsole.ingest(batch);
  }

  let last = performance.now();
  let frames = 0, statAt = last;
  function frame(now) {
    const dt = Math.min(now - last, 100); // clamp: evita salto após aba voltar
    last = now;
    // um erro de render não pode matar o loop: reporta e segue para o próximo frame
    try {
      flush();
      map.render(now, dt);
    } catch (err) {
      console.error('[frame]', err);
    }

    frames++;
    if (now - statAt >= 500) {
      const s = (now - statAt) / 1000;
      tFps.textContent = Math.round(frames / s);
      tEps.textContent = Math.round(evtWindow / s);
      tSeq.textContent = bridge.lastSeq;
      frames = 0; evtWindow = 0; statAt = now;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  setInterval(() => { if (document.hidden) flush(); }, 1000);

  // ---- handshake
  try {
    const hello = await bridge.connect();
    bridge.resetSequence(hello.snapshot.seq);
    enqueue({ type: 'snapshot', ts: Date.now(), data: hello.snapshot.state });
    log('INFO', `Conectado a ${hello.core} · protocolo v${hello.protocol}${useMock ? ' · SIMULADOR' : ''}`, 'bridge');
    monsters.init();
    // ?autostart → dispara a sequência após o handshake (demos / capturas)
    if (new URLSearchParams(location.search).has('autostart')) {
      enqueue({ type: 'ui:command_pending', ts: Date.now(), data: { cmd: 'sequence.start' } });
      bridge.invoke('sequence.start')
        .catch((err) => log('CRITICAL', `autostart falhou: ${err.message}`, 'bridge'))
        .finally(() => enqueue({ type: 'ui:command_settled', ts: Date.now(), data: { cmd: 'sequence.start' } }));
    }
  } catch (err) {
    log('CRITICAL', `Falha ao conectar no core [${err.code}]: ${err.message}`, 'bridge');
  }
}

boot();
