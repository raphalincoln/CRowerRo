import { requestLabCommand } from '../core/LabTransport.js';

export async function mountTestServer(screen) {
  const form = screen.querySelector('form');
  const field = (name) => form.elements.namedItem(name);
  const submit = form.querySelector('[type="submit"]');
  const feedback = screen.querySelector('[role="status"]');
  const dashboard = screen.querySelector('[data-test-dashboard]');
  const steps = Array.from(screen.querySelectorAll('[data-test-step]'));
  screen.hidden = false;

  function selectionChanged() {
    const bySlot = field('mode').value === 'slot';
    field('character').type = bySlot ? 'number' : 'text';
    field('character').value = bySlot ? '1' : field('character').dataset.fixture ?? '';
    screen.querySelector('#test-character-label').textContent = bySlot ? 'Slot' : 'Nome do personagem';
  }

  function mark(index, label) {
    steps[index].textContent = label;
  }

  field('mode').addEventListener('change', selectionChanged);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    dashboard.hidden = true;
    feedback.textContent = '';
    steps.forEach((step) => { step.textContent = 'Aguardando'; });
    let current = 0;
    try {
      mark(current, 'Enviando');
      const { sessionId } = await requestLabCommand('test.login', {
        login: field('login').value,
        password: field('password').value,
      });
      mark(current++, 'Aceito');
      mark(current, 'Enviando');
      await requestLabCommand('test.pin', { testSession: sessionId, pin: field('pin').value });
      mark(current++, 'Aceito');
      mark(current, 'Enviando');
      const mode = field('mode').value;
      const { name } = await requestLabCommand('test.character', {
        testSession: sessionId, mode,
        character: mode === 'slot' ? Number(field('character').value) : field('character').value,
      });
      mark(current++, name);
      mark(current, 'Enviando');
      const { map } = await requestLabCommand('test.enterMap', { testSession: sessionId });
      mark(current, map);
      dashboard.href = `/?ensaio=${encodeURIComponent(sessionId)}`;
      dashboard.hidden = false;
      feedback.textContent = 'Entrada no mapa confirmada pelo servidor de teste.';
    } catch (error) {
      mark(current, 'Falhou');
      feedback.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });

  try {
    const fixture = await requestLabCommand('test.fixture');
    for (const name of ['login', 'password', 'pin', 'character']) field(name).value = fixture[name];
    field('character').dataset.fixture = fixture.character;
    submit.disabled = false;
  } catch (error) {
    feedback.textContent = error.message;
  }
}
