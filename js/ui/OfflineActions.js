import { requestLabCommand as request } from '../core/LabTransport.js';
import { EventConsole } from './EventConsole.js';
import { CharacterPanel } from './CharacterPanel.js';
import { MonsterControl } from './MonsterControl.js';
import { MonsterStrategies } from './MonsterStrategies.js';
import { fmtDuration } from '../util/format.js';
import { TerrainMap } from './TerrainMap.js';
import { skillTargetOptions } from '../core/monsterStrategy.js';
import { mountPendingSettings } from './PendingSettings.js';

const combatStatus = {
  queued: 'Ataque na fila',
  sent: 'Ataque entregue ao cliente',
  attacking: 'Ataque iniciado',
  hit: 'Dano confirmado',
  blocked: 'Cliente sem alvo alcançável ou indisponível para atacar',
};
const movementStatus = {
  queued: 'Caminhada na fila',
  walking: 'Caminhando',
  moved: 'Caminhada confirmada',
  blocked: 'O cliente não mudou de posição',
};

export async function mountOfflineActions(profileId) {
  const $ = selector => document.querySelector(selector);
  const layout = $('.layout');
  const controls = $('#offline-actions');
  const hunt = $('#offline-hunt');
  const reconnect = $('#offline-reconnect');
  const feedback = $('#offline-feedback');
  const status = $('#sys-state-label');
  const pendingBanner = $('#settings-pending');
  const savedHuntStates = {
    'offline.recovery': ['hunt-setting-1', rule => rule.automatic],
    'offline.healing': ['hunt-setting-2', rule => rule.enabled],
    'offline.emptyShortcut': ['hunt-setting-3', rule => rule.enabled],
    'offline.periodicShortcuts': ['hunt-setting-4', rules => rules.some(rule => rule.enabled)],
    'offline.autoSale': ['hunt-setting-5', rule => rule.enabled],
    'offline.deathRecovery': ['hunt-death', rule => rule.automatic],
  };
  function showSavedHuntState(command, config) {
    const setting = savedHuntStates[command];
    if (!setting) return;
    const [dialog, isEnabled] = setting;
    const button = $(`[data-open-setting="${dialog}"]`);
    let indicator = button.querySelector('.hunt-saved-state');
    if (!indicator) {
      indicator = document.createElement('small');
      indicator.className = 'hunt-saved-state';
      button.append(indicator);
    }
    const enabled = isEnabled(config);
    indicator.dataset.enabled = enabled;
    indicator.textContent = enabled ? 'Salvo · Ligado' : 'Salvo · Desligado';
  }
  mountPendingSettings(pendingBanner.querySelector('button'), $('#pending-settings-dialog'),
    () => request('offline.pendingSettings', { profileId }));
  async function saveConfig(command, args) {
    const result = await request(command, { profileId, ...args });
    showSavedHuntState(command, args.rule ?? args.rules);
    void refresh();
    return result;
  }
  const healing = $('#offline-healing');
  const healingSubmit = healing.querySelector('[type="submit"]');
  const healingStatus = healing.querySelector('[role="status"]');
  const recovery = $('#offline-recovery');
  const recoverySubmit = recovery.querySelector('[type="submit"]');
  const recoveryStatus = recovery.querySelector('[role="status"]');
  const death = $('#offline-death-recovery');
  const deathSubmit = death.querySelector('[type="submit"]');
  const deathStatus = death.querySelector('[role="status"]');
  function renderDeathFields() {
    death.elements.minHp.disabled = death.elements.mode.value === 'stop';
  }
  death.elements.mode.addEventListener('change', renderDeathFields);
  renderDeathFields();
  death.addEventListener('submit', async event => {
    event.preventDefault();
    deathSubmit.disabled = true;
    try {
      await saveConfig('offline.deathRecovery', { rule: {
        automatic: death.elements.mode.value === 'resume',
        minHp: death.elements.minHp.valueAsNumber,
      } });
      deathStatus.textContent = 'Configuração salva para este perfil.';
    } catch (error) {
      deathStatus.textContent = error.message;
    } finally {
      deathSubmit.disabled = false;
    }
  });
  const emptyShortcut = $('#offline-empty-shortcut');
  const emptyShortcutSubmit = emptyShortcut.querySelector('[type="submit"]');
  const emptyShortcutStatus = emptyShortcut.querySelector('[role="status"]');
  const periodic = $('#offline-periodic');
  const periodicList = periodic.querySelector('[data-periodic-list]');
  const periodicAdd = periodic.querySelector('[data-add-periodic]');
  const periodicSave = periodic.querySelector('[type="submit"]');
  const periodicStatus = periodic.querySelector('[role="status"]');
  const sale = $('#offline-auto-sale');
  const saleSave = sale.querySelector('[type="submit"]');
  const saleStatus = sale.querySelector('[role="status"]');
  const salePreview = sale.querySelector('[data-sale-preview]');
  function updateSalePreview() {
    const { enabled, threshold, slot } = sale.elements;
    salePreview.textContent = !enabled.checked ? 'Venda automática desligada.'
      : !threshold.validity.valid ? 'Informe um limite de peso entre 1% e 100%.'
      : `Ao atingir ${threshold.valueAsNumber}% do peso máximo, use ${slot.selectedOptions[0].text} para ir à Florista Mel. Venda os itens marcados como “Vender no NPC” e volte à caçada.`;
  }
  sale.addEventListener('input', updateSalePreview);
  updateSalePreview();
  sale.addEventListener('submit', async event => {
    event.preventDefault();
    saleSave.disabled = true;
    try {
      await saveConfig('offline.autoSale', { rule: {
        enabled: sale.elements.enabled.checked,
        threshold: sale.elements.threshold.valueAsNumber,
        slot: Number(sale.elements.slot.value),
      } });
      saleStatus.textContent = 'Auto Vendas salva para este perfil.';
    } catch (error) {
      saleStatus.textContent = error.message;
    } finally {
      saleSave.disabled = false;
    }
  });
  const sellNow = $('#offline-sell-now');
  const sellNowSubmit = sellNow.querySelector('[type="submit"]');
  const sellNowStatus = sellNow.querySelector('[role="status"]');
  const saleViews = [...$('#hunt-setting-5').querySelectorAll('.sale-views button')];
  for (const button of saleViews) {
    button.addEventListener('click', () => {
      for (const view of saleViews) {
        const selected = view === button;
        view.setAttribute('aria-pressed', String(selected));
        document.getElementById(view.getAttribute('aria-controls')).hidden = !selected;
      }
    });
  }
  const eventConsole = new EventConsole($('.panel--console'));
  const characterPanel = new CharacterPanel($('#char-panel'));
  const log = (severity, message, source) => eventConsole.log(severity, message, source);
  const mapRulesKey = `sapd.offline-monster-rules.${profileId}`;
  let mapRules = {};
  try {
    const stored = JSON.parse(localStorage.getItem(mapRulesKey));
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) mapRules = stored;
  } catch (error) {
    log('WARN', `Não foi possível ler as regras de monstros: ${error.message}`, 'monstros');
  }
  const mapRulesBridge = {
    async invoke(command, args) {
      if (command !== 'monsters.apply') return request(command, args);
      const { map, rules } = args;
      const saved = await saveConfig('offline.mapRules', { map, rules });
      mapRules = { ...mapRules, ...saved };
      monsterControl.update({ monsterRules: mapRules });
      log('INFO', `Regras de ${map} salvas na Torre.`, 'monstros');
    },
  };
  const strategies = new MonsterStrategies($('#monster-strategy-editor'), rules =>
    saveConfig('offline.strategies', { rules }));
  const monsterControl = new MonsterControl(
    $('#monster-panel'), mapRulesBridge, log, strategies, false, 'Salvar regras do mapa',
  );
  monsterControl.update({ monsterRules: mapRules });
  const strategyForm = $('#strategy-form');
  const variation = strategyForm.elements.jitterMs.closest('label').cloneNode(true);
  variation.querySelector('input').disabled = true;
  const variationSection = $('#offline-legacy-strategy');
  const variationNotice = document.createElement('p');
  variationNotice.className = 'muted';
  variationNotice.textContent = 'Disponível apenas no simulador.';
  variationSection.querySelector('.tower-dialog__header').after(variation, variationNotice);
  strategyForm.hidden = true;
  let profileLabel = 'Ragnarok Offline';
  let profileName;
  let lastCharacter;
  let lastEvent = 0;
  let session = { state: 'connecting' };
  let busy = false;
  let polling = false;
  let actionError = '';

  layout.dataset.mode = 'offline';
  layout.hidden = false;
  controls.replaceChildren(feedback);
  controls.hidden = false;
  $('.topbar').hidden = false;
  $('#offline-controls').hidden = false;
  for (const button of $('#controls').querySelectorAll('button')) {
    if (button.dataset.cmd === 'sequence.pause' || button.dataset.cmd === 'sequence.stop') {
      button.hidden = true;
      continue;
    }
    button.disabled = true;
    button.title = 'Sequências ainda indisponíveis no Ragnarok Offline.';
  }
  $('#offline-strategy-heading').hidden = false;
  $('#offline-settings').hidden = false;
  for (const button of document.querySelectorAll('[data-open-setting]')) {
    const dialog = document.getElementById(button.dataset.openSetting);
    button.addEventListener('click', () => dialog.showModal());
    dialog.querySelector('[data-close-setting]').addEventListener('click', () => dialog.close());
  }

  const destination = $('#offline-destination');
  const destinationDialog = $('#hunt-destination');
  const maps = destination.querySelector('.destination-maps');
  const search = destination.elements.search;
  const favoritesButton = destination.querySelector('[data-destination-favorites]');
  const editMapButton = destination.querySelector('[data-edit-map]');
  const saveDestination = destination.querySelector('[type="submit"]');
  const destinationFeedback = destination.querySelector('[role="status"]');
  let listedMaps = [];
  let mapsPending = true;
  let destinationReady = false;
  let savingDestination = false;
  let savedMap = null;
  let chosenMap = null;
  let favoritesOnly = false;
  let favorites = new Set();
  function renderDestinationSelection() {
    const travel = destination.elements.mode.value === 'travel';
    destination.querySelector('[data-destination-fields]').hidden = !travel;
    destination.querySelector('[data-destination-selection]').textContent =
      chosenMap ? 'Selecionado: ' + chosenMap : 'Selecione um mapa';
    editMapButton.disabled = !chosenMap;
    saveDestination.disabled = !destinationReady || savingDestination || (travel && !chosenMap);
    favoritesButton.setAttribute('aria-pressed', String(favoritesOnly));
    for (const button of maps.querySelectorAll('[data-destination-map]')) {
      button.setAttribute('aria-pressed', String(button.dataset.destinationMap === chosenMap));
    }
  }
  function renderDestinations() {
    const term = search.value.trim().toLowerCase();
    const matches = listedMaps.filter(({ id }) =>
      id.toLowerCase().includes(term) && (!favoritesOnly || favorites.has(id)));
    const rows = document.createDocumentFragment();
    for (const { id, monsterCount } of matches) {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.destinationMap = id;
      const code = document.createElement('strong');
      code.textContent = (favorites.has(id) ? '★ ' : '') + id;
      const count = document.createElement('span');
      count.textContent = monsterCount + (monsterCount === 1 ? ' monstro' : ' monstros');
      button.append(code, count);
      row.append(button);
      rows.append(row);
    }
    maps.replaceChildren(rows);
    maps.hidden = !matches.length;
    maps.scrollTop = 0;
    const empty = destination.querySelector('[data-destination-empty]');
    empty.hidden = !!matches.length;
    empty.textContent = mapsPending ? 'Carregando mapas…'
      : favoritesOnly ? 'Nenhum favorito encontrado.' : 'Nenhum mapa encontrado.';
    renderDestinationSelection();
  }
  $('#offline-settings [data-open-setting="hunt-destination"]').addEventListener('click', () => {
    chosenMap = savedMap;
    destination.elements.mode.value = savedMap ? 'travel' : 'current';
    search.value = '';
    favoritesOnly = false;
    favorites = new Set();
    try {
      const storedFavorites = JSON.parse(localStorage.getItem('sapd.favorite-maps'));
      if (Array.isArray(storedFavorites)) favorites = new Set(storedFavorites);
    } catch {}
    destinationFeedback.textContent = savedMap ? 'Destino salvo: ' + savedMap : '';
    renderDestinations();
  });
  destination.addEventListener('change', event => {
    if (event.target.name !== 'mode') return;
    destinationFeedback.textContent = '';
    renderDestinationSelection();
    if (event.target.value === 'travel') search.focus();
  });
  search.addEventListener('input', renderDestinations);
  favoritesButton.addEventListener('click', () => {
    favoritesOnly = !favoritesOnly;
    renderDestinations();
  });
  maps.addEventListener('click', event => {
    const button = event.target.closest('[data-destination-map]');
    if (!button) return;
    chosenMap = button.dataset.destinationMap;
    destinationFeedback.textContent = '';
    renderDestinationSelection();
  });
  editMapButton.addEventListener('click', () => {
    destinationDialog.close();
    void monsterControl.selectMap(chosenMap);
    $('#map-search').focus();
  });
  destination.addEventListener('submit', async event => {
    event.preventDefault();
    if (saveDestination.disabled) return;
    savingDestination = true;
    renderDestinationSelection();
    try {
      savedMap = await saveConfig('offline.huntDestination', {
        map: destination.elements.mode.value === 'travel' ? chosenMap : null,
      });
      destinationFeedback.textContent = savedMap ? 'Destino salvo: ' + savedMap : 'Salvo: caçar no mapa atual.';
    } catch (error) {
      destinationFeedback.textContent = error.message;
    } finally {
      savingDestination = false;
      renderDestinationSelection();
    }
  });
  $('.panel--strategy').setAttribute('aria-labelledby', 'offline-strategy-title');
  $('#map-canvas').hidden = true;
  $('#offline-terrain').hidden = false;
  const terrain = new TerrainMap($('#offline-terrain-canvas'), $('#offline-terrain-status'),
    args => send('offline.walkTo', args));
  $('.panel--map .legend').hidden = true;
  $('#offline-map-position').hidden = false;
  const mapRulesNotice = document.createElement('p');
  mapRulesNotice.className = 'muted';
  mapRulesNotice.textContent = 'Mapas sem regras salvas usam o ataque padrão.';
  $('#monster-panel .panel__head').after(mapRulesNotice);
  $('#mon-dirty').replaceChildren('Alterações não salvas em ', $('#mon-dirty-map'), '.');
  $('#agent-id').textContent = 'Ragnarok Offline';
  const uptime = $('#offline-uptime');
  uptime.hidden = false;
  const uptimeValue = uptime.querySelector('strong');
  const updateUptime = () => {
    uptimeValue.textContent = fmtDuration(performance.now());
  };
  updateUptime();
  const uptimeTimer = setInterval(updateUptime, 1000);
  addEventListener('pagehide', event => {
    if (!event.persisted) clearInterval(uptimeTimer);
  });
  $('#t-eps').textContent = '—';
  $('#t-fps').textContent = '—';
  $('#t-seq').textContent = '—';
  $('#offline-back').hidden = false;
  $('#ch-email').textContent = 'Ragnarok Offline';
  $('#ch-email').removeAttribute('title');

  function render() {
    const online = session?.state === 'in_map';
    const canWalk = online && Array.isArray(session.position);
    const hunting = online && session.hunting;
    const huntStuck = hunting && session.huntStuck;
    const traveling = online && session.huntDestination;
    const selling = online && session.autoSelling;
    const teleportRecovery = ['waiting', 'recovering'].includes(session.emergencyStatus);
    const pendingHunt = Boolean(session.resumePending || (!online && session.hunting) || teleportRecovery);
    sellNowSubmit.disabled = !online || busy || selling || Boolean(traveling) || session.saleUncertain
      || session.characterDead || session.deathRecovering;
    status.textContent = online ? (session.deathRecovering ? 'RECUPERANDO APÓS MORTE' : session.characterDead ? 'PERSONAGEM MORTO' : session.emergencyStatus === 'failed' ? 'RECUPERAÇÃO INTERROMPIDA' : session.emergencyStatus === 'waiting' ? 'AGUARDANDO TELEPORTE' : session.emergencyStatus === 'recovering' ? 'RECUPERANDO HP' : session.saleUncertain ? 'VENDA INCERTA' : session.safetyReady === false ? 'F2 NÃO VERIFICADO' : selling ? 'AUTO VENDAS' : traveling ? 'EM DESLOCAMENTO' : pendingHunt ? 'CONFERINDO RETOMADA' : session.routeFailure ? 'ROTA PAUSADA' : huntStuck ? 'CAÇA TRAVADA' : hunting ? 'CAÇA ATIVA' : 'NO MAPA')
      : session?.state === 'closed' ? (session.recoverable && session.automaticRecovery
        ? 'AGUARDANDO CLIENTE' : 'SESSÃO ENCERRADA')
        : session?.state === 'reconnecting' ? 'RECONECTANDO'
        : session?.state === 'failed' ? 'FALHA NA CONEXÃO' : 'CONECTANDO';
    reconnect.hidden = !['closed', 'failed', 'reconnecting'].includes(session.state);
    reconnect.disabled = busy || session.state === 'reconnecting';
    $('#t-link').dataset.link = online ? 'connected' : 'down';
    $('#t-link').textContent = online ? 'OK' : 'INATIVA';
    $('#meta-state').textContent = status.textContent;
    $('#meta-reason').textContent = online ? (session.saleUncertain ? 'Confira o inventário e os zenys. Nenhuma nova venda será enviada.' : session.routeFailure ?? (session.safetyReady === false ? 'Configure a Asa de Mosca ou a habilidade Teleporte em F2.' : selling ? 'Venda e retorno em andamento' : traveling ? 'Destino: ' + traveling : huntStuck ? 'Sem progresso após duas tentativas de teleporte' : hunting ? 'Caça em execução' : 'Aguardando comando'))
      : session.message ?? 'Aguardando o cliente';
    $('#map-stats').textContent = online ? session.map : '—';
    terrain.update(online ? session.map : null, canWalk ? session.position : null, canWalk && !hunting && !traveling && !selling && !busy);
    $('#offline-map-position').textContent = canWalk ? `Posição no jogo · ${session.position.join(', ')}`
      : 'Aguardando a posição do personagem';
    if (online && session.character) lastCharacter = session.character;
    const stale = lastCharacter && (!online || Date.now() - lastCharacter.ts > 15000);
    characterPanel.update({ character: {
      name: profileName,
      ...lastCharacter,
      map: online ? session.map : undefined,
      x: canWalk ? session.position[0] : undefined,
      y: canWalk ? session.position[1] : undefined,
      email: stale ? `${profileLabel} · Dados desatualizados` : profileLabel,
      source: 'offline',
    } });
    const blockedStart = !hunting && !traveling && !selling && !pendingHunt && !session.deathRecovering
      && session.safetyReady === false && session.emergencyStatus !== 'failed';
    hunt.disabled = busy || blockedStart || session.saleUncertain || (!canWalk && !pendingHunt) || (session.characterDead && !session.deathRecovering);
    hunt.textContent = session.deathRecovering || teleportRecovery || session.emergencyStatus === 'failed' ? 'Encerrar recuperação' : selling ? 'Cancelar Auto Vendas' : traveling ? 'Cancelar deslocamento' : pendingHunt ? 'Cancelar retomada da caça' : hunting ? 'Parar caça' : 'Iniciar caça';
    const combat = online && combatStatus[session.combat?.state];
    feedback.textContent = actionError || (online ? [
      combat && (session.combat.damage ? `${combat} (${session.combat.damage})` : combat),
      movementStatus[session.movement?.state],
    ].filter(Boolean).join(' · ') : session?.message ?? (
      session?.state === 'closed' ? 'Se o jogo ainda estiver aberto, tente reconectar.' : 'Aguardando o aplicativo do jogo…'
    ));
  }

  async function refresh() {
    if (polling) return;
    polling = true;
    try {
      const [next, events] = await Promise.all([
        request('offline.status', { profileId }),
        request('offline.events', { profileId, after: lastEvent }),
      ]);
      session = next;
      pendingBanner.hidden = !next.settingsPending;
      eventConsole.ingest(events);
      if (events.length) lastEvent = events.at(-1).seq;
      render();
    } catch (error) {
      session = { state: 'failed', message: error.message };
      render();
    } finally {
      polling = false;
    }
  }

  async function send(command, args = {}) {
    if (busy) return 'Aguarde o comando em andamento.';
    busy = true;
    actionError = '';
    render();
    try {
      const result = await request(command, { profileId, ...args });
      if (command === 'offline.hunt') session = { ...session, huntDestination: null, autoSelling: false, ...result };
      if (command === 'offline.reconnect' && result.state === 'reconnecting') session = result;
      busy = false;
      render();
      await refresh();
    } catch (error) {
      busy = false;
      actionError = error.message;
      render();
      eventConsole.log('WARN', error.message, 'Torre');
      return error.message;
    }
  }

  hunt.addEventListener('click', () => send('offline.hunt', { enabled: !session.hunting && !session.huntDestination && !session.autoSelling && !session.deathRecovering && !session.resumePending && !['waiting', 'recovering', 'failed'].includes(session.emergencyStatus) }));
  reconnect.addEventListener('click', () => send('offline.reconnect'));
  function addPeriodicRule({ id = crypto.randomUUID(), slot = 0, intervalMs = 1500, enabled = true, target = 'none' } = {}) {
    const row = document.createElement('fieldset');
    row.dataset.ruleId = id;
    row.innerHTML = `
      <label class="hunt-toggle">
        <span class="hunt-toggle__label">Repetir este atalho</span>
        <span class="hunt-toggle__control">
          <input type="checkbox" role="switch" data-periodic-enabled />
          <span class="hunt-toggle__track" aria-hidden="true"></span>
          <span class="hunt-toggle__value" aria-hidden="true"><span>Desligado</span><span>Ligado</span></span>
        </span>
      </label>
      <label>Tecla no jogo <select data-periodic-slot>${Array.from({ length: 9 }, (_, n) =>
        `<option value="${n}">F${n + 1}</option>`).join('')}</select></label>
      <label>Alvo <select data-periodic-target>${skillTargetOptions}</select></label>
      <label>Intervalo (ms)
        <input data-periodic-interval type="number" min="1" max="2147483647" step="1" required />
      </label>
      <button class="link-btn" type="button">Remover atalho</button>`;
    row.querySelector('[data-periodic-enabled]').checked = enabled;
    row.querySelector('[data-periodic-slot]').value = slot;
    row.querySelector('[data-periodic-target]').value = target;
    row.querySelector('[data-periodic-interval]').value = intervalMs;
    row.querySelector('button').addEventListener('click', () => row.remove());
    periodicList.append(row);
  }
  periodicAdd.addEventListener('click', () => addPeriodicRule());
  periodic.addEventListener('submit', async event => {
    event.preventDefault();
    periodicSave.disabled = true;
    const rules = Array.from(periodicList.children, row => ({
      id: row.dataset.ruleId,
      slot: Number(row.querySelector('[data-periodic-slot]').value),
      target: row.querySelector('[data-periodic-target]').value,
      intervalMs: row.querySelector('[data-periodic-interval]').valueAsNumber,
      enabled: row.querySelector('[data-periodic-enabled]').checked,
    }));
    try {
      await saveConfig('offline.periodicShortcuts', { rules });
      periodicStatus.textContent = 'Atalhos salvos para este perfil.';
    } catch (error) {
      periodicStatus.textContent = error.message;
    } finally {
      periodicSave.disabled = false;
    }
  });
  sellNow.addEventListener('submit', async event => {
    event.preventDefault();
    if (sellNowSubmit.disabled) return;
    sellNowStatus.textContent = 'Iniciando venda…';
    sellNowStatus.textContent = await send('offline.sellNow')
      ?? 'Venda iniciada. Acompanhe a viagem, a venda e o retorno no Fluxo de Eventos.';
  });
  emptyShortcut.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = emptyShortcut.elements;
    emptyShortcutSubmit.disabled = true;
    emptyShortcutStatus.textContent = '';
    try {
      await saveConfig('offline.emptyShortcut', { rule: {
        enabled: fields.enabled.checked,
        slot: Number(fields.slot.value),
        confirm: fields.confirm.checked,
        delaySeconds: fields.delaySeconds.valueAsNumber,
      } });
      emptyShortcutStatus.textContent = 'Atalho salvo para este perfil.';
    } catch (error) {
      emptyShortcutStatus.textContent = error.message;
    } finally {
      emptyShortcutSubmit.disabled = false;
    }
  });
  recovery.addEventListener('submit', async event => {
    event.preventDefault();
    recoverySubmit.disabled = true;
    recoveryStatus.textContent = '';
    try {
      await saveConfig('offline.recovery', { rule: {
        automatic: recovery.elements.automatic.checked,
        resume_hunt: recovery.elements.resume.checked,
      } });
      recoveryStatus.textContent = 'Preferências salvas para este perfil.';
      render();
    } catch (error) {
      recoveryStatus.textContent = error.message;
    } finally {
      recoverySubmit.disabled = false;
    }
  });
  healing.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = healing.elements;
    healingSubmit.disabled = true;
    healingStatus.textContent = '';
    try {
      await saveConfig('offline.healing', { rule: {
        enabled: fields.enabled.checked,
        threshold: fields.threshold.valueAsNumber,
        slot: Number(fields.slot.value),
      } });
      healingStatus.textContent = 'Regra salva para este perfil.';
    } catch (error) {
      healingStatus.textContent = error.message;
    } finally {
      healingSubmit.disabled = false;
    }
  });
  render();
  void monsterControl.init();
  try {
    const profiles = await request('profiles.list');
    const profile = profiles.find(({ id }) => id === profileId);
    if (!profile) throw new Error('Perfil não encontrado. Volte à lista de perfis.');
    profileName = profile.selection.mode === 'name' ? profile.selection.character : `Slot ${profile.selection.character}`;
    profileLabel = `${profile.name} · Ragnarok Offline`;
    const [rule, connectionRule, shortcut, savedMapRules, periodicRules] = await Promise.all([
      request('offline.healing', { profileId }),
      request('offline.recovery', { profileId }),
      request('offline.emptyShortcut', { profileId }),
      request('offline.mapRules', { profileId }),
      request('offline.periodicShortcuts', { profileId }),
    ]);
    Promise.all([request('offline.huntDestination', { profileId }), request('world.listMaps')])
      .then(([map, maps]) => {
        savedMap = map;
        listedMaps = maps;
        mapsPending = false;
        destinationReady = true;
        if (destinationDialog.open) {
          chosenMap = map;
          destination.elements.mode.value = map ? 'travel' : 'current';
        }
        renderDestinations();
      })
      .catch(error => { destination.querySelector('[role="status"]').textContent = error.message; });
    request('offline.autoSale', { profileId }).then(rule => {
      showSavedHuntState('offline.autoSale', rule);
      sale.elements.enabled.checked = rule.enabled;
      sale.elements.threshold.value = rule.threshold;
      sale.elements.slot.value = rule.slot;
      updateSalePreview();
      saleSave.disabled = false;
    }).catch(error => { saleStatus.textContent = error.message; });
    request('offline.deathRecovery', { profileId }).then(rule => {
      showSavedHuntState('offline.deathRecovery', rule);
      death.elements.mode.value = rule.automatic ? 'resume' : 'stop';
      death.elements.minHp.value = rule.minHp;
      renderDeathFields();
      deathSubmit.disabled = false;
    }).catch(error => { deathStatus.textContent = error.message; });
    request('offline.strategies', { profileId }).then(rules => strategies.load(rules))
      .catch(error => log('WARN', error.message, 'estratégia'));
    periodicRules.forEach(addPeriodicRule);
    showSavedHuntState('offline.periodicShortcuts', periodicRules);
    showSavedHuntState('offline.emptyShortcut', shortcut);
    showSavedHuntState('offline.recovery', connectionRule);
    showSavedHuntState('offline.healing', rule);
    periodicAdd.disabled = false;
    periodicSave.disabled = false;
    mapRules = { ...mapRules, ...savedMapRules };
    monsterControl.update({ monsterRules: mapRules });
    emptyShortcut.elements.enabled.checked = shortcut.enabled;
    emptyShortcut.elements.slot.value = shortcut.slot;
    emptyShortcut.elements.confirm.checked = shortcut.confirm;
    emptyShortcut.elements.delaySeconds.value = shortcut.delaySeconds ?? 3;
    emptyShortcutSubmit.disabled = false;
    recovery.elements.automatic.checked = connectionRule.automatic;
    recovery.elements.resume.checked = connectionRule.resume_hunt;
    recoverySubmit.disabled = false;
    healing.elements.enabled.checked = rule.enabled;
    healing.elements.threshold.value = rule.threshold;
    healing.elements.slot.value = rule.slot;
    healingSubmit.disabled = false;
    await refresh();
    const timer = setInterval(refresh, 1500);
    addEventListener('pagehide', () => clearInterval(timer), { once: true });
  } catch (error) {
    session = { state: 'failed', message: error.message };
    render();
  }
}
