import { esc, NODE_STATE_LABEL } from '../util/format.js';

const SMOOTH_MS = 110;      // constante de tempo da interpolação exponencial
const TRAIL_LEN = 18;
const HIT_RADIUS = 12;
const PAD = 22;

const COLORS = {
  cyan: '#00f0ff', amber: '#ffbf00', red: '#ff3b4d', green: '#2bd97c',
  dim: 'rgba(138,143,152,0.9)', grid: 'rgba(255,255,255,0.045)', gridMajor: 'rgba(255,255,255,0.08)',
};

const TARGET_STYLE = {
  open:       { stroke: COLORS.dim,   fill: null },
  assigned:   { stroke: COLORS.cyan,  fill: 'rgba(0,240,255,0.10)' },
  processing: { stroke: COLORS.amber, fill: COLORS.amber },
  done:       { stroke: COLORS.green, fill: 'rgba(43,217,124,0.18)' },
};

/**
 * Canvas 2D do espaço de trabalho.
 *
 * O core publica posições a ~10 Hz em coordenadas normalizadas [0,1]. A UI
 * mantém, por nó, a posição renderizada e a posição-alvo, e interpola a cada
 * frame com suavização exponencial dependente de dt:
 *     p += (target - p) * (1 - e^(-dt/τ))
 * Isso é independente de FPS e não exige buffer de snapshots.
 *
 * Grade estática vai para um canvas offscreen (redesenhado só no resize).
 */
export class NavMap {
  #wrap; #canvas; #ctx; #tooltip; #stats;
  #nodes = new Map();
  #lastWorld = null;
  #w = 0; #h = 0; #dpr = 1;
  #grid = null;
  #mouse = null;
  #hoverId = null;
  #tooltipAt = 0;
  #systemState = 'IDLE';

