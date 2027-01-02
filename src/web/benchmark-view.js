
async function buildBenchmarkView({ panel, api, el, button, report }) {
  const section = el('section');
  const warning = el('p', t(
    'Consulter plusieurs fois le test final peut orienter indirectement les choix de modèles et compromettre son indépendance.',
    'Repeatedly consulting the final test can indirectly guide model choices and compromise its independence.'));
  warning.setAttribute('role', 'note');
  panel.append(section);
  section.append(warning);
  const [registry, models] = await Promise.all([api('benchmarks/registry'), api('evaluation/models')]);
  if (!section.isConnected) return;
  const domains = {
    'image-classification': t('Classification d’images', 'Image classification'),
    'document-recognition': t('Reconnaissance de documents', 'Document recognition'),
    code: t('Code', 'Code'), 'text-reasoning': t('Texte et raisonnement', 'Text and reasoning'),
    'text-exact-match': t('Correspondance exacte de texte', 'Text exact match'),
    audio: 'Audio', 'structured-data': t('Données structurées', 'Structured data'), other: t('Autres domaines', 'Other domains'),
  };
  const protocolName = (item) => domains[item.domain] +
    (item.id.includes('resnet18') ? ' · ResNet-18' : '') +
    (item.id.includes('selective') ? t(' avec abstention', ' with abstention') : '') + ' v' + item.version;
  const judges = {
    deterministic: t('Déterministe', 'Deterministic'), human: t('Humain', 'Human'), model: t('Modèle évaluateur', 'Model judge'),
  };
  const unavailable = t('Indisponible', 'Unavailable');
  const detail = el('details');
  detail.append(el('summary', t('Registre des protocoles et juges', 'Protocol and judge registry')));
  for (const item of registry.protocols)
    detail.append(el('p', [protocolName(item),
      judges[item.judge], item.available ? t('Disponible', 'Available') : unavailable].join(' · ')));
  detail.append(el('p', registry.judges.map((judge) => judges[judge.id] + ' · ' +
    (judge.available ? t('Disponible', 'Available') : unavailable)).join(' / ')));
  section.append(detail);
  buildRecipeComparison({ section, api, el, button });

  const form = el('form');
  const protocol = el('select'), folder = el('select');
  const field = (caption, node) => {
    const label = el('label', caption + ' ');
    label.append(node);
    form.append(label);
    return node;
  };
  field(t('Protocole', 'Protocol'), protocol);
  for (const spec of registry.protocols) {
    const option = new Option(protocolName(spec), spec.id);
    option.disabled = !spec.available;
    protocol.add(option);
  }
  field(t('Dataset verrouillé', 'Locked dataset'), folder);
  folder.add(new Option(t('Choisir un dataset', 'Choose a dataset'), ''));
  for (const item of new Set(models.map((row) => row.folder))) folder.add(new Option(item, ':' + item));
  const modelChoices = el('fieldset');
  form.append(modelChoices);
  const acknowledgement = field(t('Je comprends la limite liée aux consultations répétées', 'I understand the repeated consultation limit'),
    el('input'));
  acknowledgement.type = 'checkbox';
  const submit = el('button', t('Évaluer les modèles sélectionnés', 'Evaluate selected models'));
  submit.type = 'submit';
  form.append(submit);
  const status = el('p');
  status.setAttribute('role', 'status');
  const batchHistory = el('section');
  const results = el('section');
  const controls = el('div');
  const reportView = el('section');
  section.append(form, status, batchHistory, results, controls, reportView);

  let picked = [], runs = [], evaluations = [], timer, busy = false, compared = null;
  let resultSelection = new Set();
  const checked = () => picked.filter((row) => row.box.checked).map((row) => row.model);
  const percent = (n) => (100 * n).toFixed(1) + '%';
  const selectedModelName = (row) => row.sha256.slice(0, 12) + ' · ' + new Date(row.finishedAt).toLocaleString();

  function selectionChanged() {
    const selected = checked();
    submit.disabled = busy || runs.some((run) => run.status === 'running') || !acknowledgement.checked ||
      selected.length < 2 || selected.length > 8 || new Set(selected.map((row) => row.sha256)).size !== selected.length;
    compareButton.disabled = describeButton.disabled = resultSelection.size < 2 || resultSelection.size > 8;
    jsonButton.disabled = csvButton.disabled = !compared;
  }
  folder.onchange = () => {
    picked = [];
    modelChoices.replaceChildren(el('legend', t('Modèles CPU, 2 à 8', 'CPU models, 2 to 8')));
    const descriptor = registry.protocols.find((item) => item.id === protocol.value);
    for (const model of models.filter((row) => ':' + row.folder === folder.value && row.protocolId === descriptor?.blindProtocol)) {
      const label = el('label', selectedModelName(model) + ' ');
      const box = el('input');
      box.type = 'checkbox';
      box.onchange = selectionChanged;
      label.prepend(box);
      modelChoices.append(label);
      picked.push({ model, box });
    }
    if (!picked.length) modelChoices.append(el('p', t('Choisissez un dataset avec des modèles entraînés.',
      'Choose a dataset with trained models.')));
    selectionChanged();
  };
  protocol.onchange = folder.onchange;
  acknowledgement.onchange = selectionChanged;

  const describeButton = button(controls, t('Décrire le test final', 'Describe final test'), async () => {
    const data = await api('benchmarks/describe-final', { ids: [...resultSelection] });
    reportView.replaceChildren(renderModelComparison(data, el));
  }, true);
  const compareButton = button(controls, t('Comparer les résultats', 'Compare results'), async () => {
    const ids = [...resultSelection];
    const next = await api('benchmarks/compare', { ids });
    compared = { ids, report: next };
    renderReport(next);
    selectionChanged();
  }, true);
  async function exportResult(format) {
    const response = await fetch('/api/benchmarks/export', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: compared.ids, format }),
    });
    if (!response.ok) throw Error((await response.json()).error);
    const url = URL.createObjectURL(await response.blob());
    const link = el('a');
    link.href = url;
    link.download = 'ufd-benchmark.' + format;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  const jsonButton = button(controls, 'Export JSON', () => exportResult('json'), true);
  const csvButton = button(controls, 'Export CSV', () => exportResult('csv'), true);

  function matrixTable(headings, rows) {
    const table = el('table');
    const header = el('thead');
    const titles = el('tr');
    for (const heading of headings) titles.append(el('th', heading));
    header.append(titles);
    const body = el('tbody');
    for (const values of rows) {
      const row = el('tr');
      for (const value of values) row.append(el('td', value));
      body.append(row);
    }
    table.append(header, body);
    return table;
  }

  function metricText(metric) {
    if (metric.state === 'unavailable') return metric.reason === 'below-timer-resolution'
      ? t('Sous la résolution du compteur', 'Below timer resolution') : unavailable;
    if (metric.unit === 'ratio') return percent(metric.value);
    if (metric.unit === 'bytes') return (metric.value / 1024 ** 2).toFixed(1) + ' MiB';
    if (metric.unit === 'ms') return metric.value.toFixed(3) + ' ms';
    return String(metric.value);
  }

  function renderReport(value) {
    const keys = {
      accuracy: t('Exactitude', 'Accuracy'), samples: t('Échantillons', 'Samples'),
      correct: t('Correspondances exactes', 'Exact matches'),
      macroPrecision: t('Précision macro', 'Macro precision'), macroRecall: t('Rappel macro', 'Macro recall'),
      macroF1: 'Macro F1', inferenceTotalMs: t('Inférence totale', 'Total inference'),
      latencyMeanMs: t('Latence moyenne', 'Mean latency'), latencyP50Ms: 'P50', latencyP95Ms: 'P95',
      evaluationWallMs: t('Durée du passage d’évaluation', 'Evaluation pass duration'), inferenceCpuMs: t('Temps CPU inférence', 'Inference CPU time'),
      sampledPeakRssBytes: t('RAM RSS maximale observée', 'Maximum observed resident RAM'),
      peakRssBytes: t('Pic RSS du processus', 'Worker peak RSS'),
      gpuTimeMs: 'GPU', vramBytes: 'VRAM', abstentionRate: t('Abstention', 'Abstention'),
      selectiveAccuracy: t('Exactitude des réponses retenues', 'Accuracy on accepted responses'),
      accuracyLower95: t('Wilson 95 % borne basse', 'Wilson 95% lower bound'),
      accuracyUpper95: t('Wilson 95 % borne haute', 'Wilson 95% upper bound'),
    };
    const timing = {
      undocumented: t('Conditions historiques incomplètes. Comparaison de vitesse non établie.',
        'Historical conditions are incomplete. Speed comparability is unverified.'),
      different: t('Conditions matérielles différentes. Comparez les scores de qualité uniquement.',
        'Hardware conditions differ. Compare quality scores only.'),
      'concurrent-training': t('Entraînement concurrent observé. Les temps mesurés ne sont pas comparables.', 'Concurrent training observed. Measured timings are not comparable.'),
      'matched-recorded-conditions': t('Conditions enregistrées concordantes. La charge externe peut varier.',
        'Recorded conditions match. External workload may vary.'),
    };
    const rows = value.results;
    const header = rows.map((row) => row.model.sha256.slice(0, 12));
    const chart = el('div');
    for (const [i, row] of rows.entries()) {
      const label = el('label', header[i] + ' · ' + metricText(row.summary.accuracy) + ' ');
      const bar = el('meter');
      bar.min = 0;
      bar.max = 1;
      bar.value = row.summary.accuracy.value;
      label.append(bar);
      chart.append(label, el('br'));
    }
    reportView.replaceChildren(el('h2', t('Comparaison', 'Comparison')),
      el('p', value.benchmark.id + ' · ' + value.comparisonId.slice(0, 12)),
      el('p', timing[value.comparability.timing]),
      el('p', t('Wilson et ses bornes sont des estimations. Les macros moyennent les classes dont la mesure est définie.',
        'Wilson bounds are estimates. Macro scores average classes with a defined measurement.')),
      el('h3', t('Exactitude par modèle', 'Accuracy by model')), chart,
      matrixTable([t('Mesure', 'Metric'), ...header], Object.entries(keys).filter(([id]) => rows.some((row) => id in row.summary)).map(([id, name]) =>
        [name, ...rows.map((row) => metricText(row.summary[id]))])));
    if (value.comparability.timing === 'matched-recorded-conditions') {
      const latency = el('div');
      const ceiling = Math.max(0.001, ...rows.map((row) => row.summary.latencyMeanMs.value));
      for (const [i, row] of rows.entries()) {
        const label = el('label', header[i] + ' · ' + metricText(row.summary.latencyMeanMs) + ' ');
        const bar = el('meter');
        bar.min = 0;
        bar.max = ceiling;
        bar.value = row.summary.latencyMeanMs.value;
        label.append(bar);
        latency.append(label, el('br'));
      }
      reportView.append(el('h3', t('Latence moyenne par modèle', 'Mean latency by model')), latency);
    }
    for (const [i, row] of rows.entries()) {
      const detail = el('details');
      const h = row.conditions;
      const c = row.model.config;
      detail.append(el('summary', t('Versions et conditions · ', 'Versions and conditions · ') + header[i]),
        el('p', [
          row.model.engine + ' v' + row.model.engineVersion, 'SHA-256 ' + row.model.sha256,
          t('Époques ', 'Epochs ') + (c.epochs ?? unavailable), t('Lot ', 'Batch ') + (c.batchSize ?? unavailable),
          t('Taux ', 'Rate ') + (c.learningRate ?? unavailable), t('Graine ', 'Seed ') + (c.seed ?? unavailable),
        ].join(' · ')),
        el('p', [h.cpu, h.arch, h.platform, h.osRelease, h.node && 'Node ' + h.node,
          h.threads && h.threads + t(' fils', ' threads'),
          h.ramBytes && metricText({ state: 'measured', unit: 'bytes', value: h.ramBytes }) + t(' de RAM', ' RAM'),
          h.freeRamBytesAtStart != null && metricText({ state: 'measured', unit: 'bytes', value: h.freeRamBytesAtStart }) +
            t(' libres au départ', ' free at start')].filter(Boolean).join(' · ') || unavailable));
      if (row.confusionMatrix) detail.append(
        matrixTable([t('Référence / prédiction', 'Reference / prediction'), ...row.confusionMatrix.classes,
          ...(row.confusionMatrix.abstained ? [t('Abstention', 'Abstained')] : [])],
          row.confusionMatrix.cells.map((line, n) => [row.confusionMatrix.classes[n], ...line,
            ...(row.confusionMatrix.abstained ? [row.confusionMatrix.abstained[n]] : [])])),
        matrixTable([t('Classe', 'Class'), t('Précision', 'Precision'), t('Rappel', 'Recall'), 'F1', 'N'],
          row.perClass.map((entry) => [entry.name, entry.precision === null ? unavailable : percent(entry.precision),
            entry.recall === null ? unavailable : percent(entry.recall), entry.f1 === null ? unavailable : percent(entry.f1), entry.support])));
      if (row.limitations.smallSample || row.limitations.sparseClasses?.length)
        detail.append(el('p', t('Échantillon trop réduit pour une conclusion générale.',
          'The sample is too small for a general conclusion.')));
      reportView.append(detail);
    }
  }

  function renderResults() {
    results.replaceChildren(el('h2', t('Résultats à sélectionner', 'Selectable results')));
    for (const result of evaluations.filter((row) => row.status === 'complete')) {
      const label = el('label', [result.folder, result.model.sha256.slice(0, 12), percent(result.metrics.accuracy),
        result.comparisonId.slice(0, 12), new Date(result.finishedAt).toLocaleString()].join(' · '));
      const box = el('input');
      box.type = 'checkbox';
      box.checked = resultSelection.has(result.id);
      box.onchange = () => {
        if (box.checked) resultSelection.add(result.id);
        else resultSelection.delete(result.id);
        compared = null;
        reportView.replaceChildren();
        selectionChanged();
      };
      label.prepend(box);
      results.append(label, el('br'));
    }
  }

  async function refresh() {
    clearTimeout(timer);
    [runs, evaluations] = await Promise.all([api('benchmarks/runs'), api('evaluation/runs')]);
    if (!section.isConnected) return;
    batchHistory.replaceChildren(el('h2', t('Historique des benchmarks', 'Benchmark history')));
    const labels = { running: t('En cours', 'Running'), complete: t('Terminé', 'Complete'), failed: t('Échec', 'Failed'),
      interrupted: t('Interrompu', 'Interrupted') };
    for (const run of runs) {
      const row = el('article');
      row.append(el('p', [run.folder, labels[run.status], run.completed + '/' + run.models.length,
        new Date(run.startedAt).toLocaleString(), run.error].filter(Boolean).join(' · ')));
      if (run.status === 'complete' && run.evaluations.length >= 2)
        button(row, t('Sélectionner les résultats de ce benchmark', 'Select results from this benchmark'), () => {
          resultSelection = new Set(run.evaluations);
          compared = null;
          reportView.replaceChildren();
          renderResults();
          selectionChanged();
        });
      if (run.report) button(row, t('Consulter le rapport enregistré', 'View saved benchmark report'), async () => {
        const saved = await api('benchmarks/runs/' + run.id);
        compared = null;
        renderReport(saved.report);
        selectionChanged();
      });
      if (run.aggregation === 'withheld') row.append(el('p', t('Évaluations terminées. Comparaison non produite.',
        'Evaluations completed. Comparison withheld.') + ' ' + run.aggregationReason));
      batchHistory.append(row);
    }
    renderResults();
    selectionChanged();
    if (runs.some((run) => run.status === 'running')) timer = setTimeout(() => refresh().catch(report), 750);
  }

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    busy = true;
    status.textContent = '';
    selectionChanged();
    try {
      await api('benchmarks/runs', { protocolId: protocol.value, folder: folder.value.slice(1),
        acknowledgeFinalTest: acknowledgement.checked,
        models: checked().map((row) => ({ modelId: row.id, modelSha256: row.sha256 })) });
      acknowledgement.checked = false;
      await refresh();
    } catch (error) { status.textContent = error.message; }
    finally { busy = false; selectionChanged(); }
  };
  folder.onchange();
  await refresh();
}

