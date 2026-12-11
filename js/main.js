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
import { CoreBridge, resyncOnGap } from './core/CoreBridge.js';
import { installLabTransport, watchLabEvents } from './core/LabTransport.js';
import { createInitialState, reduce } from './core/store.js';
import { EventQueue, drainInBackground } from './core/EventQueue.js';
import { selectRoute } from './core/routes.js';
import { StatusPanel } from './ui/StatusPanel.js';
import { CharacterPanel } from './ui/CharacterPanel.js';
import { MonsterControl } from './ui/MonsterControl.js';
import { MonsterStrategies } from './ui/MonsterStrategies.js';
import { EventConsole } from './ui/EventConsole.js';
import { StrategyMatrix } from './ui/StrategyMatrix.js';
import { NavMap } from './ui/NavMap.js';
import { Controls } from './ui/Controls.js';
import { waitForAccess } from './ui/AccessProfile.js';
import { mountLabProfiles } from './ui/LabProfiles.js';
import { mountOfflineActions } from './ui/OfflineActions.js';
import { mountTestServer } from './ui/TestServer.js';
import { createSequencePlanner } from './ui/SequencePlanner.js';

const $ = (s) => document.querySelector(s);

async function boot() {
  const route = selectRoute(location.search, {
    lab: $('meta[name="crowerro-host"]')?.content === 'lab',
    native: !!window.nativeCore,
  });
  if (route.page === 'dashboard') return mountDashboard(route);
  $('#access-screen').hidden = true;
  if (route.page === 'offline') return mountOfflineActions(route.profileId);
  if (route.page === 'test-login') return mountTestServer($('#test-server-screen'));
  return mountLabProfiles($('#lab-profile-screen'));
}

