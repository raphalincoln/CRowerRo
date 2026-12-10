import { clamp, fmtTime, healthColor } from '../util/format.js';

const nf = new Intl.NumberFormat('pt-BR');
const pct = (v, max) => (max > 0 ? clamp((v / max) * 100, 0, 100) : 0);

/** Cor do peso: normal até 70%, âmbar até 90%, vermelho acima. */
const weightColor = (p) => (p >= 90 ? 'var(--red)' : p >= 70 ? 'var(--amber)' : 'var(--cyan)');

/**
 * Painel "Personagem": dados em tempo real vindos de "character:status".
 *
 * Campos esperados (todos opcionais; o core pode enviar parciais):
 *   name, className, email, baseLevel, jobLevel,
 *   hp, hpMax, sp, spMax, baseExp (0..1), jobExp (0..1),
 *   weight, weightMax, items, itemsMax, zeny, map, x, y
 */
export class CharacterPanel {
  #el = {};
  #last = null;

  constructor(root) {
    const q = (s) => root.querySelector(s);
    this.#el = {
      name: q('#ch-name'),
      cls: q('#ch-class'),
      blv: q('#ch-blv'),
      jlv: q('#ch-jlv'),
      email: q('#ch-email'),
      map: q('#ch-map'),
      pos: q('#ch-pos'),
      items: q('#ch-items'),
      zeny: q('#ch-zeny'),
      updated: q('#ch-updated'),
      stats: Object.fromEntries(
        [...root.querySelectorAll('[data-stat]')].map((m) => [
          m.dataset.stat,
          { bar: m.querySelector('.bar i'), value: m.querySelector('.metric__value') },
        ])
      ),
    };
  }

  update(state) {
    const c = state.character;
    if (!c || c === this.#last) return;
    this.#last = c;
    const el = this.#el;

    // textContent em tudo: dados do core nunca viram HTML
    el.name.textContent = c.name ?? '—';
    el.cls.textContent = c.className ?? '—';
    el.blv.textContent = c.baseLevel ?? '—';
    el.jlv.textContent = c.jobLevel ?? '—';
    el.email.textContent = c.source === 'test-server' ? `Slot ${c.slot} · Servidor de teste`
      : c.source === 'lab-saved' ? `Slot ${c.slot} · Dados salvos` : c.email ?? '—';
    el.map.textContent = c.map ?? '—';
    el.pos.textContent = c.x != null ? `${c.x}, ${c.y}` : '—';
    el.items.textContent = c.source === 'offline' && c.items != null
      ? `${nf.format(c.items)} ${c.items === 1 ? 'espaço ocupado' : 'espaços ocupados'}`
      : c.items != null ? `${c.items}/${c.itemsMax ?? '—'}` : '—';
    el.zeny.textContent = c.zeny != null ? `${nf.format(c.zeny)} z` : '—';
    el.updated.textContent = c.ts ? fmtTime(c.ts) : '—';

    const hpPct = pct(c.hp, c.hpMax);
    const offline = c.source === 'offline';
    const saved = offline || c.source === 'lab-saved';
    this.#set('hp', hpPct, c.hp == null && offline ? '—' : `${nf.format(c.hp ?? 0)} / ${nf.format(c.hpMax ?? 0)}`, healthColor(hpPct));
    this.#set('sp', pct(c.sp, c.spMax), c.sp == null && offline ? '—' : `${nf.format(c.sp ?? 0)} / ${nf.format(c.spMax ?? 0)}`);
    this.#set('baseExp', (c.baseExp ?? 0) * 100, c.baseExp == null && saved ? '—' : `${((c.baseExp ?? 0) * 100).toFixed(2)}%`);
    this.#set('jobExp', (c.jobExp ?? 0) * 100, c.jobExp == null && saved ? '—' : `${((c.jobExp ?? 0) * 100).toFixed(2)}%`);
    const wPct = pct(c.weight, c.weightMax);
    this.#set('weight', wPct, c.weight == null && saved ? '—' :
      `${nf.format(c.weight ?? 0)} / ${nf.format(c.weightMax ?? 0)} (${Math.round(wPct)}%)`, weightColor(wPct));
  }

  /** Barra via scaleX (só compositing). `color` opcional sobrescreve a cor do CSS. */
  #set(key, p, label, color) {
    const s = this.#el.stats[key];
    s.bar.style.setProperty('--v', (clamp(p, 0, 100) / 100).toFixed(4));
    if (color) s.bar.style.setProperty('--c', color);
    s.value.textContent = label;
  }
}
