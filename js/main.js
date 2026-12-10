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
import { installLabTransport } from './core/LabTransport.js';
import { createInitialState, reduce } from './core/store.js';
import { StatusPanel } from './ui/StatusPanel.js';
import { CharacterPanel } from './ui/CharacterPanel.js';
import { MonsterControl } from './ui/MonsterControl.js?v=drop-sale';
import { MonsterStrategies } from './ui/MonsterStrategies.js?v=modal-guide';
import { EventConsole } from './ui/EventConsole.js?v=tower-overview';
import { StrategyMatrix } from './ui/StrategyMatrix.js';
import { NavMap } from './ui/NavMap.js';
import { Controls } from './ui/Controls.js?v=sequence';
import { waitForAccess } from './ui/AccessProfile.js';
import { mountLabProfiles } from './ui/LabProfiles.js?v=action';
import { mountOfflineActions } from './ui/OfflineActions.js?v=pending-comparison';
import { mountTestServer } from './ui/TestServer.js';
import { createSequencePlanner } from './ui/SequencePlanner.js';

const $ = (s) => document.querySelector(s);

async function boot() {
  // Sem host nativo (ou ?mock na URL) → carrega o mock. Em produção este import nunca roda.
  const params = new URLSearchParams(location.search);
  const useLab = document.querySelector('meta[name="crowerro-host"]')?.content === 'lab' && !params.has('mock');
  const profileId = params.get('perfil');
  const testSession = params.get('ensaio');
  if (useLab) {
    if (params.has('offline')) {
      $('#access-screen').hidden = true;
      mountOfflineActions(params.get('offline'));
      return;
    }
    if (testSession === '') {
      $('#access-screen').hidden = true;
      mountTestServer($('#test-server-screen'));
      return;
    }
    if (!profileId && !testSession && !params.has('consulta')) {
      $('#access-screen').hidden = true;
      mountLabProfiles($('#lab-profile-screen'));
      return;
    }
    installLabTransport(profileId, testSession);
    $('#lab-tools').hidden = false;
    if (testSession) $('#lab-tools .mock-tools__tag').textContent = 'SERVIDOR DE TESTE RUST';
    $('#lab-refresh').addEventListener('click', () => location.reload());
    $('#strategy-form').inert = true;
  }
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
  const setLink = (s) => { tLink.dataset.link = s; tLink.textContent = s === 'connected' ? 'OK' : s === 'down' ? 'FORA' : '…'; };
  bridge.on('bridge:status', ({ status }) => {
    setLink(status);
    controls.setConnected((!useLab || isRustTest) && status === 'connected');
  });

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
    flush();
    if (testSession && useLab) showTestCombat(hello.snapshot);
    log('INFO', `Conectado a ${hello.core} · protocolo v${hello.protocol}${useMock ? ' · SIMULADOR' : ''}`, 'bridge');
    monsters.init();
    // ?autostart → dispara a sequência após o handshake (demos / capturas)
    if (!useLab && params.has('autostart')) {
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