function renderModelComparison(report, el) {
  const view = el('section');
  const final = report.protocol.stage === 'final-test';
  view.append(el('h3', final ? t('Test final · descriptif', 'Final test · descriptive') :
    t('Comparaison de recettes · validation', 'Recipe comparison · validation')));
  view.append(el('p', report.protocol.id + ' · ' + report.reportId.slice(0, 12)));
  const rows = el('ul');
  for (const candidate of report.candidates) {
    const placement = report.selection?.ranking.findIndex((row) => row.id === candidate.id) ?? -1;
    const scientific = report.acceptance?.find((row) => row.id === candidate.id)?.status;
    const compatible = report.hardwareCompatibility?.find((row) => row.id === candidate.id)?.status;
    const blockers = report.promotion?.find((row) => row.id === candidate.id)?.blockers ?? [];
    const measured = Object.entries(candidate.metrics).map(([key, value]) =>
      key + ' ' + (value.statistics?.mean?.toPrecision(4) ?? t('indisponible', 'unavailable')));
    rows.append(el('li', [candidate.model.id, candidate.id.slice(0, 12),
      candidate.distinctSeeds + ' ' + t('graines', 'seeds'), ...measured,
      placement >= 0 ? t('Rang exploratoire ', 'Exploratory rank ') + (placement + 1) : '',
      scientific ? t('Critère scientifique ', 'Scientific criterion ') + scientific : '',
      compatible ? t('Compatibilité matérielle ', 'Hardware compatibility ') + compatible : '',
      ...candidate.qualifications, ...blockers].filter(Boolean).join(' · ')));
  }
  for (const run of report.runs.filter((item) => item.status !== 'comparable'))
    rows.append(el('li', [run.id, run.status, ...run.reasons].join(' · ')));
  for (const entry of report.selection?.excluded ?? [])
    rows.append(el('li', [entry.id, t('Hors classement', 'Outside ranking'), ...(entry.violated ?? [])].join(' · ')));
  view.append(rows);
  if (!final) view.append(el('p', t('Le classement exploratoire requiert une décision humaine.',
    'Exploratory ranking requires a human decision.')));
  return view;
}

