let nextLabId = 1;

export async function requestLabCommand(cmd, args = {}) {
  const id = nextLabId++;
  const response = JSON.parse(await postLabCommand(
    { v: 1, kind: 'command', id, cmd, args }, AbortSignal.timeout(8000),
  ));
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
  });
  if (!response.ok) throw new Error('O Core Rust local não respondeu.');
  return response.text();
}

export function installLabTransport(profileId = null, testSession = null) {
  let receive;
  window.nativeCore = {
    onMessage(callback) { receive = callback; },
    async postMessage(message) {
      const command = JSON.parse(message);
      const { id } = command;
      if (profileId && ['session.hello', 'state.snapshot'].includes(command.cmd)) {
        command.args.profileId = profileId;
      }
      if (testSession) command.args.testSession = testSession;
      try {
        receive(await postLabCommand(command, AbortSignal.timeout(3800)));
      } catch {
        receive(JSON.stringify({
          v: 1, kind: 'response', id, ok: false,
          error: { code: 'TRANSPORT', message: 'O Core Rust local não respondeu.' },
        }));
      }
    },
  };
}
