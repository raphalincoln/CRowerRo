import { validMonsterStrategy } from '../core/monsterStrategy.js';

const KEY = 'sapd.monster-strategies';

export class MonsterStrategies {
  #dialog;
  #form;
  #steps;
  #name;
  #status;
  #onSave;
  #items = [];

  constructor(dialog) {
    this.#dialog = dialog;
    this.#form = dialog.querySelector('form');
    this.#steps = dialog.querySelector('ol');
    this.#name = dialog.querySelector('#monster-strategy-name');
    this.#status = dialog.querySelector('[role="status"]');
    try {
      const data = JSON.parse(localStorage.getItem(KEY));
      if (Array.isArray(data)) this.#items = data.filter(validMonsterStrategy);
    } catch {
      // Sem acesso ao armazenamento, a biblioteca começa vazia.
    }

    dialog.querySelector('[data-add-step]').addEventListener('click', () => this.#addStep());
    dialog.querySelector('[data-close-editor]').addEventListener('click', () => dialog.close());
    this.#form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.#save();
    });
  }

  get items() { return this.#items; }

  open(onSave) {
    this.#onSave = onSave;
    this.#form.reset();
    this.#steps.replaceChildren();
    this.#status.textContent = '';
    this.#addStep();
    this.#dialog.showModal();
    this.#name.focus();
  }

  #addStep() {
    const step = document.createElement('li');
    step.innerHTML = `
      <label>Ação <select data-type><option value="skill">Usar habilidade</option><option value="attack">Ataque normal</option></select></label>
      <div class="strategy-step__skill">
        <label>Habilidade <input data-skill required maxlength="60" placeholder="Ex.: Golpe Fulminante" /></label>
        <label>Nível <input data-level type="number" min="1" max="10" value="1" required /></label>
      </div>
      <label>Repetições <input data-repeat type="number" min="1" max="9007199254740991" value="1" required /></label>
      <button class="link-btn" type="button" data-remove-step>Remover etapa</button>`;
    const type = step.querySelector('[data-type]');
    const skill = step.querySelector('.strategy-step__skill');
    type.addEventListener('change', () => {
      skill.hidden = type.value !== 'skill';
      for (const input of skill.querySelectorAll('input')) input.disabled = skill.hidden;
    });
    step.querySelector('[data-remove-step]').addEventListener('click', () => {
      step.remove();
      this.#updateRemoveButtons();
    });
    this.#steps.append(step);
    this.#updateRemoveButtons();
  }

  #updateRemoveButtons() {
    for (const button of this.#steps.querySelectorAll('[data-remove-step]')) {
      button.disabled = this.#steps.children.length === 1;
    }
  }

  #save() {
    const name = this.#name.value.trim();
    const steps = Array.from(this.#steps.children, (step) => {
      const value = (field) => step.querySelector(`[data-${field}]`).value;
      const type = value('type');
      const repeat = Number(value('repeat'));
      return type === 'attack' ? { type, repeat }
        : { type, repeat, skill: value('skill').trim(), level: Number(value('level')) };
    });
    const strategy = { name, steps };
    if (!validMonsterStrategy(strategy)) {
      this.#status.textContent = 'Informe o nome da estratégia e preencha as etapas.';
      return;
    }
    if (this.#items.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      this.#status.textContent = 'Já existe uma estratégia com esse nome.';
      this.#name.focus();
      return;
    }
    const next = [...this.#items, strategy];
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      this.#status.textContent = 'Não foi possível salvar a estratégia neste navegador.';
      return;
    }
    this.#items = next;
    this.#dialog.close();
    this.#onSave(strategy);
  }
}
