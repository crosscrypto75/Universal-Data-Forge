﻿async function buildAiConnectionsView({ panel, api, el, button }) {
  const section = el('section');
  panel.append(section);
  const providerList = el('ul');
  const settings = el('form');
  const connection = el('p');
  const status = el('p');
  status.setAttribute('role', 'status');
  const enabled = el('input');
  enabled.type = 'checkbox';
  const port = el('input');
  Object.assign(port, { type: 'number', min: 1024, max: 65535, required: true });
  const model = el('select');
  const prompt = el('textarea');
  const permission = el('input');
  permission.type = 'checkbox';
  const details = el('p');
  const response = el('pre');
  const history = el('ol');
  const label = (title, input) => { const node = el('label', title + ' '); node.append(input); return node; };
  const errors = {
    network: t('Service local inaccessible', 'Local service unreachable'),
    'model-changed': t('Modèle absent ou révision modifiée', 'Model missing or revision changed'),
    'remote-model': t('Modèle distant non autorisé', 'Remote model disallowed'),
    'cloud-mode': t('Le mode sans cloud doit être vérifié', 'Cloud-disabled mode must be verified'),
    'model-size': t('Modèle au-delà de la limite de 1 Gio ou taille inconnue', 'Model exceeds the 1 GiB limit or size is unknown'),
    capability: t('Génération de texte non déclarée', 'Text generation not reported'),
    timeout: t('Délai dépassé', 'Time limit exceeded'),
    cancelled: t('Annulé', 'Cancelled'),
    upstream: t('Requête refusée par Ollama', 'Request rejected by Ollama'),
    unauthorized: t('Accès refusé par Ollama', 'Access denied by Ollama'),
    'invalid-response': t('Réponse incompatible', 'Incompatible response'),
    'response-limit': t('Réponse trop volumineuse', 'Response exceeds the size limit'),
    'not-found': t('Opération Ollama indisponible', 'Ollama operation unavailable'),
    internal: t('Erreur locale', 'Local error'),
  };
  const statusNames = {
    running: t('En cours', 'Running'), interrupted: t('Interrompu', 'Interrupted'),
    complete: t('Terminé', 'Complete'), cancelled: errors.cancelled, failed: t('Échec', 'Failed'),
    disabled: t('Désactivée', 'Disabled'), reachable: t('Service détecté', 'Service detected'),
    unavailable: t('Indisponible', 'Unavailable'), untested: t('Non testée', 'Untested'),
  };
  let snapshot, selected, busy = false, running = false;
  const errorText = (code) => errors[code] ?? errors.internal;
  async function operating(action) {
    busy = true;
    status.textContent = '';
    sync();
    try { await action(); }
    catch (error) { status.textContent = error.message; }
    finally { busy = false; running = false; sync(); }
  }

  settings.append(label(t('Activer la connexion Ollama locale', 'Enable local Ollama connection'), enabled),
    label(t('Port sur 127.0.0.1', 'Port on 127.0.0.1'), port));
  const save = button(settings, t('Enregistrer la connexion', 'Save connection'), () => operating(async () => {
    if (!settings.reportValidity()) return;
    await api('ai/settings', { enabled: enabled.checked, port: Number(port.value) });
    await refresh(true);
  }));
  section.append(providerList, settings, connection);
  const test = button(section, t('Tester Ollama et détecter les modèles', 'Test Ollama and discover models'), () => operating(async () => {
    await api('ai/test', {});
    await refresh(true);
  }));
  section.append(label(t('Modèle détecté', 'Discovered model'), model), details,
    label(t('Prompt simple', 'Simple prompt'), prompt),
    label(t('Autoriser cet envoi au service Ollama local', 'Authorize this request to the local Ollama service'), permission));
  const infer = button(section, t('Lancer l’inférence', 'Run inference'), () => operating(async () => {
    running = true;
    response.textContent = '';
    sync();
    const result = await api('ai/infer', { model: selected.id, digest: selected.digest, prompt: prompt.value, confirmLocal: permission.checked });
    response.textContent = result.output ?? '';
    status.textContent = result.error ? errorText(result.error) : statusNames.complete;
    permission.checked = false;
    await refresh(false);
  }));
  const stop = button(section, t('Annuler l’inférence', 'Cancel inference'), async () => {
    stop.disabled = true;
    try { await api('ai/cancel', {}); }
    catch (error) { status.textContent = error.message; }
  });
  section.append(status, response, el('h2', t('Historique local des essais', 'Local trial history')), history);

  function sync() {
    save.disabled = busy;
    test.disabled = busy || !snapshot?.connection.enabled;
    model.disabled = busy || model.options.length < 2;
    prompt.disabled = !selected?.inference || busy;
    permission.disabled = prompt.disabled;
    infer.disabled = prompt.disabled || !permission.checked || !prompt.value.trim() ||
      new TextEncoder().encode(prompt.value).length > snapshot.limits.promptBytes;
    stop.disabled = !running;
  }
  async function refresh(reset) {
    snapshot = await api('ai/connections');
    const { providers, connection: state, history: trials } = snapshot;
    providerList.replaceChildren(...providers.map((entry) => el('li', entry.name + ' · ' +
      (entry.id === 'ollama' ? statusNames[state.status] : statusNames.unavailable))));
    connection.textContent = [state.host + ':' + state.port, state.observed?.version, statusNames[state.status],
      state.observed?.error && errorText(state.observed.error),
      state.observed?.status === 'reachable' && !state.observed.localOnly ? errors['cloud-mode'] : '',
      state.observed?.truncated ? t('Liste limitée aux 100 premiers modèles', 'List capped at the first 100 models') : ''].filter(Boolean).join(' · ');
    if (reset) {
      enabled.checked = state.enabled;
      port.value = state.port;
      selected = null;
      details.textContent = '';
      model.replaceChildren(new Option(t('Sélectionner un modèle', 'Choose a model'), ''),
        ...(state.observed?.models ?? []).map((row) => {
          const option = new Option(row.id + ' · ' + row.digest.slice(0, 12), row.digest);
          option.dataset.model = row.id;
          option.disabled = row.locality === 'remote';
          return option;
        }));
      model.value = '';
    }
    history.replaceChildren(...trials.map((entry) => el('li', [
      new Date(entry.date).toLocaleString(), entry.model, entry.digest.slice(0, 12), statusNames[entry.status],
      entry.durationMs == null ? null : entry.durationMs + ' ms',
      entry.error && errorText(entry.error),
    ].filter(Boolean).join(' · '))));
    sync();
  }
  model.onchange = () => operating(async () => {
    selected = null;
    permission.checked = false;
    details.textContent = '';
    if (!model.value) return;
    const found = await api('ai/model', { model: model.selectedOptions[0].dataset.model, digest: model.value });
    if (found.error) { status.textContent = errorText(found.error); return; }
    selected = found.model;
    details.textContent = [selected.family, selected.format, selected.parameterSize, selected.quantization,
      Number.isSafeInteger(selected.bytes) ? (selected.bytes / 1048576).toFixed(1) + ' MiB' : '',
      selected.reported.length ? t('Déclaré par Ollama', 'Reported by Ollama') + ' · ' + selected.reported.join(', ') : '',
      selected.blocked && errorText(selected.blocked)].filter(Boolean).join(' · ');
  });
  prompt.oninput = permission.onchange = sync;
  await refresh(true);
}