async function mountDashboard({ useLab, profileId, testSession, useMock, autostart }) {
  let deliverLabEvents;
  if (useLab) {
    deliverLabEvents = installLabTransport(profileId, testSession);
    $('#lab-tools').hidden = false;
    if (testSession) $('#lab-tools .mock-tools__tag').textContent = 'SERVIDOR DE TESTE RUST';
    if (testSession) $('#lab-refresh').addEventListener('click', () => location.reload());
    $('#strategy-form').inert = true;
  }
  if (useMock && !autostart) await waitForAccess($('#access-form'));
  $('#access-screen').hidden = true;
  $('.topbar').hidden = false;
  $('.layout').hidden = false;
  if (useMock) {
    const { installMockCore } = await import('./mock/mockNativeCore.js');
    installMockCore();
  }

  const bridge = new CoreBridge();
  let state = createInitialState();
  const queue = new EventQueue();
  const enqueue = (e) => queue.push(e);

  const eventConsole = new EventConsole($('.panel--console'));
  const log = (sev, msg, src) => eventConsole.log(sev, msg, src);
  const testAttack = $('#test-attack');
  const testCombat = $('#test-combat-status');
  const testArena = $('#test-arena');
  let hitAnimation;
  function showTestCombat(snapshot, damage) {
    const combat = snapshot.state.combat;
    $('#h-map').textContent = snapshot.state.character.map === 'campo_porings'
      ? 'Campo dos Porings' : 'Campo de teste';
    const freshHit = damage != null;
    damage ??= combat.lastDamage;
    const result = damage == null ? '' : `${damage} de dano · `;
    testCombat.textContent = combat.hp === 0 ? `${result}${combat.target} derrotado`
      : `${result}${combat.target} · HP ${combat.hp}/${combat.maxHp}`;
    testAttack.disabled = combat.hp === 0;
    const hp = $('#test-target-hp');
    hp.max = combat.maxHp;
    hp.value = combat.hp;
    testArena.toggleAttribute('data-defeated', combat.hp === 0);
    if (freshHit) {
      const impact = testArena.querySelector('.test-arena__impact');
      impact.textContent = `−${damage}`;
      hitAnimation?.cancel();
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        hitAnimation = impact.animate([
          { opacity: 0, transform: 'translateY(8px) scale(.9)' },
          { opacity: 1, transform: 'translateY(0) scale(1.15)', offset: .2 },
          { opacity: 0, transform: 'translateY(-24px) scale(1)' },
        ], { duration: 650, easing: 'ease-out' });
      }
    }
  }
  if (testSession && useLab) {
    testArena.hidden = false;
    $('#map-canvas').hidden = true;
    $('.panel--map .legend').hidden = true;
    $('#map-stats').hidden = true;
    testAttack.addEventListener('click', async () => {
      testAttack.disabled = true;
      try {
        const result = await bridge.invoke('test.attack');
        enqueue({ type: 'snapshot', ts: Date.now(), data: result.snapshot.state });
        flush();
        showTestCombat(result.snapshot, result.damage);
        log('INFO', `Ataque confirmado: ${result.damage} de dano em ${result.target}.`, 'servidor de teste');
      } catch (error) {
        testCombat.textContent = error.message;
        testAttack.disabled = error.code === 'TEST_TARGET_DEFEATED';
      }
    });
  }
  if (useLab) {
    const trial = $('#lab-poring');
    trial.hidden = !!profileId || !!testSession;
    bridge.on('bridge:status', ({ status }) => { trial.disabled = status !== 'connected'; });
    trial.addEventListener('click', async () => {
      trial.disabled = true;
      try {
        await bridge.invoke('lab.poringTrial');
        log('INFO', 'Tentativa de ataque enviada ao laboratório.', 'laboratório');
      } catch (error) {
        log('WARN', error.message, 'laboratório');
      } finally {
        trial.disabled = bridge.status !== 'connected';
      }
    });
  }
  const status = new StatusPanel($('#char-panel'));
  const character = new CharacterPanel($('#char-panel'));
  const isRustTest = useLab && !!testSession;
  const monsterStrategies = useMock || isRustTest ? new MonsterStrategies($('#monster-strategy-editor')) : null;
  const monsters = new MonsterControl($('#monster-panel'), bridge, log, monsterStrategies, useLab);
  const strategy = new StrategyMatrix($('#strategy-form'), bridge, log);
  const map = new NavMap($('#map'), $('#map-stats'));
  const showPlanner = isRustTest && createSequencePlanner(
    $('#sequence-planner'), bridge, monsterStrategies, ({ snapshot, hits }) => {
      enqueue({ type: 'snapshot', ts: Date.now(), data: snapshot.state });
      flush();
      showTestCombat(snapshot);
      log('INFO', `Sequência concluída · ${snapshot.state.character.map} · ${hits} ataque(s).`, 'servidor de teste');
    },
  );
  const controls = new Controls({ bar: $('#controls'), badge: $('#sys-state'), bridge, enqueue, log,
    planSequence: showPlanner ? () => showPlanner(state.character?.map) : null });

  // ---- telemetria da UI
  const tLink = $('#t-link'), tEps = $('#t-eps'), tFps = $('#t-fps'), tSeq = $('#t-seq');
  const rtt = [];
  bridge.on('bridge:rtt', ({ ms }) => {
    rtt.push(ms);
    if (rtt.length > 120) rtt.shift();
    const ordered = [...rtt].sort((a, b) => a - b);
    for (const [selector, percentile] of [['#t-rtt-p50', 0.5], ['#t-rtt-p95', 0.95]]) {
      $(selector).textContent = Math.round(ordered[Math.ceil(ordered.length * percentile) - 1]) + ' ms';
    }
  });
  const setLink = (s) => { tLink.dataset.link = s; tLink.textContent = s === 'connected' ? 'OK' : s === 'down' ? 'FORA' : '…'; };
  bridge.on('bridge:status', ({ status }) => {
    setLink(status);
    controls.setConnected((!useLab || isRustTest) && status === 'connected');
  });

  // ---- event sourcing: todo evento do core entra na fila do frame
  bridge.on('*', enqueue);

  // ---- perda de sequência → snapshot autoritativo
  const applySnapshot = snap => enqueue({ type: 'snapshot', ts: Date.now(), data: snap.state });
  const resync = resyncOnGap(bridge, applySnapshot, log);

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
    if (!queue.size) return;
    const { events: batch, dropped } = queue.drain();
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
    if (dropped) {
      log('WARN', `${dropped} evento(s) mais antigo(s) descartado(s) pelo limite da fila.`, 'fila');
      resync.recover();
    }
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
  const stopBackgroundDrain = drainInBackground(document, flush);
  addEventListener('pagehide', stopBackgroundDrain, { once: true });

  // ---- handshake
  try {
    const hello = await bridge.connect(applySnapshot);
    flush();
    if (useLab && !testSession) {
      let polling = false;
      let lastError = '';
      const transportLabel = $('#lab-tools .mock-tools__tag');
      const showTransport = (active) => {
        transportLabel.textContent = 'LABORATÓRIO · ' + (active ? 'SSE' : 'HTTP');
      };
      const poll = async () => {
        if (polling || resync.pending || document.hidden) return;
        polling = true;
        try {
          const { events, error } = await bridge.invoke('session.poll', { after: bridge.lastSeq });
          deliverLabEvents(events);
          if (error && error.message !== lastError) log('WARN', error.message, 'laboratório');
          lastError = error?.message ?? '';
        } catch (error) {
          if (lastError !== error.message) log('WARN', error.message, 'bridge');
          lastError = error.message;
        } finally {
          polling = false;
        }
      };
      const unsubscribe = watchLabEvents({
        profileId, after: bridge.lastSeq,
        onEvent: event => deliverLabEvents([event]),
        onStatus: showTransport,
        poll,
      });
      $('#lab-refresh').addEventListener('click', poll);
      addEventListener('pagehide', unsubscribe, { once: true });
    }
    if (testSession && useLab) showTestCombat(hello.snapshot);
    log('INFO', `Conectado a ${hello.core} · protocolo v${hello.protocol}${useMock ? ' · SIMULADOR' : ''}`, 'bridge');
    monsters.init();
    // ?autostart → dispara a sequência após o handshake (demos / capturas)
    if (!useLab && autostart) {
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
