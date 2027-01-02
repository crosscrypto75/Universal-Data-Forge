function buildExperimentPlans({ section, api, el, button }) {
  const pane = el('details');
  pane.append(el('summary', t('Plans d’expériences', 'Experiment plans')));
  section.append(pane);
  const form = el('form'), status = el('p'), result = el('section'), saved = el('select');
  status.setAttribute('role', 'status');
  saved.setAttribute('aria-label', t('Plans enregistrés', 'Saved plans'));
  pane.append(saved, status, form, result);
  const control = (title, tag, value = '') => {
    const node = el(tag), label = el('label', title + ' ');
    label.append(node); form.append(label); node.value = value; return node;
  };
  const objective = control(t('Objectif', 'Objective'), 'input');
  objective.required = true;
  const dataset = control(t('Dataset et version', 'Dataset and version'), 'select');
  const model = control(t('Modèle et révision', 'Model and revision'), 'select');
  const provider = control(t('Fournisseur', 'Provider'), 'select');
  provider.add(new Option(t('Local', 'Local'), 'local')); provider.add(new Option('SSH', 'private-server'));
  const device = control(t('Appareil exact', 'Exact device'), 'select');
  const protocol = control(t('Protocole de validation', 'Validation protocol'), 'select');
  protocol.add(new Option('validation/v1', 'validation/v1'));
  const strategy = control(t('Stratégie', 'Strategy'), 'select');
  const space = control(t('Paramètres (JSON)', 'Parameters (JSON)'), 'textarea',
    JSON.stringify({ epochs: { type: 'int', values: [2, 4] }, batchSize: { type: 'int', values: [2] } }));
  const parameters = control(t('Options de stratégie (JSON)', 'Strategy options (JSON)'), 'textarea', '{}');
  const classes = control(t('Classes facultatives (JSON)', 'Optional classes (JSON)'), 'input');
  const seeds = control(t('Graines et répétitions (JSON)', 'Seeds and repeats (JSON)'), 'input', '[17, 31]');
  const hardware = control(t('Limites matérielles en octets (JSON)', 'Hardware limits in bytes (JSON)'), 'textarea',
    JSON.stringify({ maxRamBytes: 8589934592, storageBytes: 10737418240 }));
  const budget = control(t('Budgets (JSON)', 'Budgets (JSON)'), 'textarea',
    JSON.stringify({ maxExperiments: 4, maxExperimentSeconds: 120, maxCampaignSeconds: 480,
      maxConcurrent: 1, maxCost: { amount: 0, currency: 'EUR' } }));
  const stopping = control(t('Conditions d’arrêt (JSON)', 'Stop conditions (JSON)'), 'textarea', '[]');
  const create = el('button', t('Préparer le plan', 'Prepare plan'));
  create.type = 'submit'; create.disabled = true; form.append(create);
  let options;
  async function handle(task) {
    try { status.textContent = ''; await task(); }
    catch (error) { status.textContent = error.message; }
  }
  async function refresh(selected = '') {
    saved.replaceChildren(new Option(t('Ouvrir un plan enregistré', 'Open a saved plan'), ''));
    for (const row of await api('experiments')) saved.add(new Option(row.objective + ' · ' + (row.frozen ? t('approbation historique', 'historical approval') : row.state), row.id));
    saved.value = selected;
  }
  async function probe() {
    create.disabled = true;
    device.replaceChildren();
    const requested = provider.value;
    const { inventory } = await api('compute/inventory?' + new URLSearchParams({ provider: requested }));
    if (requested !== provider.value) return;
    device.add(new Option('CPU', 'cpu'));
    for (const gpu of inventory.accelerators) device.add(new Option(gpu.id + ' · ' + (gpu.model?.value ?? ''), gpu.id));
    create.disabled = !options?.datasets.length || !options?.models.length;
  }
  function show(record) {
    result.replaceChildren(el('h3', record.manifest.objective),
      el('p', record.campaign.state + ' · ' + record.plan.planFingerprint),
      el('p', t('Estimation consultative', 'Advisory estimate') + ' · ' + record.inventory.device + ' · ' + record.inventory.id));
    const table = el('table'), header = el('tr');
    for (const name of [t('Graine', 'Seed'), t('Paramètres', 'Parameters'), t('État', 'State'), t('Estimation', 'Estimate')])
      header.append(el('th', name));
    table.append(header);
    for (const experiment of record.plan.experiments) {
      const row = el('tr');
      for (const value of [experiment.seed, JSON.stringify(experiment.config), [experiment.state, ...experiment.reasons].join(' · '),
        JSON.stringify(experiment.estimate)]) row.append(el('td', String(value)));
      table.append(row);
    }
    result.append(table);
    if (record.frozen) {
      result.append(el('p', t('Plan approuvé et gelé · approbation historique', 'Approved and frozen plan · historical approval')));
      const current = record.authorizationStatus.training;
      result.append(el('p', current.denied
        ? t('Droits actuels révoqués ou refusés', 'Current rights revoked or denied')
        : current['review-required'] ? t('Droits actuels à vérifier', 'Current rights require review')
          : t('Droits actuels train/validation autorisés', 'Current train/validation rights allowed')),
      el('p', t('Nouvelle qualification requise avant toute exécution', 'New qualification required before any execution')));
      if (!record.orchestration) button(result, t('Préparer la campagne', 'Prepare campaign'), () => handle(async () => {
        show(await api('experiments/' + record.id + '/prepare', { planFingerprint: record.frozen }));
      }));
      else {
        result.append(el('h4', t('Orchestrateur inactif', 'Orchestrator inactive')),
          el('p', t('Exécution indisponible jusqu’à qualification de la réservation et de l’isolation.',
            'Execution is unavailable until reservation and isolation are qualified.')),
          el('p', t('Tentatives', 'Attempts') + ' · ' + record.orchestration.attempts.length + ' · ' +
            t('Checkpoints', 'Checkpoints') + ' · ' + record.orchestration.checkpoints.length),
          el('p', t('Réconciliation', 'Reconciliation') + ' · ' + t('Aucune exécution', 'No execution')));
        const audit = el('details');
        audit.append(el('summary', t('Historique, budgets et provenance', 'History, budgets and provenance')),
          el('pre', JSON.stringify({ history: record.campaign.history, acceptedAt: record.orchestration.acceptedAt,
            budgets: record.manifest.budgets, binding: record.binding, model: record.model, provenance: record.provenance }, null, 2)));
        result.append(audit);
        button(result, t('Exécuter la campagne', 'Execute campaign'), null, true);
      }
    }
    else if (record.plan.experiments.some(({ state }) => state === 'planned')) {
      const approvals = record.plan.approvalRequired.map((code) => {
        const input = el('input'), label = el('label', code + ' ');
        input.type = 'checkbox'; label.append(input); result.append(label); return [code, input];
      });
      button(result, t('Approuver et geler', 'Approve and freeze'), () => handle(async () => {
        show(await api('experiments/' + record.id + '/approve', { confirmed: true, planFingerprint: record.plan.planFingerprint,
          approves: approvals.filter(([, input]) => input.checked).map(([code]) => code) }));
        await refresh(record.id);
      }));
    }
  }
  provider.onchange = () => handle(probe);
  saved.onchange = () => handle(async () => {
    if (saved.value) show(await api('experiments/' + saved.value)); else result.replaceChildren();
  });
  form.onsubmit = (event) => {
    event.preventDefault();
    return handle(async () => {
      const data = options.datasets[dataset.value], chosen = options.models[model.value];
      const record = await api('experiments', { folder: data.folder, splitId: data.splitId, datasetVersion: data.version,
        modelId: chosen.id, engine: chosen.engine, revision: chosen.revision, modelSha256: chosen.sha256,
        ...(classes.value ? { classes: JSON.parse(classes.value) } : {}),
        providerId: provider.value, device: device.value, protocol: protocol.value,
        objective: objective.value, space: JSON.parse(space.value), strategy: { ...JSON.parse(parameters.value), type: strategy.value },
        seeds: JSON.parse(seeds.value), hardware: JSON.parse(hardware.value), budgets: JSON.parse(budget.value),
        stopping: JSON.parse(stopping.value) });
      show(record); await refresh(record.id);
    });
  };
  pane.addEventListener('toggle', () => {
    if (!pane.open || options) return;
    handle(async () => {
      options = await api('experiments/options');
      options.datasets.forEach((item, i) => dataset.add(new Option(item.folder + ' · ' + item.version, i)));
      options.models.forEach((item, i) => model.add(new Option(item.id + ' · ' + item.revision, i)));
      options.strategies.forEach((item) => strategy.add(new Option(item, item)));
      await refresh(); await probe();
      if (!options.datasets.length || !options.models.length) status.textContent =
        t('Un dataset verrouillé et un modèle local compatible sont nécessaires.', 'A locked dataset and a compatible local model are required.');
    });
  });
}
