export function selectRoute(search, { lab, native }) {
  const params = new URLSearchParams(search);
  const useLab = lab && !params.has('mock');
  const profileId = params.get('perfil');
  const testSession = params.get('ensaio');
  if (useLab) {
    if (params.has('offline')) return { page: 'offline', profileId: params.get('offline') };
    if (testSession === '') return { page: 'test-login' };
    if (!profileId && !testSession && !params.has('consulta')) return { page: 'profiles' };
  }
  return {
    page: 'dashboard', useLab, profileId, testSession,
    useMock: !(useLab || native) || params.has('mock'),
    autostart: params.has('autostart'),
  };
}
