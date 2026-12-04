export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/*
 * Rótulos de exibição. Os valores do protocolo (IDLE, WARN, working…) continuam
 * em inglês no fio e no código; só o que aparece na tela é traduzido aqui.
 */
export const STATE_LABEL = { IDLE: 'OCIOSO', RUNNING: 'EXECUTANDO', PAUSED: 'PAUSADO', ERROR: 'ERRO' };
export const SEV_LABEL = { INFO: 'INFO', WARN: 'AVISO', CRITICAL: 'CRÍTICO' };
export const NODE_STATE_LABEL = {
  idle: 'ocioso', moving: 'em rota', working: 'trabalhando', error: 'erro',
  open: 'livre', assigned: 'reservado', processing: 'processando', done: 'concluído',
};
const pad = (n, w = 2) => String(n).padStart(w, '0');

/** HH:MM:SS.mmm (hora local) a partir de epoch ms. */
export function fmtTime(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** hh:mm:ss a partir de ms. */
export function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** Valor 0..100 → cor contínua vermelho (0) → amarelo (50) → verde (100). */
export function healthColor(v) {
  return `hsl(${(clamp(v, 0, 100) * 1.2).toFixed(0)} 90% 52%)`;
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

/** Remove acentos e baixa caixa, para busca. */
export const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
