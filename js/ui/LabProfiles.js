import { requestLabCommand as request } from '../core/LabTransport.js';

export async function mountLabProfiles(screen) {
  const form = screen.querySelector('#lab-profile-form');
  const select = screen.querySelector('#lab-profile-select');
  const open = screen.querySelector('#lab-profile-open');
  const client = screen.querySelector('#lab-profile-client');
  const feedback = screen.querySelector('#lab-profile-feedback');
  const sessions = screen.querySelector('#lab-profile-sessions');
  const field = (name) => form.elements.namedItem(name);
  const character = field('character');
  const label = screen.querySelector('#lab-profile-character-label');
  const pinLabel = screen.querySelector('#lab-profile-pin');
  const hint = screen.querySelector('#lab-profile-hint');
  let entries = [];
  let polling = false;
  let launching = false;
  const combatText = {
    queued: 'Ataque na fila',
    sent: 'Ataque entregue ao cliente',
    attacking: 'Ataque iniciado',
    hit: 'Dano confirmado',
    blocked: 'Cliente sem alvo alcançável ou indisponível para atacar',
  };
  screen.hidden = false;

  function updateCharacterInput() {
    const bySlot = field('mode').value === 'slot';
    character.value = '';
    character.type = bySlot ? 'number' : 'text';
    character.min = bySlot ? '1' : '';
    character.max = bySlot ? '9' : '';
    label.textContent = bySlot ? 'Slot do personagem' : 'Nome do personagem';
  }

  async function load(selectId = '') {
    entries = await request('profiles.list');
    const options = entries.map(({ id, name, login }) => new Option(`${name} · ${login}`, id));
    select.replaceChildren(new Option('Escolha um perfil', ''), ...options);
    select.value = selectId;
    open.disabled = !select.value;
  }

  async function updateSessions() {
    if (polling || !entries.length) return;
    polling = true;
    try {
      const target = client.value;
      const rows = await Promise.all(entries.map(async (profile) => {
        const state = await request(target === 'offline' ? 'offline.status' : 'profiles.status', { profileId: profile.id });
        if (state.state === 'closed') return null;
        const row = document.createElement('li');
        const info = document.createElement('span');
        const status = state.state === 'in_map' ? `No mapa · ${state.map}`
          : state.message ?? 'Conectando ao laboratório…';
        info.textContent = `${profile.name} · ${status}`;
        row.append(info);
        if (state.state === 'in_map' && target === 'offline') {
          const combat = state.combat;
          if (combat) {
            info.textContent += ` · ${combatText[combat.state]}${combat.damage ? ` (${combat.damage})` : ''}`;
          }
          const attack = document.createElement('button');
          attack.type = 'button';
          attack.className = 'btn';
          attack.textContent = 'Atacar monstro próximo';
          attack.disabled = state.hunting || ['queued', 'sent'].includes(combat?.state);
          attack.addEventListener('click', async () => {
            attack.disabled = true;
            try {
              await request('offline.attack', { profileId: profile.id });
              await updateSessions();
            } catch (error) {
              feedback.textContent = error.message;
              attack.disabled = false;
            }
          });
          row.append(attack);
          const canWalk = Array.isArray(state.position);
          if (canWalk) {
            info.textContent += ` · Posição ${state.position.join(', ')}`;
          } else {
            info.textContent += ' · Cliente sem suporte à caminhada pela Torre';
          }
          const movement = state.movement?.state;
          const walking = movement === 'queued' || movement === 'walking';
          if (walking) info.textContent += ' · Caminhando';
          if (movement === 'moved') info.textContent += ' · Caminhada confirmada';
          if (movement === 'blocked') info.textContent += ' · O cliente não mudou de posição';
          const directions = document.createElement('div');
          directions.className = 'access-actions';
          for (const [direction, label] of [['up', '↑'], ['down', '↓'], ['left', '←'], ['right', '→']]) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn';
            button.textContent = label;
            button.setAttribute('aria-label', `Caminhar ${label}`);
            button.disabled = walking || !canWalk || state.hunting;
            button.addEventListener('click', async () => {
              for (const control of directions.children) control.disabled = true;
              try {
                await request('offline.walk', { profileId: profile.id, direction });
                await updateSessions();
              } catch (error) {
                feedback.textContent = error.message;
                for (const control of directions.children) control.disabled = false;
              }
            });
            directions.append(button);
          }
          row.append(directions);
          const hunt = document.createElement('button');
          hunt.type = 'button';
          hunt.className = 'btn';
          hunt.textContent = state.hunting ? 'Parar caça' : 'Iniciar caça';
          hunt.disabled = !canWalk;
          hunt.addEventListener('click', async () => {
            hunt.disabled = true;
            try {
              await request('offline.hunt', { profileId: profile.id, enabled: !state.hunting });
              await updateSessions();
            } catch (error) {
              feedback.textContent = error.message;
              hunt.disabled = false;
            }
          });
          if (state.hunting) info.textContent += ' · Caça ativa';
          row.append(hunt);
        }
        if (state.state === 'in_map' && target === 'lab') {
          const link = document.createElement('a');
          link.href = `/?perfil=${encodeURIComponent(profile.id)}`;
          link.target = '_blank';
          link.rel = 'noopener';
          link.textContent = 'Abrir Torre';
          row.append(link);
        }
        return row;
      }));
      if (client.value === target) sessions.replaceChildren(...rows.filter(Boolean));
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      polling = false;
    }
  }

  field('mode').addEventListener('change', updateCharacterInput);
  client.addEventListener('change', () => {
    const offline = client.value === 'offline';
    pinLabel.hidden = offline;
    field('pin').disabled = offline;
    hint.textContent = offline
      ? 'Selecione um perfil e clique em OK para abrir o aplicativo do jogo.'
      : 'Selecione um perfil e clique em OK · abrir jogo.';
    select.value = '';
    open.disabled = true;
    feedback.textContent = '';
    sessions.replaceChildren();
    updateSessions();
  });
  screen.querySelector('#lab-profile-new').addEventListener('click', () => {
    form.hidden = false;
    field('name').focus();
  });
  screen.querySelector('#lab-profile-cancel').addEventListener('click', () => {
    form.reset();
    updateCharacterInput();
    form.hidden = true;
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    feedback.textContent = '';
    try {
      const mode = field('mode').value;
      const { id } = await request('profiles.create', {
        name: field('name').value.trim(),
        login: field('login').value.trim(),
        password: field('password').value,
        pin: client.value === 'offline' ? '' : field('pin').value,
        mode,
        character: mode === 'slot' ? Number(character.value) : character.value.trim(),
      });
      form.reset();
      updateCharacterInput();
      form.hidden = true;
      await load(id);
      feedback.textContent = 'Perfil salvo no TXT local.';
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  async function launchSelected() {
    const profileId = select.value;
    if (!profileId || launching) return;
    const offline = client.value === 'offline';
    launching = true;
    select.disabled = true;
    client.disabled = true;
    open.disabled = true;
    feedback.textContent = '';
    try {
      if (offline) {
        const ticket = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte =>
          byte.toString(16).padStart(2, '0')).join('');
        await request('offline.launchDesktop', { profileId, ticket });
        feedback.textContent = 'Abrindo o aplicativo Ragnarok Offline.';
      } else {
        const result = await request('profiles.launch', { profileId });
        feedback.textContent = `Cliente aberto para ${result.character}, slot ${result.slot}. Aguardando entrada no mapa.`;
      }
      await updateSessions();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      launching = false;
      select.disabled = false;
      client.disabled = false;
      open.disabled = !select.value;
    }
  }
  open.addEventListener('click', launchSelected);
  select.addEventListener('change', () => {
    open.disabled = !select.value;
  });

  try {
    await load();
    await updateSessions();
    setInterval(updateSessions, 2500);
  } catch (error) {
    feedback.textContent = error.message;
  }
}
