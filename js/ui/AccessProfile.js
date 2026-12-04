const PROFILE_KEY = 'sapd.access-profile';

export function waitForAccess(form) {
  const field = (name) => form.querySelector(`#access-${name}`);
  const login = field('login');
  const password = field('password');
  const toggle = field('password-toggle');
  const adf = field('adf');
  const pin = field('pin');
  const mode = field('character-mode');
  const character = field('character');
  const status = field('status');
  const values = { name: '', slot: '' };

  function renderCharacter() {
    const bySlot = mode.value === 'slot';
    character.type = bySlot ? 'number' : 'text';
    character.min = bySlot ? '1' : '';
    character.step = bySlot ? '1' : '';
    character.value = values[mode.value];
    field('character-label').textContent = bySlot ? 'Número do slot' : 'Nome do personagem';
  }

  try {
    const profile = JSON.parse(localStorage.getItem(PROFILE_KEY));
    if (typeof profile?.login === 'string') login.value = profile.login;
    if (typeof profile?.name === 'string') values.name = profile.name;
    if (typeof profile?.slot === 'string') values.slot = profile.slot;
    if (profile?.mode === 'slot') mode.value = 'slot';
  } catch {
    status.textContent = 'Não foi possível carregar o perfil salvo.';
  }
  renderCharacter();
  adf.value = '';
  character.addEventListener('input', () => { values[mode.value] = character.value.trim(); });
  mode.addEventListener('change', renderCharacter);
  toggle.addEventListener('click', () => {
    const show = password.type === 'password';
    password.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Ocultar' : 'Mostrar';
  });

  function validIdentity() {
    login.value = login.value.trim();
    character.value = character.value.trim();
    return login.reportValidity() && character.reportValidity();
  }

  field('save').addEventListener('click', () => {
    if (!validIdentity()) return;
    values[mode.value] = character.value;
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify({
        login: login.value,
        mode: mode.value,
        ...values,
      }));
      status.textContent = 'Login e personagem salvos neste navegador.';
    } catch {
      status.textContent = 'Não foi possível salvar o perfil neste navegador.';
    }
  });

  return new Promise((resolve) => {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!validIdentity()) return;
      password.value = adf.value = pin.value = '';
      password.type = 'password';
      toggle.textContent = 'Mostrar';
      resolve();
    });
  });
}
