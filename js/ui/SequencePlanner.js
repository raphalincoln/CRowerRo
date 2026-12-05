export function createSequencePlanner(dialog, bridge, strategies, onComplete) {
  const form = dialog.querySelector('form');
  const map = form.elements.namedItem('map');
  const action = form.elements.namedItem('action');
  const target = form.querySelector('[data-map-target]');
  const status = form.querySelector('[role="status"]');
  const submit = form.querySelector('[type="submit"]');
  const create = form.querySelector('[data-create]');
  const cancel = form.querySelector('[data-cancel]');
  let request = 0;
  let busy = false;
  let saved = [];

  function actions(selected = 'attack') {
    saved = strategies.items.filter(({ steps }) => steps.length <= 20
      && steps.every(step => step.type === 'attack' && step.repeat <= 20));
    action.replaceChildren(new Option('Atacar os monstros até derrotá-los', 'attack'),
      new Option('Só ir até o mapa', 'travel'),
      ...saved.map((strategy, index) => new Option(strategy.name, String(index))));
    action.value = selected;
  }

  async function loadTarget() {
    const current = ++request;
    submit.disabled = true;
    target.textContent = '';
    status.textContent = '';
    try {
      const { monsters } = await bridge.invoke('world.mapMonsters', { map: map.value });
      if (current !== request || !dialog.open) return;
      target.textContent = monsters.map(monster => monster.name).join(', ');
      submit.disabled = false;
    } catch (error) {
      if (current === request) status.textContent = error.message;
    }
  }

  map.addEventListener('change', loadTarget);
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  create.addEventListener('click', () => strategies.open(strategy => {
    actions();
    const index = saved.findIndex(item => item.name === strategy.name);
    if (index >= 0) action.value = String(index);
    else status.textContent = 'Use apenas ataques normais e até 20 repetições por etapa neste servidor.';
  }));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || submit.disabled) return;
    busy = true;
    for (const control of [map, action, submit, cancel, create]) control.disabled = true;
    status.textContent = 'Executando sequência…';
    const steps = action.value === 'travel' ? [] : action.value === 'attack'
      ? [{ type: 'attack', repeat: 20 }] : saved[Number(action.value)].steps;
    try {
      const result = await bridge.invoke('sequence.start', { map: map.value, steps });
      onComplete(result);
      dialog.close();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      for (const control of [map, action, submit, cancel, create]) control.disabled = false;
    }
  });

  return async currentMap => {
    if (dialog.open) return;
    map.replaceChildren();
    target.textContent = '';
    status.textContent = 'Carregando mapas…';
    submit.disabled = true;
    actions();
    dialog.showModal();
    const current = ++request;
    try {
      const maps = await bridge.invoke('world.listMaps');
      if (current !== request || !dialog.open) return;
      map.replaceChildren(...maps.map(({ name, id }) => new Option(name, id)));
      if (maps.some(({ id }) => id === currentMap)) map.value = currentMap;
      await loadTarget();
    } catch (error) {
      if (current === request) status.textContent = error.message;
    }
  };
}
