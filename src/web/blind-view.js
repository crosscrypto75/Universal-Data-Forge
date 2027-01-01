
async function buildBlindView({ panel, datasets, api, el, report }) {
  const section = el('section');
  const form = el('form');
  const status = el('p');
  status.setAttribute('role', 'status');
  const history = el('section');
  section.append(el('p', t('Les consultations répétées du test final peuvent compromettre son indépendance.',
    'Repeated consultation of the final test can compromise its independence.')), form, status, history);
  panel.append(section);
  const field = (caption) => {
    const label = el('label', caption + ' ');
    const input = el('select');
    label.append(input);
    form.append(label);
    return input;
  };
  const model = field(t('Modèle entraîné', 'Trained model'));
  const dataset = field(t('Dataset verrouillé', 'Locked dataset'));
  dataset.add(new Option(t('Choisir un dataset', 'Choose a dataset'), ''));
  for (const row of datasets) dataset.add(new Option(row.name, ':' + row.folder));

  const description = el('p');
  const submit = el('button', t('Lancer l’évaluation finale', 'Run final evaluation'));
  submit.type = 'submit';
  submit.disabled = true;
  form.append(description, submit);
  const modelOptions = await api('evaluation/models');
  model.add(new Option(t('Choisir un modèle', 'Choose a model'), ''));
  for (const row of modelOptions)
    model.add(new Option([row.folder, row.classes.join(', ') || row.engine, row.sha256.slice(0, 12)].join(' · '), row.id));
  if (!modelOptions.length)
    status.textContent = t('Aucun modèle local compatible avec l’évaluation à l’aveugle.',
      'No local model is compatible with blind evaluation.');

  let current = [];
  let busy = false;
  let timer;
  let comparison = '';
  const percentage = (value) => value === null ? '—' : (value * 100).toFixed(1) + '%';
  const selection = () => modelOptions.find((row) => row.id === model.value);
  function update() {
    const chosen = selection();
    const compatible = chosen && dataset.value === ':' + chosen.folder;
    submit.disabled = busy || current.some((run) => run.status === 'running') || !compatible;
    description.textContent = !chosen ? '' : compatible
      ? t('Partition finale du modèle · ', 'Model’s locked final split · ') + chosen.splitId.slice(0, 12)
      : t('Sélectionnez le dataset verrouillé utilisé par ce modèle.', 'Select the locked dataset used by this model.');
  }
  model.onchange = () => {
    if (selection()) dataset.value = ':' + selection().folder;
    update();
  };
  dataset.onchange = update;

  function table(headers, rows) {
    const element = el('table');
    const header = el('thead');
    const title = el('tr');
    for (const text of headers) title.append(el('th', text));
    header.append(title);
    const body = el('tbody');
    for (const entries of rows) {
      const line = el('tr');
      for (const entry of entries) line.append(el('td', entry));
      body.append(line);
    }
    element.append(header, body);
    return element;
  }

  function renderRuns() {
    const opened = new Set([...history.querySelectorAll('details[open]')].map((node) => node.dataset.id));
    const filterLabel = el('label', t('Protocole comparable', 'Comparable protocol') + ' ');
    const filter = el('select');
    filter.add(new Option(t('Tous les protocoles', 'All protocols'), ''));
    for (const [id, name] of new Map(current.map((row) => [row.comparisonId, row.folder])).entries())
      filter.add(new Option(name + ' · ' + id.slice(0, 12), id));
    filter.value = comparison;
    filter.onchange = () => { comparison = filter.value; renderRuns(); };
    filterLabel.append(filter);
    history.replaceChildren(el('h2', t('Historique des évaluations', 'Evaluation history')), filterLabel);
    for (const run of current.filter((row) => !comparison || comparison === row.comparisonId)) {
      const article = el('article');
      const state = {
        running: t('En cours', 'Running'), complete: t('Terminée', 'Complete'),
        failed: t('Échec', 'Failed'), interrupted: t('Interrompue', 'Interrupted'),
      };
      article.append(el('h3', run.folder + ' · ' + state[run.status]),
        el('p', [new Date(run.startedAt).toLocaleString(), run.model.sha256.slice(0, 12),
          run.protocol.id, run.comparisonId.slice(0, 12)].join(' · ')));
      if (run.status === 'running') {
        const progress = el('progress');
        progress.value = run.completed;
        progress.max = run.total;
        progress.setAttribute('aria-label', t('Exemples évalués', 'Evaluated examples'));
        article.append(progress, el('p', run.completed + '/' + run.total));
      }
      if (run.error) article.append(el('p', run.error));
      if (run.metrics) {
        const m = run.metrics;
        const range = m.accuracyInterval95;
        article.append(el('p', [
          t('Exactitude ', 'Accuracy ') + percentage(m.accuracy),
          m.correct + '/' + m.count + t(' exemples', ' examples'),
          t('Intervalle de Wilson à 95 % ', '95% Wilson interval ') +
            percentage(range.lower) + '–' + percentage(range.upper),
          t('Inférence moyenne ', 'Mean inference ') + m.inferenceMs.mean.toFixed(3) + ' ms',
          m.kind === 'text-exact-match' ? t('Correspondance exacte', 'Exact match') :
            m.abstentionRate === null ? t('Abstention non prise en charge', 'Abstention unsupported') :
            t('Abstention ', 'Abstention ') + percentage(m.abstentionRate) + ' · ' +
              t('Exactitude des réponses retenues ', 'Accuracy on accepted responses ') + percentage(m.selectiveAccuracy),
        ].join(' · ')));
        const sparse = m.limitations.sparseClasses ?? [];
        if (m.limitations.smallSample || sparse.length)
          article.append(el('p', t('Échantillon trop petit pour généraliser ces résultats.',
            'Sample too small to generalize these results.') + (sparse.length
            ? t(' Classes peu représentées : ', ' Sparse classes: ') + sparse.join(', ') : '')));
        if (m.kind === 'text-exact-match') {
          const peak = run.measurements?.peakRssBytes;
          if (Number.isFinite(peak)) article.append(el('p', t('Pic RSS du processus ', 'Worker peak RSS ') +
            (peak / 1024 ** 2).toFixed(1) + ' MiB'));
          history.append(article);
          continue;
        }
        const detail = el('details');
        detail.dataset.id = run.id;
        detail.open = opened.has(run.id);
        if (m.criticalConfusion) {
          const c = m.criticalConfusion;
          article.append(el('p', t('Confusions suivies · ', 'Tracked confusions · ') +
            c.classes[0] + ' → ' + c.classes[1] + ': ' + c.firstAsSecond + ' / ' +
            c.classes[1] + ' → ' + c.classes[0] + ': ' + c.secondAsFirst));
        }
        detail.append(el('summary', t('Métriques par classe et matrice de confusion', 'Per-class metrics and confusion matrix')),
          table([t('Classe', 'Class'), t('Exemples', 'Examples'), t('Précision', 'Precision'), t('Rappel', 'Recall'), 'F1'],
            m.perClass.map((row) => [row.name, row.support, percentage(row.precision), percentage(row.recall), percentage(row.f1)])),
          table([t('Référence / prédiction', 'Reference / prediction'), ...m.confusionMatrix.classes,
            ...(m.confusionMatrix.abstained ? [t('Abstention', 'Abstained')] : [])],
            m.confusionMatrix.cells.map((row, i) => [m.confusionMatrix.classes[i], ...row,
              ...(m.confusionMatrix.abstained ? [m.confusionMatrix.abstained[i]] : [])])));
        article.append(detail);
      }
      history.append(article);
    }
    if (!current.length) history.append(el('p', t('Aucune évaluation enregistrée.', 'No evaluations recorded.')));
    update();
  }

  async function refresh() {
    clearTimeout(timer);
    current = await api('evaluation/runs');
    if (!section.isConnected) return;
    renderRuns();
    if (current.some((run) => run.status === 'running'))
      timer = setTimeout(() => refresh().catch(report), 750);
  }

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const picked = selection();
    busy = true;
    status.textContent = '';
    update();
    try {
      await api('evaluation/runs', { folder: dataset.value.slice(1), modelId: picked.id, modelSha256: picked.sha256 });
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      update();
    }
  };
  await refresh();
}
