const GAME_ORIGIN = 'http://127.0.0.1:13338';
const TOWER = 'http://127.0.0.1:5174/core/offline';

export default function init(_parameters, api) {
  if (location.origin !== GAME_ORIGIN || !api.screens?.supported?.()) return;
  const ticket = new URLSearchParams(location.hash.slice(1)).get('torre');
  if (/^[a-f0-9]{64}$/.test(ticket ?? '')) {
    history.replaceState(null, '', location.pathname + location.search);
    return connect(ticket, api);
  }
  if (!window.__ELECTRON__?.core) return;

  let busy = false;
  let active = true;
  async function findLaunch() {
    if (!active || busy || api.snapshot().player) return;
    busy = true;
    try {
      const response = await fetch(TOWER, {
        method: 'POST',
        body: JSON.stringify({ event: 'desktop' }),
        credentials: 'omit',
        signal: AbortSignal.timeout(2000),
      });
      if (!active || response.status !== 200) return;
      const { ticket } = await response.json();
      if (!active || !/^[a-f0-9]{64}$/.test(ticket)) return;
      active = false;
      clearInterval(timer);
      api.cleanup(connect(ticket, api));
    } catch {
      // The app can start before the Tower.
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(findLaunch, 1000);
  findLaunch();
  return () => {
    active = false;
    clearInterval(timer);
  };
}

function connect(ticket, api) {
  const exchange = (event, details = {}) => fetch(TOWER, {
    method: 'POST',
    body: JSON.stringify({ ticket, event, ...details }),
    credentials: 'omit',
    keepalive: event === 'closed',
    signal: AbortSignal.timeout(4000),
  });
  const report = (event, details) => exchange(event, details).catch(() => {});
  const remove = [];
  const release = () => remove.splice(0).forEach(unhook => unhook());
  let submitted = false;
  let playing = false;
  let stopped = false;
  let heartbeat;
  let polling = false;
  let requestHuntPoll;
  let profileId;
  let readingCharacter = false;
  let nextCharacterRead = 0;
  const movement = api.movement.register('torre', () => {});
  const position = () => api.snapshot().player?.position?.map(Math.floor);
  const route = [[1, 0], [0, 1], [-1, 0], [0, 1], [1, 0], [0, -1], [-1, 0], [0, -1]];
  let leg = 0;
  let patrolOrigin = null;
  let patrolWalk = null;
  let fighting = null;
  let strategyRun = null;
  const pickupSupported = api.groundItems?.supported() === true;
  const pendingDrops = [];
  let withoutMonsterSince = null;
  let nextEmptyShortcut = 0;
  let teleportUntil = 0;
  let routeTeleportUntil = 0;
  let emptyCheckRunning = false;
  let huntActive = false;
  let huntProgress;
  const huntIdleMs = 15000;
  const stalledRetryMs = 30000;
  let lastHuntWarning = '';
  let portalEscape = null;
  // The target query can make the character chase monsters up to 12 cells away.
  const portalClearance = 14;
  const portalDirections = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const periodicShortcuts = new Map();
  let periodicTimer;
  let periodicExpires = 0;
  let nextPeriodicDispatch = 0;
  let nextHealAt = 0;
  let healAttempt = null;
  let healFailures = 0;
  let emergencySlot;
  let emergencyEvidence;
  let lastIncomingDamage = -Infinity;
  let healingRule = null;
  let pendingSaleResult = null;
  let healingTimer;
  let logQueue = Promise.resolve();
  const log = (source, message, severity = 'INFO') => {
    logQueue = logQueue.then(() => report('log', { source, message, severity }));
  };
  function warnHunt(message) {
    if (lastHuntWarning !== message) log('caça', message, 'WARN');
    lastHuntWarning = message;
  }

  async function readCharacter() {
    if (readingCharacter || performance.now() < nextCharacterRead) return;
    readingCharacter = true;
    nextCharacterRead = performance.now() + 4000;
    try {
      const reply = await api.server.request('torrechar', 'stats');
      const [name, className, ...fields] = reply.split('|');
      const values = fields.slice(0, 15);
      const [saveMap, wingStock, cards] = fields.slice(15);
      const numbers = values.map(Number);
      if (!name || !className || values.length !== 15 ||
          values.some((value, index) => value === '' || !Number.isFinite(numbers[index]) || numbers[index] < 0)) return;
      const [baseLevel, jobLevel, baseExp, nextBaseExp, jobExp, nextJobExp, weight, weightMax,
        items, itemUnits, zeny, hp, hpMax, sp, spMax] = numbers;
      if (!stopped) emergencyEvidence = {
        saveMap: saveMap?.replace(/\.gat$/, ''),
        stock: Number(wingStock),
        expires: performance.now() + 10000,
      };
      if (!stopped) await report('character', { character: {
        name, className, baseLevel, jobLevel, baseExp: nextBaseExp ? baseExp / nextBaseExp : null,
        jobExp: nextJobExp ? jobExp / nextJobExp : null, weight: weight / 10,
        weightMax: weightMax / 10, items, itemUnits, zeny, hp, hpMax, sp, spMax,
        saleInventory: api.navigation?.eligibleSaleItems?.() ?? [],
        protectedCards: cards?.split(',').filter(Boolean).map(Number),
      } });
    } catch {
      // Keep the last confirmed values and retry on a later heartbeat.
    } finally {
      readingCharacter = false;
    }
  }

  function heal(rule) {
    const { player } = api.snapshot();
    if (!rule?.enabled || !player || player.hp <= 0 || player.maxHp <= 0) return;
    const now = performance.now();
    if (player.hp * 100 >= player.maxHp * rule.threshold) {
      healAttempt = null;
      healFailures = 0;
      return;
    }
    if (healAttempt) {
      if (player.hp - healAttempt.hp >= Math.max(1, Math.ceil(player.maxHp * 0.02))) {
        log('cura', `HP subiu de ${healAttempt.hp} para ${player.hp} após ${healAttempt.key}.`);
        healAttempt = null;
        healFailures = 0;
      } else if (now >= healAttempt.deadline) {
        healFailures++;
        log('cura', healFailures === 3
          ? `Cura por ${healAttempt.key} pausada: três tentativas sem recuperação suficiente.`
          : `O jogo não informou recuperação suficiente após ${healAttempt.key}.`, 'WARN');
        healAttempt = null;
      } else return;
    }
    if (healFailures >= 3 || now < nextHealAt) return;
    nextHealAt = now + 1000;
    const key = `F${rule.slot + 1}`;
    if (api.actions.perform('shortcut', { index: rule.slot })) {
      healAttempt ??= { hp: player.hp, key, deadline: now + 3000 };
      log('cura', `Acionou ${key} com HP ${player.hp}/${player.maxHp}.`);
    } else {
      healFailures++;
      log('cura', healFailures === 3
        ? `Cura por ${key} pausada: o cliente recusou três tentativas.`
        : `O cliente não conseguiu acionar ${key}.`, 'WARN');
    }
  }

  function stopHunt() {
    if (huntActive) api.server.command('@torrestop');
    huntActive = false;
    strategyRun = null;
    huntProgress = null;
    portalEscape = null;
    patrolWalk = null;
    patrolOrigin = null;
    clearTimeout(periodicTimer);
    periodicShortcuts.clear();
    pendingDrops.length = 0;
  }

  function schedulePeriodic() {
    clearTimeout(periodicTimer);
    if (stopped || !huntActive || !periodicShortcuts.size) return;
    const due = [...periodicShortcuts.values()].reduce((next, rule) => rule.due < next.due ? rule : next);
    const dispatchAt = Math.max(due.due, nextPeriodicDispatch);
    periodicTimer = setTimeout(() => {
      const now = performance.now();
      if (!huntActive || stopped || now >= periodicExpires) {
        periodicShortcuts.clear();
        return;
      }
      if (api.input.state().canMove) {
        const target = fighting?.id ?? api.snapshot().target?.id;
        if (due.target === 'enemy' && !target) {
          due.due = now + 200;
          schedulePeriodic();
          return;
        }
        useHuntShortcut(due, target);
        due.due = now + due.intervalMs;
        nextPeriodicDispatch = now + 25;
      } else {
        nextPeriodicDispatch = now + 100;
      }
      schedulePeriodic();
    }, Math.max(1, Math.min(dispatchAt, periodicExpires) - performance.now()));
  }

  function updatePeriodic(rules) {
    const now = performance.now();
    periodicExpires = now + 5000;
    const enabled = new Set();
    for (const rule of rules) {
      if (!rule.enabled) continue;
      enabled.add(rule.id);
      const current = periodicShortcuts.get(rule.id);
      if (current?.slot !== rule.slot || current?.intervalMs !== rule.intervalMs || current?.target !== rule.target) {
        periodicShortcuts.set(rule.id, { ...rule, due: now + rule.intervalMs });
      }
    }
    for (const id of periodicShortcuts.keys()) {
      if (!enabled.has(id)) periodicShortcuts.delete(id);
    }
    schedulePeriodic();
  }

  const watchedChats = new WeakSet();
  function observeChat({ name, root }) {
    if (!/^ChatBox/i.test(name) || !root || watchedChats.has(root)) return;
    watchedChats.add(root);
    const observer = new MutationObserver(records => {
      const collections = new Map();
      for (const record of records) {
        for (const node of record.addedNodes) {
          const text = node.textContent?.trim() ?? '';
          const item = /^You got (.+) \((\d+)\)\.$/.exec(text);
          if (item) {
            const copies = collections.get(text) ?? new Map();
            copies.set(record.target, (copies.get(record.target) ?? 0) + 1);
            collections.set(text, copies);
          }
          if (huntActive && /^(?:Your inventory is full\.?|You cannot carry any more items\.?|You are overweight\.?)$/i.test(text)) {
            log('coleta', text, 'WARN');
          }
        }
      }
      // The game mirrors each inventory message into multiple chat tabs.
      for (const [text, copies] of collections) {
        const [, name, amount] = /^You got (.+) \((\d+)\)\.$/.exec(text);
        for (let i = 0; i < Math.max(...copies.values()); i++) {
          log('coleta', `Pegou ${name} ×${amount}.`);
        }
      }
      if (collections.size && huntActive) requestHuntPoll?.();
    });
    observer.observe(root, { childList: true, subtree: true });
    api.cleanup(() => observer.disconnect());
  }
  api.components.current().forEach(observeChat);
  api.on('ui:append', observeChat, { replay: false });
  api.on('server:event', ({ command, text }) => {
    if (command === 'torre_kill') {
      log('derrota', `Derrotou ${text}.`);
      if (huntActive) {
        if (fighting) fighting.retryAt = 0;
        strategyRun = null;
        requestHuntPoll?.();
      }
    }
    if (command === 'torre_drop') log('drop', text);
    if (command === 'torre_pickup' && pickupSupported && huntActive && fighting?.position) {
      const [mob, item] = text.split(',').map(Number);
      if (mob === fighting.type && (fighting.loot?.[item] ?? fighting.loot == null)) {
        const now = performance.now();
        pendingDrops.push({ item, position: fighting.position, seenAfter: now - 800, expires: now + 4000 });
      }
    }
  }, { replay: false });

  async function walk(vector, manual = true) {
    const before = position();
    let moved = false;
    try {
      if (movement.begin(...vector)) {
        await new Promise(resolve => setTimeout(resolve, 750));
        movement.end();
        const after = position();
        moved = !!before && !!after && before.some((value, index) => value !== after[index]);
      }
    } finally {
      movement.end();
      if (manual) await report('walkResult', { moved });
    }
    return moved;
  }

  function attackNearest() {
    try {
      return api.actions.attackNearest?.() === true;
    } catch (error) {
      console.warn('Torre: ação de ataque recusada pelo cliente.', error);
      return false;
    }
  }

  function confirmTeleport(duringEmergency = false) {
    if (!teleportUntil || performance.now() > teleportUntil || (!huntActive && !duringEmergency)) return;
    const menu = api.components.current().find(({ name }) => name === 'NpcMenu')?.root;
    const rows = [...(menu?.querySelectorAll('.content [data-index]') ?? [])];
    const first = rows[0];
    const random = /^(?:random(?: (?:warp|teleport|location))?|aleat[oó]ri[oa])$/i;
    const cancel = /^(?:cancel|cancelar)$/i;
    const label = row => row?.textContent?.trim() ?? '';
    const ok = menu?.querySelector('.btn.ok');
    if (!ok || !random.test(label(first)) || !cancel.test(label(rows.at(-1)))) return;
    const selected = rows.find(row => row.classList.contains('selected'));
    if (selected && selected !== first) return;
    teleportUntil = 0;
    ok.click();
    log('caça', 'Confirmou o destino aleatório do Teleporte.');
  }

  function localTeleport(slot, confirm, reason) {
    const now = performance.now();
    if (now < nextEmptyShortcut || !api.input.state().canMove) return false;
    nextEmptyShortcut = now + 5000;
    if (!api.actions.perform('shortcut:local-teleport', { index: slot, confirm })) {
      log('caça', `F${slot + 1} não acionou um teleporte no mesmo mapa.`, 'WARN');
      return false;
    }
    if (confirm) teleportUntil = now + 4000;
    log('caça', `Acionou F${slot + 1}: ${reason}.`);
    return true;
  }

  async function tryEmptyShortcut(rule) {
    if (!rule?.enabled || emptyCheckRunning) return false;
    emptyCheckRunning = true;
    try {
      if (stopped || !huntActive || !api.input.state().canMove) {
        withoutMonsterSince = null;
        return false;
      }
      const now = performance.now();
      withoutMonsterSince ??= now;
      if (now < nextEmptyShortcut || now - withoutMonsterSince < (rule.delaySeconds ?? 3) * 1000) return false;
      if (!localTeleport(rule.slot, rule.confirm === true, 'sem conseguir atacar um alvo')) return false;
      withoutMonsterSince = null;
      return true;
    } catch {
      withoutMonsterSince = null;
      return false;
    } finally {
      emptyCheckRunning = false;
    }
  }

  const targetNames = { none: 'Sem alvo', self: 'Em mim', enemy: 'No inimigo atual' };
  const shortcutLogTimes = new Map();
  function useHuntShortcut(rule, gid) {
    const target = rule.target ?? 'none';
    const accepted = rule.target == null
      ? api.actions.perform('shortcut', { index: rule.slot })
      : api.actions.perform('shortcut:target', { index: rule.slot, target, gid });
    const key = `${rule.slot}:${target}`;
    const now = performance.now();
    if (accepted && rule.target != null && now - (shortcutLogTimes.get(key) ?? -Infinity) >= 2000) {
      shortcutLogTimes.set(key, now);
      log('caça', `Acionou F${rule.slot + 1} · ${targetNames[target]}.`);
    }
    return accepted;
  }

  async function runStrategy(target) {
    const { strategy, loot } = target.rule;
    if (!strategyRun || strategyRun.id !== target.id) {
      strategyRun = { id: target.id, step: 0, count: 0, failures: 0, retryAt: 0 };
    }
    const run = strategyRun;
    if (performance.now() < run.retryAt) return true;
    const step = strategy?.steps?.[run.step];
    if (!step) {
      strategyRun = null;
      return false;
    }
    const accepted = step.type === 'attack'
      ? (await api.server.request('torreattack', String(target.id), { timeout: 2000 })).trim() === '1'
      : useHuntShortcut(step, target.id);
    if (!accepted) {
      if (++run.failures === 3) {
        log('caça', `A estratégia ${strategy.name} não conseguiu executar a etapa ${run.step + 1}. Tentará novamente em 8 segundos.`, 'WARN');
        run.failures = 0;
        run.retryAt = performance.now() + 8000;
        return false;
      }
      return true;
    }
    run.failures = 0;
    fighting = { id: target.id, type: target.type, position: target.position, loot };
    if (++run.count >= step.repeat) {
      run.count = 0;
      run.step++;
      if (run.step === strategy.steps.length) {
        run.step = 0;
        run.retryAt = performance.now() + 2000;
      }
    }
    return true;
  }
  let warnedPickup = false;

  function pickPendingDrop() {
    const now = performance.now();
    while (pendingDrops.length) {
      const drop = pendingDrops[0];
      if (now >= drop.expires) {
        pendingDrops.shift();
        continue;
      }
      const matches = api.groundItems.nearby().filter(item => item.itemId === drop.item
        && item.seenAt >= drop.seenAfter
        && Math.hypot(item.position[0] - drop.position[0], item.position[1] - drop.position[1]) <= 4);
      if (drop.inFlight) {
        if (!matches.some(item => item.id === drop.inFlight)) {
          pendingDrops.shift();
          continue;
        }
      } else if (matches.length === 1 && api.groundItems.pick(matches[0].id)) {
        drop.inFlight = matches[0].id;
      } else if (matches.length > 1) {
        pendingDrops.shift();
        log('coleta', 'Há mais de um drop compatível no chão. A Torre deixou os itens no lugar.', 'WARN');
      }
      return true;
    }
    return false;
  }

  async function huntTarget(map) {
    const mapSession = requestHuntPoll;
    const targets = await api.server.request('torretargets', 'nearby', { timeout: 2000 });
    if (stopped || !huntActive || mapSession !== requestHuntPoll || !api.input.state().canMove) return { handled: true };
    const response = await exchange('huntTargets', {
      map, targets,
      current: performance.now() < fighting?.retryAt ? fighting.id : undefined,
      strategyTarget: strategyRun?.id,
    });
    if (response.status === 409) return { handled: true };
    if (!response.ok) throw new Error('O Core não retornou uma decisão de caça.');
    const { target } = await response.json();
    if (stopped || !huntActive || mapSession !== requestHuntPoll || !api.input.state().canMove) return { handled: true };
    if (target?.action === 'hold') {
      if (fighting?.id === target.id) fighting.position = target.position;
      return { handled: true };
    }
    if (target?.action !== 'strategy' || strategyRun?.id !== target.id) strategyRun = null;
    if (!target) return { handled: false };
    if (target.action === 'strategy') {
      return { handled: await runStrategy(target) };
    }
    if (!pickupSupported && !warnedPickup) {
      log('coleta', 'Este cliente ainda não expõe a coleta por item. Os drops ficam no chão.', 'WARN');
      warnedPickup = true;
    }
    const accepted = await api.server.request('torreattack', String(target.id), { timeout: 2000 });
    if (accepted.trim() === '1') {
      fighting = { id: target.id, type: target.type, position: target.position, loot: target.rule?.loot,
        retryAt: performance.now() + 4000 };
    }
    return { handled: accepted.trim() === '1' };
  }

  function avoidPortals(areas) {
    const player = position();
    if (!player || !areas.length) return false;
    const clearance = ([x, y]) => Math.min(...areas.map(([px, py, rx, ry]) =>
      Math.max(Math.abs(x - px) - rx, Math.abs(y - py) - ry)));
    const current = clearance(player);
    if (current > portalClearance) {
      portalEscape = null;
      return false;
    }
    if (!portalEscape) {
      api.server.command('@torrestop');
      fighting = null;
      withoutMonsterSince = null;
      portalEscape = { cell: '', at: performance.now() };
    }
    const cell = player.join(',');
    const now = performance.now();
    if (portalEscape.destination && portalEscape.cell !== cell) {
      portalEscape.cell = cell;
      portalEscape.at = now;
    }
    if (portalEscape.destination && now - portalEscape.at < 1500) return true;
    if (portalEscape.destination) {
      localTeleport(1, true, 'sem avanço ao se afastar do portal');
      return true;
    }
    const exits = [16, 12, 8].flatMap(distance => portalDirections
      .map(([dx, dy]) => [player[0] + dx * distance, player[1] + dy * distance]))
      .map(next => ({ next, distance: clearance(next) }))
      .filter(({ distance }) => distance > current + 3)
      .sort((a, b) => b.distance - a.distance);
    for (const { next } of exits) {
      if (api.navigation?.walkTo(...next, 0, paddedPortals(areas))) {
        portalEscape = { cell, at: now, destination: next };
        return true;
      }
    }
    localTeleport(1, true, 'sem trajeto para se afastar do portal');
    return true;
  }

  function paddedPortals(areas) {
    return areas.map(([x, y, rx, ry]) => [x, y, rx + 2, ry + 2]);
  }

  async function hunt(rule, map, portalAreas) {
    const { input } = api.snapshot();
    if (!input?.canMove) {
      warnHunt('Caça aguardando o cliente liberar o movimento do personagem.');
      return;
    }
    const now = performance.now();
    if (teleportUntil > now) return;
    if (avoidPortals(portalAreas)) return;
    if (pickupSupported && pickPendingDrop()) return;
    let decision;
    try {
      decision = await huntTarget(map);
    } catch {
      warnHunt('Caça aguardando a lista de monstros ou a decisão da Torre.');
      return;
    }
    if (decision.handled) {
      patrolWalk = null;
      withoutMonsterSince = null;
      lastHuntWarning = '';
      return;
    }
    fighting = null;
    if (await tryEmptyShortcut(rule) || stopped || !huntActive) return;
    const cell = position();
    if (api.navigation?.walkTo) {
      const previousCell = cell && patrolOrigin
        && cell.some((value, index) => value !== patrolOrigin[index]) ? patrolOrigin : null;
      if (previousCell) {
        log('mapa', `Andou para (${cell.join(', ')}) procurando monstros.`);
        if (patrolWalk) patrolWalk.deadline = now + 1500;
      } else if (patrolWalk) {
        if (performance.now() < patrolWalk.deadline) return;
        localTeleport(1, true, 'patrulha sem avançar');
        patrolWalk = null;
        return;
      }
      patrolOrigin = cell;
      if (patrolWalk && cell && patrolWalk.destination.some((value, index) => value !== cell[index])) return;
      // Ask the client for a reachable destination before trying to walk into a wall.
      const direction = portalDirections.findIndex(([dx, dy]) => dx === route[leg][0] && dy === route[leg][1]);
      const destination = findHuntWalk(cell, portalAreas, [12, 8, 6], direction, previousCell, null, paddedPortals(portalAreas));
      if (destination) patrolWalk = { destination, deadline: now + 1500 };
      else localTeleport(1, true, 'nenhum destino transitável para a patrulha');
      leg = (leg + 1) % route.length;
      return;
    }
    localTeleport(1, true, 'caminhada de patrulha indisponível');
  }

  function findHuntWalk(cell, portalAreas, distances, directionOffset, previousCell, blocked, avoid = []) {
    if (!cell) return null;
    const [x, y] = cell;
    for (const distance of distances) {
      for (let index = 0; index < portalDirections.length; index++) {
        const [dx, dy] = portalDirections[(index + directionOffset) % portalDirections.length];
        const next = [x + dx * distance, y + dy * distance];
        if (blocked?.has(next.join(','))) continue;
        if (previousCell && Math.max(Math.abs(next[0] - previousCell[0]), Math.abs(next[1] - previousCell[1])) <= 4) continue;
        const nearPortal = portalAreas.some(([px, py, rx, ry]) => {
          const clearance = ([cx, cy]) => Math.max(Math.abs(cx - px) - rx, Math.abs(cy - py) - ry);
          if (clearance(next) <= 4) return true;
          if (clearance(cell) <= 4 && (x - px) * dx + (y - py) * dy >= 0) return false;
          return px >= Math.min(x, next[0]) - rx - 4 && px <= Math.max(x, next[0]) + rx + 4
            && py >= Math.min(y, next[1]) - ry - 4 && py <= Math.max(y, next[1]) + ry + 4;
        });
        if (!nearPortal && api.navigation?.walkTo(...next, 0, avoid)) return next;
      }
    }
    return null;
  }

  function leavePortalArea(cell, area, portalAreas, skipped) {
    const [px, py, rx, ry] = area;
    const exits = [[px - rx - 1, cell[1]], [px + rx + 1, cell[1]],
      [cell[0], py - ry - 1], [cell[0], py + ry + 1]];
    exits.sort((a, b) => Math.abs(cell[0] - a[0]) + Math.abs(cell[1] - a[1])
      - Math.abs(cell[0] - b[0]) - Math.abs(cell[1] - b[1]));
    return exits.find(next => !skipped.has(next.join(',')) && !portalAreas.some(([x, y, xRange, yRange]) =>
      Math.abs(next[0] - x) <= xRange && Math.abs(next[1] - y) <= yRange
    ) && api.navigation?.walkTo(...next));
  }

  function routeWalker(map) {
    let progress;
    return async function advance(command) {
      const target = command.routePortal;
      const cell = position();
      if (!Array.isArray(target) || command.walk || command.attack || !cell) {
        progress = null;
        return;
      }
      const range = command.routeRange ?? 0;
      const key = [...target, range].join(',');
      const now = performance.now();
      if (now < routeTeleportUntil) return;
      const distance = Math.max(Math.abs(cell[0] - target[0]), Math.abs(cell[1] - target[1]));
      if (progress?.key !== key) {
        progress = { key, distance, at: now, attempts: 0, visited: new Set(), waypoints: new Set() };
      }
      const state = progress;
      const cellKey = cell.join(',');
      state.visited.add(cellKey);
      if (distance < state.distance || state.visited.size >= 10) {
        state.distance = Math.min(state.distance, distance);
        state.at = now;
        state.attempts = 0;
        state.visited.clear();
        state.waypoints.clear();
      }
      if (state.detour && (now >= state.detour.until || cellKey === state.detour.cell)) state.detour = null;
      const canMove = api.input.state().canMove;
      if (now - state.at >= (state.attempts ? 8000 : 10000)) {
        if (state.attempts >= 2) {
          await report('routeStalled', {
            map, position: cell, portal: target,
            reason: !canMove ? 'input_blocked' : distance <= range ? 'no_crossing'
              : state.accepted ? 'no_progress' : 'unreachable',
          });
          return;
        }
        state.attempts++;
        state.at = now;
        if (!/^prontera(?:\.gat)?$/.test(map)) {
          if (canMove && localTeleport(1, true, 'sem avanço na rota')) {
            routeTeleportUntil = now + 4500;
          }
          await report('routeRetry', { map, position: cell, attempt: state.attempts });
          return;
        }
        const areas = command.portalAreas ?? [];
        const portal = range === 0 && areas.find(([x, y, rx, ry]) =>
          x === target[0] && y === target[1] && Math.abs(cell[0] - x) <= rx && Math.abs(cell[1] - y) <= ry);
        const point = canMove && (portal
          ? leavePortalArea(cell, portal, areas, state.waypoints)
          : findHuntWalk(cell, areas, [6, 3], state.attempts === 1 ? 0 : 2, null, state.waypoints));
        if (point) {
          const waypoint = point.join(',');
          state.waypoints.add(waypoint);
          state.detour = { cell: waypoint, until: now + 3000 };
        }
        await report('routeRetry', { map, position: cell, attempt: state.attempts });
        if (point) return;
      }
      if (canMove && !state.detour) {
        state.accepted = api.navigation?.walkTo(...target, range) === true;
      }
    };
  }

  function recoverStalledHunt() {
    const cell = position();
    if (!cell) return false;
    const now = performance.now();
    huntProgress ??= { origin: cell, at: now, attempts: 0, waitingUntil: 0, stuck: false };
    const progress = huntProgress;
    if (cell.some((value, index) => Math.abs(value - progress.origin[index]) >= 8)) {
      progress.origin = cell;
      progress.at = now;
      progress.attempts = 0;
      progress.waitingUntil = 0;
      progress.stuck = false;
    }
    if (progress.stuck) {
      if (now < progress.retryAt) return true;
      progress.attempts = 0;
      progress.stuck = false;
      log('caça', 'Tentando retomar a caça após a pausa de recuperação.');
    }
    if (now < progress.waitingUntil) return true;
    if (now - progress.at < huntIdleMs) return false;
    if (progress.attempts >= 2) {
      progress.stuck = true;
      progress.retryAt = now + stalledRetryMs;
      clearTimeout(periodicTimer);
      log('caça', 'Caça travada: sem avanço após duas tentativas de teleporte.', 'WARN');
      return true;
    }
    progress.attempts++;
    progress.waitingUntil = now + 5000;
    fighting = null;
    pendingDrops.length = 0;
    withoutMonsterSince = null;
    api.server.command('@torrestop');
    localTeleport(1, true, `caça sem progresso, tentativa ${progress.attempts}/2`);
    return true;
  }
  const fail = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    setTimeout(release, 0);
    report('failed');
  };
  const timeout = setTimeout(fail, 120000);
  const profile = exchange('claim').then(async response => {
    if (!response.ok) return null;
    const data = await response.json();
    profileId = data.profileId;
    return data;
  })
    .catch(() => null);

  remove.push(api.screens.replace('login', {
    async show(view) {
      if (submitted) return fail();
      submitted = true;
      view.root.textContent = 'Entrando pelo perfil da Torre…';
      const data = await profile;
      if (!data || stopped) return fail();
      try {
        view.login(data.login, data.password, { saveId: false });
      } catch {
        fail();
      } finally {
        delete data.password;
      }
    },
    update() {},
  }));

  function choose(view) {
    if (playing || stopped) return;
    view.root.textContent = 'Selecionando personagem…';
    if (!view.enabled) return;
    profile.then(data => {
      if (!data || playing || stopped) return;
      const { mode, character } = data.selection;
      const selected = view.characters.find(entry => mode === 'slot'
        ? entry.slot === character - 1 : entry.name.toLowerCase() === character.toLowerCase());
      if (!selected || selected.deletePending) return;
      playing = true;
      try { view.play(selected.slot); } catch { fail(); }
    });
  }
  remove.push(api.screens.replace('charSelect', { show: choose, update: choose }));

  api.on('map:enter', ({ name }) => {
    if (!playing || stopped) return;
    clearTimeout(timeout);
    release();
    clearInterval(heartbeat);
    requestHuntPoll?.cancel();
    clearInterval(healingTimer);
    clearTimeout(periodicTimer);
    periodicShortcuts.clear();
    healingRule = null;
    healAttempt = null;
    fighting = null;
    strategyRun = null;
    pendingDrops.length = 0;
    withoutMonsterSince = null;
    teleportUntil = 0;
    routeTeleportUntil = 0;
    leg = 0;
    patrolOrigin = null;
    patrolWalk = null;
    portalEscape = null;
    huntProgress = null;
    let wakeTimer;
    let wakePending = false;
    function queueHuntPoll() {
      wakePending = true;
      if (polling || wakeTimer) return;
      // Drop and kill messages arrive separately. Collect them before choosing another target.
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        if (requestHuntPoll === queueHuntPoll && huntActive && !stopped) void poll();
      }, 60);
    }
    queueHuntPoll.cancel = () => clearTimeout(wakeTimer);
    requestHuntPoll = queueHuntPoll;
    let savePointRequested = false;
    const advanceRoute = routeWalker(name);
    async function poll() {
      if (polling || stopped || requestHuntPoll !== queueHuntPoll) return;
      polling = true;
      wakePending = false;
      try {
        const { player } = api.snapshot();
        const emergency = emergencyEvidence?.expires > performance.now()
          && Number.isInteger(emergencySlot)
          && api.actions.perform('shortcut:verify-emergency', { index: emergencySlot })
          ? { slot: emergencySlot, saveMap: emergencyEvidence.saveMap, stock: emergencyEvidence.stock }
          : undefined;
        const localTeleportReady = api.actions.perform('shortcut:verify-local-teleport', { index: 1, confirm: true }) === true;
        const response = await exchange('map', {
          profileId, map: name, position: position(), huntStuck: huntProgress?.stuck === true,
          hp: player?.maxHp > 0 ? player.hp : undefined, maxHp: player?.maxHp,
          emergency, localTeleportReady, underAttack: performance.now() - lastIncomingDamage < 3000, healingFailed: healFailures >= 3,
        });
        if (requestHuntPoll !== queueHuntPoll) return;
        if (!response.ok || stopped) {
          healingRule = null;
          stopHunt();
          teleportUntil = 0;
          return;
        }
        const command = await response.json();
        emergencySlot = command.emergencySlot;
        if (pendingSaleResult) {
          const receipt = pendingSaleResult;
          const result = await report('autoSaleResult', receipt);
          if (result && (result.ok || result.status === 409) && pendingSaleResult === receipt) {
            pendingSaleResult = null;
          }
        }
        if (command.hunt === true) {
          huntActive = true;
          if (!huntProgress?.stuck) updatePeriodic(command.periodicShortcuts ?? []);
        } else stopHunt();
        if (Number.isInteger(command.emergencyTeleport)) {
          const dispatched = api.actions.perform('shortcut:local-teleport', {
            index: command.emergencyTeleport, confirm: command.emergencyConfirm === true,
          }) === true;
          if (dispatched && command.emergencyConfirm) teleportUntil = performance.now() + 4000;
          await report('emergencyResult', { map: name, dispatched });
        }
        if (!command.returnToSavePoint) savePointRequested = false;
        if (command.returnToSavePoint && !savePointRequested) {
          const escape = api.components.current().find(({ name }) => name === 'Escape');
          const button = escape?.root?.querySelector('.savepoint');
          if (button && button.getClientRects().length) {
            savePointRequested = true;
            button.click();
          }
        }
        if (Number.isInteger(command.townShortcut)) {
          const slot = command.townShortcut;
          if (!api.actions.perform('shortcut', { index: slot })) {
            log('rotina', `O cliente não conseguiu acionar F${slot + 1}.`, 'WARN');
          }
        }
        await advanceRoute(command);
        if (Array.isArray(command.autoSale?.items)) {
          let result;
          try {
            result = await api.navigation?.sellAt?.(58, 182, command.autoSale.items);
          } catch {
            result = null;
          }
          if (!stopped) pendingSaleResult = {
            saleId: command.autoSale.id, count: result?.ok ? result.count : 0,
            reason: result?.reason,
          };
        }
        if (command.talkToFlorist && !api.navigation?.talkAt(58, 182)) {
          log('rotina', 'O cliente não conseguiu abrir a loja da Florista Mel.', 'WARN');
        }
        const routeTeleport = performance.now() < routeTeleportUntil && Array.isArray(command.routePortal);
        if (!command.emergencyConfirm && !routeTeleport && (!huntActive || !command.emptyShortcut?.confirm)) teleportUntil = 0;
        confirmTeleport(command.emergencyConfirm === true || routeTeleport);
        void readCharacter();
        healingRule = command.healing;
        heal(healingRule);
        if (command.walk) await walk(command.walk);
        if (Array.isArray(command.walkTo) && !huntActive
            && !api.navigation?.walkTo(...command.walkTo)) {
          await report('walkResult', { moved: false });
        }
        if (command.attack && !stopped) {
          await report('attackResult', { dispatched: attackNearest() });
        }
        if (!huntActive) {
          fighting = null;
          withoutMonsterSince = null;
        }
        if (huntActive && !command.walk && !command.attack && !stopped
            && !recoverStalledHunt()) {
          await hunt(command.emptyShortcut, name, command.portalAreas ?? []);
        }
      } catch {
        healingRule = null;
        stopHunt();
        teleportUntil = 0;
      } finally {
        polling = false;
        if (wakePending && huntActive && !stopped && requestHuntPoll === queueHuntPoll) {
          queueHuntPoll();
        }
      }
    }
    poll();
    heartbeat = setInterval(poll, 1000);
    healingTimer = setInterval(() => {
      if (!stopped && healingRule?.enabled) heal(healingRule);
    }, 150);
  }, { replay: false });

  api.on('combat:damage', hit => {
    if (stopped) return;
    const { player, target } = api.snapshot();
    if (hit.own) {
      huntProgress = null;
      if (fighting?.id === hit.target) fighting.retryAt = performance.now() + 4000;
      report('damage', { amount: hit.amount });
      const name = target?.id === hit.target && target.name ? target.name : `alvo #${hit.target}`;
      const action = hit.skill ? `Usou habilidade #${hit.skill} em` : 'Atacou';
      log('combate', `${action} ${name} · ${hit.amount} de dano.`);
    } else if (player?.id === hit.target) {
      lastIncomingDamage = performance.now();
      const name = hit.name || (target?.id === hit.source && target.name) || `inimigo #${hit.source}`;
      log('combate', `Recebeu ${hit.amount} de dano de ${name}.`);
    }
  }, { replay: false });

  const close = () => {
    stopHunt();
    stopped = true;
    clearTimeout(timeout);
    clearInterval(heartbeat);
    requestHuntPoll?.cancel();
    requestHuntPoll = null;
    clearInterval(healingTimer);
    movement.dispose();
    release();
    report('closed');
  };
  api.on('exit', close, { replay: false });
  addEventListener('pagehide', close, { once: true });
  return close;
}