function buildRecipeComparison({ section, api, el, button }) {
  const pane = el('details');
  pane.append(el('summary', t('Comparer les recettes sur validation', 'Compare validation recipes')));
  const list = el('fieldset');
  const output = el('section'); output.setAttribute('aria-live', 'polite');
  const history = el('select'); history.setAttribute('aria-label', t('Rapport enregistré', 'Saved report'));
  const field = (title, input) => {
    const label = el('label', title + ' '); label.append(input); pane.append(label); return input;
  };
  const metric = field(t('Métrique scientifique', 'Scientific metric'), el('select'));
  for (const [value, label] of [['accuracy', t('Exactitude', 'Accuracy')],
      ['token_accuracy', t('Exactitude des tokens', 'Token accuracy')]]) metric.add(new Option(label, value));
  const minimum = field(t('Minimum scientifique (0–1, facultatif)', 'Scientific minimum (0–1, optional)'), el('input'));
  Object.assign(minimum, { type: 'number', min: 0, max: 1, step: 'any' });
  const modelLimit = field(t('Taille maximale du modèle (Mio, facultatif)', 'Maximum model size (MiB, optional)'), el('input'));
  Object.assign(modelLimit, { type: 'number', min: 0, step: 'any' });
  const rank = field(t('Afficher le classement exploratoire', 'Show exploratory ranking'), el('input')); rank.type = 'checkbox';
  let options = [];
  const checked = () => [...list.querySelectorAll('input:checked')].map(({ value }) => value);
  const update = () => { compare.disabled = checked().length < 2 || checked().length > 16; };
  function show(result) {
    const report = renderModelComparison(result.report, el);
    const historical = result.analysisRights;
    const current = result.currentRights ?? historical;
    report.append(el('p', t('Droits lors de l’analyse', 'Rights at analysis time') + ' · ' +
      (historical?.checkedAt ?? t('non enregistrés', 'not recorded'))));
    if (current) report.append(el('p', t('Droit d’analyse actuel', 'Current analysis right') + ' · ' +
      (current.analysis.denied ? t('refusé', 'denied') : current.analysis['review-required'] ?
        t('à vérifier', 'requires review') : t('autorisé', 'allowed')) + ' · ' + current.checkedAt));
    output.replaceChildren(report);
  }
  function addReport(id) {
    if (![...history.options].some((option) => option.value === id)) history.add(new Option(id.slice(0, 12), id));
  }
  async function load() {
    const data = await api('benchmarks/recipes');
    const selected = new Set(checked());
    options = data.runs;
    list.replaceChildren(el('legend', t('Entraînements authentifiés (2 à 16)', 'Authenticated runs (2 to 16)')));
    for (const row of options) {
      const label = el('label', [row.folder, row.engine, row.seed, row.sha256.slice(0, 10)].join(' · '));
      const box = el('input'); Object.assign(box, { type: 'checkbox', value: row.id, checked: selected.has(row.id) });
      box.onchange = update; label.prepend(box); list.append(label, el('br'));
    }
    for (const id of data.reports) addReport(id);
    update();
  }
  pane.append(list);
  button(pane, t('Charger les entraînements', 'Load training runs'), load);
  const compare = button(pane, t('Comparer sur validation', 'Compare on validation'), async () => {
    if (!minimum.reportValidity() || !modelLimit.reportValidity()) return;
    const result = await api('benchmarks/recipes', { ids: checked(),
      ...(minimum.value ? { acceptance: [{ metric: metric.value, min: Number(minimum.value) }] } : {}),
      ...(modelLimit.value ? { hardware: { maxModelBytes: Math.floor(Number(modelLimit.value) * 1024 ** 2) } } : {}),
      ...(rank.checked ? { criteria: [{ metric: metric.value, weight: 1 }] } : {}) });
    addReport(result.id); history.value = result.id; reopen.disabled = false;
    show(result);
  }, true);
  history.add(new Option(t('Choisir un rapport', 'Choose a report'), ''));
  pane.append(history);
  const reopen = button(pane, t('Ouvrir le rapport', 'Open report'), async () => {
    const result = await api('benchmarks/recipes/' + history.value);
    show(result);
  }, true);
  history.onchange = () => { reopen.disabled = !history.value; };
  pane.append(output); section.append(pane);
}
