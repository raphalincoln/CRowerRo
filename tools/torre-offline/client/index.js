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
  });
  const report = (event, details) => exchange(event, details).catch(() => {});
  const remove = [];
  const release = () => remove.splice(0).forEach(unhook => unhook());
  let submitted = false;
  let playing = false;
  let stopped = false;
  let heartbeat;
  let polling = false;
  const movement = api.movement.register('torre', () => {});
  const position = () => api.snapshot().player?.position?.map(Math.floor);
  const route = [[1, 0], [0, 1], [-1, 0], [0, 1], [1, 0], [0, -1], [-1, 0], [0, -1]];
  let leg = 0;
  let stepsOnLeg = 0;
  let fighting = null;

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

  async function hunt() {
    const { input, target } = api.snapshot();
    if (!input?.canMove) return;
    const now = performance.now();
    if (fighting && target?.id === fighting.id && target.hp !== 0 && now < fighting.retryAt) return;
    if (attackNearest()) {
      const current = api.snapshot().target;
      fighting = current?.id ? { id: current.id, retryAt: now + 7000 } : null;
      return;
    }
    fighting = null;
    const moved = await walk(route[leg], false);
    stepsOnLeg += 1;
    if (!moved || stepsOnLeg >= 3) {
      leg = (leg + 1) % route.length;
      stepsOnLeg = 0;
    }
  }
  const fail = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    setTimeout(release, 0);
    report('failed');
  };
  const timeout = setTimeout(fail, 120000);
  const profile = exchange('claim').then(response => response.ok ? response.json() : null)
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
    fighting = null;
    leg = 0;
    stepsOnLeg = 0;
    async function poll() {
      if (polling || stopped) return;
      polling = true;
      try {
        const response = await exchange('map', { map: name, position: position() });
        if (!response.ok || stopped) return;
        const command = await response.json();
        if (command.walk) await walk(command.walk);
        if (command.attack && !stopped) {
          await report('attackResult', { dispatched: attackNearest() });
        }
        if (!command.hunt) fighting = null;
        if (command.hunt && !command.walk && !command.attack && !stopped) await hunt();
      } catch {
        // The next poll retries the connection to the local Tower.
      } finally {
        polling = false;
      }
    }
    poll();
    heartbeat = setInterval(poll, 1000);
  }, { replay: false });

  api.on('combat:damage', hit => {
    if (stopped || !hit.own) return;
    if (fighting?.id === hit.target) fighting.retryAt = performance.now() + 4000;
    report('damage', { amount: hit.amount });
  }, { replay: false });

  const close = () => {
    stopped = true;
    clearTimeout(timeout);
    clearInterval(heartbeat);
    movement.dispose();
    release();
    report('closed');
  };
  api.on('exit', close, { replay: false });
  addEventListener('pagehide', close, { once: true });
  return close;
}
