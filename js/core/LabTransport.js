import timeouts from '../../data/command-timeouts.json' with { type: 'json' };
import { operationArgs } from './CoreBridge.js';

let nextLabId = 1;

export async function requestLabCommand(cmd, args = {}) {
  const id = nextLabId++;
  args = operationArgs(args, timeouts.transportMs);
  let response;
  try {
    response = JSON.parse(await postLabCommand(
      { v: 1, kind: 'command', id, cmd, args }, AbortSignal.timeout(timeouts.transportMs),
    ));
  } catch (error) {
    void postLabCommand({
      v: 1, kind: 'command', id: nextLabId++, cmd: 'session.cancel',
      args: { operationId: args.operationId, deadlineMs: args.deadlineMs },
    }, AbortSignal.timeout(timeouts.transportMs)).catch(() => {});
    throw error;
  }
  if (response.id !== id || !response.ok) {
    throw new Error(response.error?.message ?? 'Resposta inválida do Core.');
  }
  return response.result;
}

export async function postLabCommand(command, signal) {
  const response = await fetch('/core/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    signal,
  }).catch(error => {
    throw new Error(signal.aborted
      ? 'Transporte HTTP: a requisição excedeu o tempo de resposta.'
      : 'Transporte HTTP: falha ao comunicar com o Core local.', { cause: error });
  });
  if (!response.ok) throw new Error(`Transporte HTTP: resposta ${response.status} do Core local.`);
  return response.text();
}

export function watchLabEvents({ profileId, after, onEvent, onStatus, poll }) {
  let streaming = false;
  const setStreaming = (active) => {
    streaming = active;
    onStatus(active);
  };
  setStreaming(false);
  const timer = setInterval(() => { if (!streaming) void poll(); }, 3000);
  const query = new URLSearchParams({ after: String(after) });
  if (profileId) query.set('profileId', profileId);
  const source = typeof EventSource === 'function' ? new EventSource('/core/events?' + query) : null;
  if (!source) return () => clearInterval(timer);
  source.onopen = () => setStreaming(true);
  // EventSource retries transient failures and sends the last delivered ID.
  // While it reconnects, the Tower can still use session.poll.
  source.onerror = () => setStreaming(false);
  source.onmessage = ({ data }) => {
    let event;
    try { event = JSON.parse(data); } catch { return; }
    if (event?.v === 1 && event.kind === 'event') onEvent(event);
  };
  return () => {
    clearInterval(timer);
    source.close();
  };
}

export function installLabTransport(profileId = null, testSession = null) {
  let receive;
  window.nativeCore = {
    onMessage(callback) { receive = callback; },
    async postMessage(message) {
      const command = JSON.parse(message);
      const { id } = command;
      if (profileId && ['session.hello', 'state.snapshot', 'session.poll'].includes(command.cmd)) {
        command.args.profileId = profileId;
      }
      if (testSession) command.args.testSession = testSession;
      try {
        receive(await postLabCommand(command, AbortSignal.timeout(timeouts.transportMs)));
      } catch (error) {
        receive(JSON.stringify({
          v: 1, kind: 'response', id, ok: false,
          error: { code: 'TRANSPORT', message: error.message },
        }));
      }
    },
  };
  return events => events.forEach(event => receive(event));
}
