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
  let stepsOnLeg = 0;
  let fighting = null;
  let strategyRun = null;
  const pickupSupported = api.groundItems?.supported() === true;
  const pendingDrops = [];
  let withoutMonsterSince = null;
  let nextEmptyShortcut = 0;
  let teleportUntil = 0;
  let emptyCheckRunning = false;
  let huntActive = false;
  let huntProgress;
  const huntIdleMs = 15000;
  const recoveryWalkMs = 4000;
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
  let healingRule = null;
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
      const [name, className, ...values] = reply.split('|');
      const numbers = values.map(Number);
      if (!name || !className || values.length !== 15 ||
          values.some((value, index) => value === '' || !Number.isFinite(numbers[index]) || numbers[index] < 0)) return;
      const [baseLevel, jobLevel, baseExp, nextBaseExp, jobExp, nextJobExp, weight, weightMax,
        items, itemUnits, zeny, hp, hpMax, sp, spMax] = numbers;
      if (!stopped) await report('character', { character: {
        name, className, baseLevel, jobLevel, baseExp: nextBaseExp ? baseExp / nextBaseExp : null,
        jobExp: nextJobExp ? jobExp / nextJobExp : null, weight: weight / 10,
        weightMax: weightMax / 10, items, itemUnits, zeny, hp, hpMax, sp, spMax,
        saleInventory: api.navigation?.eligibleSaleItems?.() ?? [],
      } });
    } catch {
      // Keep the last confirmed values and retry on a later heartbeat.
    } finally {
      readingCharacter = false;
    }
  }

  function heal(rule) {
    const { player } = api.snapshot();
    const now = performance.now();
    if (healAttempt) {
      if (player?.hp > healAttempt.hp) {
        log('cura', `HP subiu de ${healAttempt.hp} para ${player.hp} após ${healAttempt.key}.`);
        healAttempt = null;
      } else if (now >= healAttempt.deadline) {
        log('cura', `O jogo não informou aumento de HP após ${healAttempt.key}. Confira a poção no atalho.`, 'WARN');
        healAttempt = null;
      }
    }
    if (!rule?.enabled || !player || player.hp <= 0 || player.maxHp <= 0 ||
        player.hp * 100 >= player.maxHp * rule.threshold || now < nextHealAt) return;
    nextHealAt = now + 1000;
    const key = `F${rule.slot + 1}`;
    if (api.actions.perform('shortcut', { index: rule.slot })) {
      healAttempt ??= { hp: player.hp, key, deadline: now + 3000 };
      log('cura', `Acionou ${key} com HP ${player.hp}/${player.maxHp}.`);
    } else {
      log('cura', `O cliente não conseguiu acionar ${key}.`, 'WARN');
    }
  }

  function stopHunt() {
    if (huntActive) api.server.command('@torrestop');
    huntActive = false;
    strategyRun = null;
    huntProgress = null;
    portalEscape = null;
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

  function confirmTeleport() {
    if (!teleportUntil || performance.now() > teleportUntil || !huntActive) return;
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

  async function tryEmptyShortcut(rule) {
    if (!rule?.enabled || emptyCheckRunning) return false;
    emptyCheckRunning = true;
    try {
      const count = await api.server.request('torrenearby', 'count', { timeout: 2000 });
      if (count.trim() !== '0' || stopped || !huntActive || !api.input.state().canMove) {
        withoutMonsterSince = null;
        return false;
      }
      const now = performance.now();
      withoutMonsterSince ??= now;
      if (now < nextEmptyShortcut || now - withoutMonsterSince < (rule.delaySeconds ?? 3) * 1000) return false;
      nextEmptyShortcut = now + 5000;
      const key = `F${rule.slot + 1}`;
      if (rule.confirm) teleportUntil = performance.now() + 4000;
      if (!api.actions.perform('shortcut', { index: rule.slot })) {
        teleportUntil = 0;
        log('caça', `O cliente não conseguiu acionar ${key}.`, 'WARN');
        return false;
      }
      withoutMonsterSince = null;
      log('caça', `Acionou ${key} sem monstros nas proximidades.`);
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

  async function huntByMapRules(rules) {
    const player = position();
    if (!player) return false;
    const reply = await api.server.request('torretargets', 'nearby', { timeout: 2000 });
    if (stopped || !huntActive || !api.input.state().canMove) return true;
    const candidates = reply.split(';').flatMap(record => {
      const fields = record.replace(/^[-\s]+/, '').trim().split(',');
      if (fields.length !== 4 || fields.some(field => !/^\d+$/.test(field))) return [];
      const [id, type, x, y] = fields.map(Number);
      const rule = rules[type];
      if (rule?.action === 'ignore') return [];
      return [{ id, type, rule, position: [x, y], distance: Math.max(Math.abs(x - player[0]), Math.abs(y - player[1])) }];
    });
    const current = candidates.find(({ id }) => id === fighting?.id);
    if (current && JSON.stringify(current.rule) === fighting.rule
        && performance.now() < fighting.retryAt) {
      fighting.position = current.position;
      return true;
    }
    if (strategyRun && !candidates.some(candidate =>
      candidate.id === strategyRun.id && candidate.rule?.action === 'strategy')) strategyRun = null;
    const target = candidates.find(candidate => candidate.id === strategyRun?.id && candidate.rule?.action === 'strategy')
      ?? candidates.sort((a, b) => (a.rule?.priority ?? 3) - (b.rule?.priority ?? 3)
      || a.distance - b.distance)[0];
    if (!target) return false;
    if (target.rule?.action === 'strategy') {
      return runStrategy(target);
    }
    if (!pickupSupported && !warnedPickup) {
      log('coleta', 'Este cliente ainda não expõe a coleta por item. Os drops ficam no chão.', 'WARN');
      warnedPickup = true;
    }
    const accepted = await api.server.request('torreattack', String(target.id), { timeout: 2000 });
    if (accepted.trim() === '1') {
      fighting = { id: target.id, type: target.type, position: target.position, loot: target.rule?.loot,
        rule: JSON.stringify(target.rule), retryAt: performance.now() + 4000 };
    }
    return accepted.trim() === '1';
  }

  function avoidPortals(areas, canMove) {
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
      portalEscape = { cell: '', visited: new Set(), tried: new Set(), warned: false };
    }
    if (!canMove) return true;
    const cell = player.join(',');
    if (portalEscape.cell !== cell) {
      portalEscape.cell = cell;
      portalEscape.visited.add(cell);
      portalEscape.tried.clear();
    }
    const exits = portalDirections
      .map(([dx, dy]) => [player[0] + dx, player[1] + dy])
      .map(next => ({ next, distance: clearance(next) }))
      .filter(({ next, distance }) => distance >= current && (distance > current || current > 0)
        && !portalEscape.tried.has(next.join(',')) && !portalEscape.visited.has(next.join(',')))
      .sort((a, b) => b.distance - a.distance);
    for (const { next } of exits) {
      portalEscape.tried.add(next.join(','));
      if (api.navigation?.walkTo(...next)) return true;
    }
    if (!portalEscape.warned) {
      portalEscape.warned = true;
      log('caça', 'Desloque o personagem para longe do portal para retomar a caça.', 'WARN');
    }
    return true;
  }

  async function hunt(rule, mapRules, portalAreas) {
    const { input, target } = api.snapshot();
    if (!input?.canMove) {
      warnHunt('Caça aguardando o cliente liberar o movimento do personagem.');
      return;
    }
    if (avoidPortals(portalAreas, input.canMove)) return;
    const now = performance.now();
    if (teleportUntil > now) return;
    if (pickupSupported && pickPendingDrop()) return;
    if (mapRules) {
      try {
        if (await huntByMapRules(mapRules)) {
          withoutMonsterSince = null;
          lastHuntWarning = '';
          return;
        }
      } catch {
        warnHunt('Caça aguardando a resposta do servidor à lista de alvos do mapa.');
        return;
      }
    } else if (fighting && target?.id === fighting.id && target.hp !== 0 && now < fighting.retryAt) {
      withoutMonsterSince = null;
      return;
    }
    if (!mapRules && attackNearest()) {
      withoutMonsterSince = null;
      const current = api.snapshot().target;
      fighting = current?.id ? { id: current.id, retryAt: now + 7000 } : null;
      return;
    }
    fighting = null;
    if (await tryEmptyShortcut(rule) || stopped || !huntActive) return;
    const moved = await walk(route[leg], false);
    if (moved) {
      const [x, y] = position();
      log('mapa', `Andou para (${x}, ${y}) procurando monstros.`);
      lastHuntWarning = '';
    }
    stepsOnLeg += 1;
    if (!moved || stepsOnLeg >= 3) {
      leg = (leg + 1) % route.length;
      stepsOnLeg = 0;
    }
    if (!moved && huntActive && !stopped) {
      findHuntWalk(position(), portalAreas, [8, 4], leg);
    }
  }

  function findHuntWalk(cell, portalAreas, distances, directionOffset, previousCell) {
    if (!cell) return null;
    const [x, y] = cell;
    for (const distance of distances) {
      for (let index = 0; index < portalDirections.length; index++) {
        const [dx, dy] = portalDirections[(index + directionOffset) % portalDirections.length];
        const next = [x + dx * distance, y + dy * distance];
        if (previousCell && Math.max(Math.abs(next[0] - previousCell[0]), Math.abs(next[1] - previousCell[1])) <= 4) continue;
        const nearPortal = portalAreas.some(([px, py, rx, ry]) => {
          const clearance = ([cx, cy]) => Math.max(Math.abs(cx - px) - rx, Math.abs(cy - py) - ry);
          if (clearance(next) <= 4) return true;
          if (clearance(cell) <= 4 && (x - px) * dx + (y - py) * dy >= 0) return false;
          return px >= Math.min(x, next[0]) - rx - 4 && px <= Math.max(x, next[0]) + rx + 4
            && py >= Math.min(y, next[1]) - ry - 4 && py <= Math.max(y, next[1]) + ry + 4;
        });
        if (!nearPortal && api.navigation?.walkTo(...next)) return next;
      }
    }
    return null;
  }

  function recoverStalledHunt(portalAreas) {
    const cell = position();
    if (!cell) return false;
    const now = performance.now();
    const current = cell.join(',');
    huntProgress ??= { cell: current, at: now, attempts: 0, walkingUntil: 0, stuck: false };
    const progress = huntProgress;
    if (current !== progress.cell) {
      progress.cell = current;
      if (!progress.walkingUntil) {
        progress.at = now;
        progress.attempts = 0;
        progress.stuck = false;
      }
    }
    if (progress.stuck) {
      if (now < progress.retryAt) return true;
      progress.attempts = 0;
      progress.stuck = false;
      log('caça', 'Tentando retomar a caça após a pausa de recuperação.');
    }
    if (now < progress.walkingUntil) return true;
    if (progress.walkingUntil) {
      progress.walkingUntil = 0;
      progress.at = now;
    }
    if (now - progress.at < huntIdleMs) return false;
    if (progress.attempts >= 2) {
      progress.stuck = true;
      progress.retryAt = now + stalledRetryMs;
      clearTimeout(periodicTimer);
      log('caça', 'Caça travada: sem movimento ou ataques após duas tentativas de recuperação.', 'WARN');
      return true;
    }
    progress.attempts++;
    progress.walkingUntil = now + recoveryWalkMs;
    fighting = null;
    pendingDrops.length = 0;
    withoutMonsterSince = null;
    api.server.command('@torrestop');
    const distances = progress.attempts === 1 ? [8, 4] : [18, 12, 8];
    const previousCell = progress.recoveryOrigin;
    progress.recoveryOrigin = cell;
    const next = findHuntWalk(cell, portalAreas, distances, leg + progress.attempts - 1, previousCell);
    if (next) {
      log('caça', `Sem progresso. Tentativa ${progress.attempts}/2: movendo para (${next.join(', ')}).`, 'WARN');
      return true;
    }
    log('caça', `Sem progresso. Tentativa ${progress.attempts}/2: o cliente não aceitou uma célula próxima.`, 'WARN');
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
    leg = 0;
    stepsOnLeg = 0;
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
    async function poll() {
      if (polling || stopped || requestHuntPoll !== queueHuntPoll) return;
      polling = true;
      wakePending = false;
      try {
        const response = await exchange('map', {
          profileId, map: name, position: position(), huntStuck: huntProgress?.stuck === true,
        });
        if (requestHuntPoll !== queueHuntPoll) return;
        if (!response.ok || stopped) {
          healingRule = null;
          stopHunt();
          teleportUntil = 0;
          return;
        }
        const command = await response.json();
        if (command.hunt === true) {
          huntActive = true;
          if (!huntProgress?.stuck) updatePeriodic(command.periodicShortcuts ?? []);
        } else stopHunt();
        if (Number.isInteger(command.townShortcut)) {
          const slot = command.townShortcut;
          if (!api.actions.perform('shortcut', { index: slot })) {
            log('rotina', `O cliente não conseguiu acionar F${slot + 1}.`, 'WARN');
          }
        }
        if (Array.isArray(command.routePortal) && !command.walk && !command.attack) {
          api.navigation?.walkTo(...command.routePortal, command.routeRange);
        }
        if (Array.isArray(command.autoSale?.items)) {
          let result;
          try {
            result = await api.navigation?.sellAt?.(58, 182, command.autoSale.items);
          } catch {
            result = null;
          }
          if (!stopped) await report('autoSaleResult', {
            saleId: command.autoSale.id, count: result?.ok ? result.count : 0,
          });
        }
        if (command.talkToFlorist && !api.navigation?.talkAt(58, 182)) {
          log('rotina', 'O cliente não conseguiu abrir a loja da Florista Mel.', 'WARN');
        }
        if (!huntActive || !command.emptyShortcut?.confirm) teleportUntil = 0;
        confirmTeleport();
        void readCharacter();
        healingRule = command.healing;
        heal(healingRule);
        const mapRules = command.mapRules?.rules;
        const rules = mapRules && Object.keys(mapRules).length ? mapRules : null;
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
            && !recoverStalledHunt(command.portalAreas ?? [])) {
          await hunt(command.emptyShortcut, rules, command.portalAreas ?? []);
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