  constructor(wrap, statsEl) {
    this.#wrap = wrap;
    this.#canvas = wrap.querySelector('canvas');
    this.#ctx = this.#canvas.getContext('2d', { alpha: true });
    this.#tooltip = wrap.querySelector('.tooltip');
    this.#stats = statsEl;

    new ResizeObserver(() => this.#resize()).observe(wrap);
    this.#resize();

    this.#canvas.addEventListener('mousemove', (e) => {
      const r = this.#canvas.getBoundingClientRect();
      this.#mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    this.#canvas.addEventListener('mouseleave', () => { this.#mouse = null; });
  }

  setSystemState(s) {
    if (s === this.#systemState) return;
    this.#systemState = s;
    this.#wrap.dataset.overlay = s === 'PAUSED' ? '❚❚ PAUSADO' : s === 'ERROR' ? '⚠ FALHA' : '';
  }

  /** Recebe o snapshot do mundo (state.world). Só atualiza alvos de interpolação. */
  setWorld(world) {
    if (world.nodes === this.#lastWorld?.nodes) return;
    this.#lastWorld = world;
    const seen = new Set();
    let agents = 0, busy = 0;
    for (const n of world.nodes) {
      seen.add(n.id);
      let node = this.#nodes.get(n.id);
      // nó novo, ou alvo que reapareceu longe: nasce na posição final (sem "voo")
      const teleport = node && n.kind === 'target' && Math.hypot(node.tx - n.x, node.ty - n.y) > 0.05;
      if (!node || teleport) {
        node = { x: n.x, y: n.y, trail: [], born: performance.now() };
        this.#nodes.set(n.id, node);
      }
      Object.assign(node, n, { x: node.x, y: node.y, tx: n.x, ty: n.y });
      if (n.kind === 'agent') agents++;
      if (n.state === 'processing') busy++;
    }
    for (const id of this.#nodes.keys()) if (!seen.has(id)) this.#nodes.delete(id);
    this.#stats.textContent = `${agents} agentes · ${world.nodes.length - agents} alvos · ${busy} ativos`;
  }

  render(now, dt) {
    const ctx = this.#ctx;
    const W = this.#w, H = this.#h;
    if (!W || !H) return;
    const k = 1 - Math.exp(-dt / SMOOTH_MS);
    const sx = (x) => PAD + x * (W - PAD * 2);
    const sy = (y) => PAD + y * (H - PAD * 2);
    const running = this.#systemState === 'RUNNING';

    ctx.setTransform(this.#dpr, 0, 0, this.#dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (this.#grid) ctx.drawImage(this.#grid, 0, 0, W, H);

    // interpolação + trilhas
    for (const n of this.#nodes.values()) {
      n.x += (n.tx - n.x) * k;
      n.y += (n.ty - n.y) * k;
      if (n.kind === 'agent') {
        const t = n.trail;
        const last = t[t.length - 1];
        if (!last || Math.hypot(last.x - n.x, last.y - n.y) > 0.004) {
          t.push({ x: n.x, y: n.y });
          if (t.length > TRAIL_LEN) t.shift();
        }
      }
    }

    // links agente → alvo
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    ctx.lineDashOffset = running ? -(now / 40) % 14 : 0;
    for (const n of this.#nodes.values()) {
      if (n.kind !== 'agent' || !n.targetId) continue;
      const t = this.#nodes.get(n.targetId);
      if (!t) continue;
      ctx.strokeStyle = n.state === 'working' ? 'rgba(255,191,0,0.45)' : 'rgba(0,240,255,0.32)';
      ctx.beginPath();
      ctx.moveTo(sx(n.x), sy(n.y));
      ctx.lineTo(sx(t.x), sy(t.y));
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // alvos
    for (const n of this.#nodes.values()) {
      if (n.kind !== 'target') continue;
      const st = TARGET_STYLE[n.state] ?? TARGET_STYLE.open;
      // rAF `now` pode ser anterior ao performance.now() lido em setWorld → clamp em 0
      const appear = Math.min(1, Math.max(0, (now - n.born) / 300));
      const r = (4 + (n.density ?? 5) * 0.45) * appear;
      const x = sx(n.x), y = sy(n.y);
      if (n.state === 'processing') {
        const p = (now % 1000) / 1000;
        ctx.strokeStyle = `rgba(255,191,0,${0.5 * (1 - p)})`;
        ctx.beginPath(); ctx.arc(x, y, r + 2 + p * 10, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      if (st.fill) { ctx.fillStyle = st.fill; ctx.fill(); }
      ctx.strokeStyle = st.stroke;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // agentes
    for (const n of this.#nodes.values()) {
      if (n.kind !== 'agent') continue;
      const x = sx(n.x), y = sy(n.y);
      const color = n.state === 'error' ? COLORS.red : COLORS.cyan;

      const t = n.trail;
      for (let i = 1; i < t.length; i++) {
        ctx.strokeStyle = `rgba(0,240,255,${(i / t.length) * 0.35})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(sx(t[i - 1].x), sy(t[i - 1].y));
        ctx.lineTo(sx(t[i].x), sy(t[i].y));
        ctx.stroke();
      }

      // halo barato (círculo translúcido) em vez de shadowBlur, que custa caro por frame
      ctx.fillStyle = n.state === 'error' ? 'rgba(255,59,77,0.18)' : 'rgba(0,240,255,0.16)';
      ctx.beginPath(); ctx.arc(x, y, n.primary ? 13 : 10, 0, Math.PI * 2); ctx.fill();

      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(x, y, n.primary ? 6 : 4.5, 0, Math.PI * 2); ctx.fill();

      if (n.primary) {
        if (running) {
          const p = (now % 1400) / 1400;
          ctx.strokeStyle = `rgba(0,240,255,${0.6 * (1 - p)})`;
          ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.arc(x, y, 8 + p * 14, 0, Math.PI * 2); ctx.stroke();
        }
        ctx.fillStyle = 'rgba(217,220,225,0.85)';
        ctx.font = '600 10px "JetBrains Mono", Consolas, monospace';
        ctx.fillText(n.id, x + 12, y - 10);
      }
    }

    this.#hover(sx, sy, now);
  }

  #hover(sx, sy, now) {
    let hit = null;
    if (this.#mouse) {
      let best = HIT_RADIUS * HIT_RADIUS;
      for (const n of this.#nodes.values()) {
        const dx = sx(n.x) - this.#mouse.x, dy = sy(n.y) - this.#mouse.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < best) { best = d2; hit = n; }
      }
    }

    if (!hit) {
      if (this.#hoverId) {
        this.#hoverId = null;
        this.#tooltip.hidden = true;
        this.#wrap.classList.remove('is-hover');
      }
      return;
    }

    const ctx = this.#ctx;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(sx(hit.x), sy(hit.y), 14, 0, Math.PI * 2); ctx.stroke();

    // conteúdo atualizado a ~10 Hz (duração ao vivo) — posição a cada frame
    if (hit.id !== this.#hoverId || now - this.#tooltipAt > 100) {
      this.#tooltipAt = now;
      const running = hit.taskStartedAt ? Date.now() - hit.taskStartedAt : null;
      const dur = running != null ? `${(running / 1000).toFixed(2)} s (em curso)`
        : hit.lastTaskMs != null ? `${(hit.lastTaskMs / 1000).toFixed(2)} s (última)` : '—';
      const rows = [
        ['Tipo', hit.kind === 'agent' ? (hit.primary ? 'agente (principal)' : 'agente') : 'alvo'],
        ['Estado', NODE_STATE_LABEL[hit.state] ?? hit.state],
        ['Duração', dur],
        ...(hit.kind === 'agent' ? [['Alvo', hit.targetId ?? '—']] : [['Densidade', hit.density]]),
        ['Pos', `${hit.tx.toFixed(3)}, ${hit.ty.toFixed(3)}`],
      ];
      this.#tooltip.innerHTML = `<span class="tt-title">${esc(hit.id)}</span><dl>${rows
        .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
    }
    if (hit.id !== this.#hoverId) {
      this.#hoverId = hit.id;
      this.#tooltip.hidden = false;
      this.#wrap.classList.add('is-hover');
    }

    const tw = this.#tooltip.offsetWidth, th = this.#tooltip.offsetHeight;
    let x = sx(hit.x) + 16, y = sy(hit.y) + 16;
    if (x + tw > this.#w - 4) x = sx(hit.x) - tw - 16;
    if (y + th > this.#h - 4) y = sy(hit.y) - th - 16;
    this.#tooltip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  #resize() {
    const r = this.#wrap.getBoundingClientRect();
    this.#dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.#w = Math.max(1, Math.floor(r.width));
    this.#h = Math.max(1, Math.floor(r.height));
    this.#canvas.width = this.#w * this.#dpr;
    this.#canvas.height = this.#h * this.#dpr;
    this.#grid = this.#buildGrid();
  }

  #buildGrid() {
    const c = document.createElement('canvas');
    c.width = this.#w * this.#dpr;
    c.height = this.#h * this.#dpr;
    const g = c.getContext('2d');
    g.scale(this.#dpr, this.#dpr);
    const W = this.#w - PAD * 2, H = this.#h - PAD * 2;
    for (let i = 0; i <= 20; i++) {
      g.strokeStyle = i % 5 === 0 ? COLORS.gridMajor : COLORS.grid;
      const x = PAD + (W * i) / 20 + 0.5;
      g.beginPath(); g.moveTo(x, PAD); g.lineTo(x, PAD + H); g.stroke();
    }
    const rowsN = Math.max(4, Math.round((20 * H) / W));
    for (let i = 0; i <= rowsN; i++) {
      g.strokeStyle = i % 5 === 0 ? COLORS.gridMajor : COLORS.grid;
      const y = PAD + (H * i) / rowsN + 0.5;
      g.beginPath(); g.moveTo(PAD, y); g.lineTo(PAD + W, y); g.stroke();
    }
    g.strokeStyle = 'rgba(0,240,255,0.25)';
    g.strokeRect(PAD + 0.5, PAD + 0.5, W, H);
    return c;
  }
}
