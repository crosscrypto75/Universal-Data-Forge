
async function buildTrainingView({ panel, datasets, projects = [], api, el, button, report }) {
  const section = el('section');
  panel.append(section);
  const resources = el('p');
  const engines = el('div');
  const form = el('form');
  const jobs = el('section');
  const note = el('p');
  note.setAttribute('role', 'status');
  section.append(resources, engines, note, form, jobs);
  buildResourceAdvice({ section, api, el, button });
  buildExperimentPlans({ section, api, el, button });

  const control = (name, node) => {
    const label = el('label', name + ' ');
    label.append(node);
    form.append(label);
    return node;
  };
  const folder = control(t('Dataset verrouillé', 'Locked dataset'), el('select'));
  folder.add(new Option(t('Sélectionner un dataset', 'Select a dataset'), ''));
  for (const item of datasets) folder.add(new Option(item.name, ':' + item.folder));
  const engine = control(t('Moteur', 'Engine'), el('select'));
  const device = control(t('Ressource de calcul', 'Compute resource'), el('select'));
  const wallBudget = control(t('Durée maximale par tentative (s)', 'Maximum duration per attempt (s)'), el('input'));
  Object.assign(wallBudget, { type: 'number', min: 1, max: 3600, step: 1, value: 3600, required: true });
  const remoteScope = el('fieldset');
  const remoteDetails = el('p');
  const remoteBudget = el('input');
  const remoteConsent = el('input');
  Object.assign(remoteBudget, { type: 'number', min: 1, max: 64, step: 1, value: 64 });
  remoteConsent.type = 'checkbox';
  const byteLabel = el('label', t('Transfert maximal (Mio) ', 'Maximum transfer (MiB) '));
  byteLabel.append(remoteBudget);
  const consentLabel = el('label', t('Autoriser le transfert de ces données d’entraînement et de validation vers le serveur SSH', 'Authorize transfer of these training and validation data to the SSH server') + ' ');
  consentLabel.prepend(remoteConsent);
  remoteScope.append(el('legend', t('Autorisation SSH', 'SSH authorization')), remoteDetails, byteLabel, consentLabel);
  remoteScope.hidden = true;
  form.append(remoteScope);
  const providerLabels = {
    local: t('Local', 'Local'),
    'private-server': t('Serveur privé', 'Private server'),
    'external-gpu': t('Fournisseur GPU externe', 'External GPU provider'),
  };
  const weightsPanel = el('fieldset');
  weightsPanel.hidden = true;
  const weightChoice = el('select');
  const weightDetails = el('p');
  const weightDownload = button(weightsPanel, t('Télécharger les poids choisis', 'Download selected weights'), async () => {
    const item = availableWeights.find((row) => row.id === weightChoice.value);
    if (!item || !window.confirm(t('Confirmer le téléchargement de ', 'Confirm download of ') + item.bytes.toLocaleString() + ' bytes?')) return;
    downloading = true;
    syncWeightDetails();
    try {
      await api('training/weights', { id: item.id, confirmedBytes: item.bytes, confirmedSha256: item.sha256 });
      await loadWeights(item.id);
    } finally { downloading = false; syncWeightDetails(); }
  });
  weightChoice.setAttribute('aria-label', t('Modèle et poids initiaux', 'Model and initial weights'));
  weightsPanel.prepend(el('legend', t('Modèle et poids initiaux', 'Model and initial weights')), weightChoice, weightDetails);
  form.append(weightsPanel);
  const epochs = control(t('Époques', 'Epochs'), el('input'));
  const batchSize = control(t('Taille du lot', 'Batch size'), el('input'));
  const learningRate = control(t('Taux d’apprentissage', 'Learning rate'), el('input'));
  const seed = control(t('Graine', 'Seed'), el('input'));
  for (const [node, value, min, max, step] of [
    [epochs, 12, 1, 30, 1], [batchSize, 8, 1, 64, 1],
    [learningRate, 0.02, 0.0001, 0.2, 0.0001], [seed, 31, 0, 4294967295, 1],
  ]) Object.assign(node, { type: 'number', value, min, max, step, required: true });
  const languageOptions = el('fieldset');
  languageOptions.hidden = true;
  languageOptions.append(el('legend', t('Transformers · PEFT LoRA', 'Transformers · PEFT LoRA')));
  function languageField(title, node) {
    const label = el('label', title + ' ');
    label.append(node);
    languageOptions.append(label);
    return node;
  }
  const languageBase = languageField(t('Modèle local préentraîné', 'Local pretrained model'), el('select'));
  const languageInfo = el('p');
  languageOptions.append(languageInfo);
  function baseRetention(parent, selection) {
    const label = el('label', t('Référence de vérification du droit de conserver cette révision', 'Evidence for retaining this revision') + ' ');
    const reference = el('input'); reference.maxLength = 500;
    label.append(reference); parent.append(label);
    const result = el('p'); result.setAttribute('role', 'status');
    button(parent, t('Consigner la conservation du modèle de base', 'Record base-model retention'), async () => {
      const item = selection();
      if (!item || reference.value.trim().length < 8) throw Error(t('Sélectionnez une révision et fournissez une référence.', 'Select a revision and provide an evidence reference.'));
      if (!window.confirm(t('Je suis habilité à confirmer la licence et le droit de conserver cette révision et ses dérivés.',
        'I am authorized to confirm the licence and the right to retain this revision and its derivatives.'))) return;
      const saved = await api('training/base-retention', { engine: engine.value, id: item.id,
        revision: item.revision, sha256: item.sha256, reference: reference.value, proof: 'license-verification',
        confirmed: true, effect: 'grant' });
      result.textContent = saved.id + ' · ' + saved.revision + ' · ' + saved.retained;
    });
    parent.append(result);
  }
  baseRetention(weightsPanel, () => availableWeights.find(({ id, cached }) => id === weightChoice.value && cached));
  baseRetention(languageOptions, () => languageBases.find(({ id, unavailable }) => id === languageBase.value && !unavailable));
  const languageFields = {};
  for (const [key, title, value, min, max, step] of [
    ['accumulation', t('Accumulation des gradients', 'Gradient accumulation'), 1, 1, 8, 1],
    ['context', t('Contexte (tokens)', 'Context (tokens)'), 64, 16, 128, 1],
    ['rank', t('Rang LoRA', 'LoRA rank'), 4, 1, 16, 1], ['alpha', 'LoRA alpha', 8, 1, 64, 1],
    ['dropout', 'LoRA dropout', 0, 0, 0.3, 0.01],
  ]) {
    const input = languageField(title, el('input'));
    Object.assign(input, { type: 'number', value, min, max, step });
    languageFields[key] = input;
  }
  const targets = languageField(t('Modules ciblés', 'Target modules'), el('select'));
  targets.add(new Option('c_attn', 'c_attn'));
  targets.add(new Option('c_attn, c_proj', 'c_attn,c_proj'));
  targets.add(new Option('c_attn, c_proj, c_fc', 'c_attn,c_proj,c_fc'));
  form.append(languageOptions);
  const classes = el('fieldset');
  const selectionInfo = el('p');
  const visionOptions = el('fieldset');
  visionOptions.hidden = true;
  visionOptions.append(el('legend', t('Préparation ResNet-18 · tête seule', 'ResNet-18 preparation · head only')));
  function optionField(title, node) {
    const label = el('label', title + ' ');
    label.append(node);
    visionOptions.append(label);
    return node;
  }
  const resolution = optionField(t('Profil d’image', 'Image profile'), el('select'));
  resolution.add(new Option('160 × 160', '160'));
  resolution.add(new Option(t('32 × 32 · CPU rapide', '32 × 32 · CPU fast'), '32'));
  const augmentation = optionField(t('Augmentation des images d’entraînement', 'Training image augmentation'), el('select'));
  augmentation.add(new Option(t('Aucune', 'None'), 'none'));
  augmentation.add(new Option(t('Miroir horizontal, entraînement uniquement', 'Horizontal flip, training only'), 'horizontal-flip'));
  const balance = optionField(t('Équilibrage de la perte', 'Loss balancing'), el('select'));
  balance.add(new Option(t('Aucun', 'None'), 'none'));
  balance.add(new Option(t('Poids inverses des fréquences', 'Inverse-frequency weights'), 'inverse-frequency'));
  const confidence = optionField(t('Exactitude visée des réponses retenues en validation (%)',
    'Target accuracy of accepted validation predictions (%)'), el('input'));
  confidence.type = 'number';
  confidence.min = 50;
  confidence.max = 100;
  confidence.placeholder = t('Désactivée', 'Disabled');
  const firstCritical = optionField(t('Première classe à surveiller', 'First class to monitor'), el('select'));
  const secondCritical = optionField(t('Seconde classe à surveiller', 'Second class to monitor'), el('select'));
  const estimateResult = el('p');
  estimateResult.setAttribute('role', 'status');
  const estimateButton = button(visionOptions, t('Estimer les ressources', 'Estimate resources'), async () => {
    if (!form.reportValidity()) return;
    const estimate = await api('training/estimate', payload());
    estimateResult.textContent = [
      t('Estimation préalable', 'Preflight estimate'),
      estimate.timeSeconds.lower + '–' + estimate.timeSeconds.upper + ' s',
      t('RAM du processus ', 'Process RAM ') + formatBytes(estimate.processRamBytes.lower) + '–' +
        formatBytes(estimate.processRamBytes.upper),
      t('Cache temporaire ', 'Scratch cache ') + (estimate.scratchBytes / 1024 ** 2).toFixed(1) + ' MiB · ' + estimate.featureRows +
        t(' vecteurs ResNet', ' ResNet vectors'),
      t('Réserve disque ', 'Disk reserve ') + (estimate.storageReserveBytes / 1024 ** 2).toFixed(1) + ' MiB',
      estimate.timeBasis === 'prior-local-run' ? t('projection sur une mesure locale', 'projection from a local measurement')
        : t('fourchette sans mesure locale', 'range without a local measurement'),
      estimate.timeSeconds.upper > estimate.budgetSeconds
        ? t('La fourchette dépasse la durée maximale choisie.', 'The upper estimate exceeds the chosen duration limit.') : '',
    ].filter(Boolean).join(' · ');
  }, true);
  visionOptions.append(estimateResult);
  form.append(visionOptions);
  const submit = el('button', t('Lancer l’entraînement', 'Start training'));
  submit.type = 'submit';
  form.append(classes, selectionInfo, submit);
  const names = {
    'transformers-peft-lora': 'Transformers · PEFT LoRA',
    'ufd-cpu-png': t('UFD · classification PNG sur CPU', 'UFD · CPU PNG classification'),
    'pytorch-resnet18': 'PyTorch · ResNet-18', pytorch: 'PyTorch', transformers: 'Transformers', peft: 'PEFT',
  };
  const phase = {
    loading: t('Chargement des images', 'Loading images'),
    training: t('Entraînement', 'Training'),
    trainingMetrics: t('Mesure sur l’entraînement', 'Measuring training'),
    validation: t('Validation', 'Validation'),
  };
  const status = {
    preparing: t('Préparation', 'Preparing'), running: t('En cours', 'Running'),
    cancelling: t('Annulation en cours', 'Cancelling'), cancelled: t('Annulé', 'Cancelled'),
    interrupted: t('Interrompu', 'Interrupted'), failed: t('Échec', 'Failed'), complete: t('Terminé', 'Complete'),
  };
  const logs = {
    started: t('Moteur démarré', 'Engine started'), resumed: t('Reprise du checkpoint', 'Resumed checkpoint'),
    epoch: t('Époque enregistrée', 'Epoch saved'), complete: t('Modèle enregistré', 'Model saved'),
    cancelRequested: t('Annulation demandée', 'Cancellation requested'), cancelled: status.cancelled,
    interrupted: status.interrupted, failed: status.failed,
    computeBudgetExceeded: t('Durée de calcul maximale atteinte', 'Compute time limit reached'),
    validationReplay: t('Validation rejouée depuis le checkpoint', 'Validation replayed from checkpoint'),
  };
  let selection, current = [], choosing = 0, busy = false, polling;
  let engineChoices = [], providers = [], availableWeights = [], languageBases = [], downloading = false;
  const activeEngine = () => engineChoices.find((item) => item.id === engine.value);
  const readyWeight = () => availableWeights.some((item) => item.id === weightChoice.value && item.cached);
  const selectedBase = () => languageBases.find((item) => item.id === languageBase.value && !item.unavailable);
  function syncLanguageBase() {
    const base = selectedBase();
    languageInfo.textContent = base ? [
      base.architecture, base.parameters.toLocaleString() + t(' paramètres', ' parameters'), base.license,
      base.revision, base.sha256, t('RAM estimée ', 'Estimated RAM ') + formatBytes(base.estimates.processRamBytes),
      t('Base sur disque ', 'Base on disk ') + (base.bytes / 1024 ** 2).toFixed(2) + ' MiB',
      t('CPU · VRAM sans objet', 'CPU · VRAM not applicable'), base.reference,
    ].join(' · ') : t('Aucune base GPT-2 locale compatible.', 'No compatible local GPT-2 base.');
    languageFields.context.max = Math.min(128, base?.maxContext ?? 128);
    if (Number(languageFields.context.value) > Number(languageFields.context.max)) languageFields.context.value = languageFields.context.max;
    update();
  }
  languageBase.onchange = syncLanguageBase;
  async function loadWeights(previous) {
    availableWeights = await api('training/weights');
    weightChoice.replaceChildren(...availableWeights.map((item) => new Option(
      [item.architecture, item.repository, item.license].join(' · '), item.id)));
    if (availableWeights.some((item) => item.id === previous)) weightChoice.value = previous;
    syncWeightDetails();
  }
  function syncWeightDetails() {
    const item = availableWeights.find((row) => row.id === weightChoice.value);
    weightDetails.textContent = item ? [item.bytes.toLocaleString() + ' bytes', item.revision, item.sha256,
      downloading ? t('Téléchargement en cours', 'Downloading') : item.cached ? t('En cache', 'Cached') : ''
    ].filter(Boolean).join(' · ') : '';
    weightDownload.disabled = !item || item.cached || downloading;
    update();
  }
  weightChoice.onchange = syncWeightDetails;

  const checkboxes = new Map();
  const isActive = (run) => ['preparing', 'running', 'cancelling'].includes(run.status);
  const chosen = () => [...checkboxes].filter(([, box]) => box.checked).map(([name]) => name);
  const formatBytes = (value) => (value / 1024 ** 3).toFixed(2) + ' GiB';
  const remoteSelected = () => device.selectedOptions[0]?.dataset.provider === 'private-server';
  const selectedProject = () => datasets.find((item) => item.folder === selection?.folder)?.project;
  function payload() {
    const pair = firstCritical.value && secondCritical.value ? [firstCritical.value, secondCritical.value] : null;
    const resource = device.selectedOptions[0].dataset;
    return {
      folder: selection.folder, splitId: selection.splitId, engine: engine.value, device: resource.device,
      compute: { providerId: resource.provider, resourceId: resource.resource, maxWallSeconds: Number(wallBudget.value) },
      ...(remoteSelected() ? { remoteAuthorization: { confirmed: remoteConsent.checked,
        projectId: selectedProject(), datasetVersion: selection.datasetVersion,
        providerBinding: providers.find((item) => item.id === 'private-server')?.binding,
        maxBytes: Number(remoteBudget.value) * 1024 ** 2 } } : {}),
      ...(activeEngine()?.needsWeights ? { weightsId: weightChoice.value } : {}),
      ...(activeEngine()?.language ? { baseId: languageBase.value } : {}),
      classes: chosen(),
      config: { epochs: Number(epochs.value), batchSize: Number(batchSize.value),
        learningRate: Number(learningRate.value), seed: Number(seed.value),
        ...(activeEngine()?.needsWeights ? { inputSize: Number(resolution.value), augmentation: augmentation.value, classBalance: balance.value,
          abstentionTarget: confidence.value ? Number(confidence.value) / 100 : null, criticalConfusion: pair } : {}),
        ...(activeEngine()?.language ? {
          ...Object.fromEntries(Object.entries(languageFields).map(([key, node]) => [key, Number(node.value)])),
          targetModules: targets.value.split(','),
        } : {}),
      },
    };
  }
  function update() {
    const names = chosen();
    const ssh = remoteSelected();
    remoteScope.hidden = !ssh;
    const project = projects.find((item) => item.id === selectedProject());
    const selectedBytes = selection?.diagnostics?.classes.filter((item) => names.includes(item.name))
      .reduce((sum, item) => sum + item.inputBytes, 0) ?? 0;
    const selectedFiles = selection?.classes.filter((item) => names.includes(item.name))
      .reduce((sum, item) => sum + item.train + item.validation, 0) ?? 0;
    remoteDetails.textContent = project ? [
      project.name, selection?.folder, (selectedBytes / 1024 ** 2).toFixed(2) + ' MiB',
      t('Coût inconnu', 'Cost unknown'),
    ].filter(Boolean).join(' · ') : t('Associez ce dataset à un projet dans la vue Datasets.', 'Assign this dataset to a project in Datasets.');
    const limits = providers.find((item) => item.id === 'private-server')?.limits;
    const remoteDenied = ssh && (!project || !remoteConsent.checked ||
      selectedBytes > Number(remoteBudget.value) * 1024 ** 2 || selectedFiles > (limits?.maxFiles ?? 0));
    for (const selector of [firstCritical, secondCritical]) {
      const before = selector.value;
      if (JSON.stringify(Array.from(selector.options).slice(1).map((option) => option.value)) !== JSON.stringify(names)) {
        selector.replaceChildren(new Option(t('Aucune', 'None'), ''), ...names.map((name) => new Option(name, name)));
        if (names.includes(before)) selector.value = before;
      }
    }
    const badPair = Boolean(firstCritical.value) !== Boolean(secondCritical.value) ||
      Boolean(firstCritical.value && firstCritical.value === secondCritical.value);
    estimateButton.disabled = !activeEngine()?.needsWeights || !selection || !device.value ||
      names.length < 2 || names.length > 32 || badPair;
    submit.disabled = busy || downloading || current.some(isActive) || !selection || !engine.value || !device.value || remoteDenied ||
      (activeEngine()?.needsWeights && !readyWeight()) ||
      (activeEngine()?.language ? !selectedBase() || !selection?.textCounts?.train || !selection?.textCounts?.validation
        : names.length < 2 || names.length > 32 || (activeEngine()?.needsWeights && badPair));
    engine.disabled = busy || !engine.options.length;
    const enabled = new Set(chosen());
    const selected = selection?.classes.filter((item) => enabled.has(item.name)) ?? [];
    const diagnostic = selection?.diagnostics;
    const smallestGroup = diagnostic?.classes.filter((item) => enabled.has(item.name))
      .filter((item) => item.trainGroups < 2 || item.validationGroups < 2).map((item) => item.name) ?? [];
    const minClass = Math.min(...selected.map((row) => row.train));
    const maxClass = Math.max(...selected.map((row) => row.train));
    selectionInfo.textContent = selection?.textCounts ? [
      selection.textCounts.train + t(' fichiers pour l’entraînement', ' training files'),
      selection.textCounts.validation + t(' fichiers pour la validation', ' validation files'),
      selection.excluded + t(' fichiers exclus', ' excluded files'),
    ].join(' · ') : selection ? [
      t('Partition verrouillée', 'Locked split') + ' ' + selection.splitId.slice(0, 12),
      selected.reduce((sum, row) => sum + row.train, 0) + t(' images d’entraînement', ' training images'),
      selected.reduce((sum, row) => sum + row.validation, 0) + t(' images de validation', ' validation images'),
      diagnostic ? diagnostic.exclusions.annotation + t(' sans classe vérifiée', ' without a verified class') : '',
      selected.length > 1 && maxClass >= minClass * 2
        ? t('Classes déséquilibrées', 'Imbalanced classes') + ' (' + minClass + '–' + maxClass + ')' : '',
      smallestGroup.length ? t('Moins de deux groupes dans au moins une partition', 'Fewer than two groups in at least one partition') +
        ': ' + smallestGroup.join(', ') : '',
    ].filter(Boolean).join(' · ') : '';
  }
  async function detect(refresh = false) {
    const detected = await api('training/engines' + (refresh ? '?refresh=1' : ''));
    ({ providers } = await api('compute/providers' + (refresh ? '?refresh=1' : '')));
    if (!section.isConnected) return;
    const { cpu, availableThreads, memory, gpu } = detected.hardware;
    resources.textContent = [
      cpu, availableThreads + t(' fils CPU disponibles', ' available CPU threads'),
      formatBytes(memory.freeBytes) + ' / ' + formatBytes(memory.totalBytes) + t(' de RAM libre', ' RAM free'),
      gpu.status === 'detected' ? (gpu.devices.join(', ') || t('Aucun GPU détecté', 'No GPU detected'))
        : t('GPU non vérifié', 'GPU unverified'),
    ].filter(Boolean).join(' · ');
    const remote = providers.find((item) => item.id === 'private-server');
    for (const item of remote?.resources ?? []) resources.append(el('p', [
      'SSH · ' + item.name, item.availableThreads + t(' fils CPU', ' CPU threads'),
      formatBytes(item.memory.freeBytes) + t(' de RAM libre', ' RAM free'),
      formatBytes(item.storage.freeBytes) + t(' sur disque', ' disk free'),
      ...(remote.observedGpu ?? []).map((gpu) => gpu.name + ' · ' + formatBytes(gpu.vramBytes) + ' VRAM'),
    ].join(' · ')));
    engines.replaceChildren();
    for (const item of detected.engines) {
      const evidence = item.installed === null ? t('installation non vérifiée', 'installation unverified') :
        item.installed ? (item.runnable ? t('disponible', 'available')
          : t('détecté, adaptateur indisponible', 'detected, adapter unavailable'))
          : t('non installé', 'not installed');
      engines.append(el('p', [names[item.id] ?? item.id, item.version, evidence].filter(Boolean).join(' · ')));
    }
    engineChoices = detected.engines;
    const previous = engine.value;
    engine.replaceChildren(...detected.engines.filter((item) => item.runnable)
      .map((item) => new Option(names[item.id] ?? item.id, item.id)));
    if (!engine.options.length || !Array.from(engine.options).some((entry) => entry.value === 'ufd-cpu-png')) {
      if (remote?.available) engine.add(new Option(names['ufd-cpu-png'], 'ufd-cpu-png'));
    }
    if (Array.from(engine.options).some((item) => item.value === previous)) engine.value = previous;
    await syncEngine();
  }
  async function syncEngine() {
    const selected = activeEngine();
    const previous = device.value;
    const options = [];
    const unavailable = (label) => {
      const option = new Option(label + ' · ' + t('indisponible', 'unavailable'), '');
      option.disabled = true;
      options.push(option);
    };
    for (const provider of providers) {
      const label = providerLabels[provider.id] ?? provider.id;
      if (!provider.available) { unavailable(label); continue; }
      for (const item of provider.resources) {
        const option = new Option([label, item.kind.toUpperCase(), item.name].filter(Boolean).join(' · '), provider.id + '/' + item.id);
        option.disabled = !item.engines.some((candidate) => candidate.id === selected?.id);
        Object.assign(option.dataset, { provider: provider.id, resource: item.id, device: item.device });
        options.push(option);
      }
      if (provider.unavailableKinds?.includes('gpu')) unavailable(label + ' · GPU');
    }
    device.replaceChildren(...options);
    const chosenResource = options.find((option) => !option.disabled && option.value === previous) ??
      options.find((option) => !option.disabled);
    device.value = chosenResource?.value ?? '';
    device.disabled = !chosenResource;
    weightsPanel.hidden = !selected?.needsWeights;
    visionOptions.hidden = !selected?.needsWeights;
    languageOptions.hidden = !selected?.language;
    classes.hidden = !!selected?.language;
    estimateResult.textContent = '';
    batchSize.max = selected?.language ? 4 : selected?.needsWeights ? 32 : 64;
    epochs.max = selected?.language ? 12 : 30;
    if (Number(epochs.value) > Number(epochs.max)) epochs.value = epochs.max;
    if (Number(batchSize.value) > Number(batchSize.max)) batchSize.value = batchSize.max;
    if (selected?.needsWeights) await loadWeights(weightChoice.value);
    if (selected?.language) {
      languageBases = await api('training/language-models');
      languageBase.replaceChildren(...languageBases.map((item) => {
        const option = new Option(item.id, item.id);
        option.disabled = !!item.unavailable;
        return option;
      }));
      syncLanguageBase();
    }
    await folder.onchange();
  }
  button(section, t('Revérifier les moteurs', 'Refresh engine detection'), () => detect(true));
  engine.onchange = () => syncEngine().catch(report);
  device.onchange = update;
  form.addEventListener('change', (event) => {
    if (event.target !== estimateButton) estimateResult.textContent = '';
    if (event.target !== remoteConsent) remoteConsent.checked = false;
    update();
  });
  folder.onchange = async () => {
    const request = ++choosing;
    selection = null;
    checkboxes.clear();
    classes.replaceChildren();
    update();
    note.textContent = '';
    if (!folder.value) return;
    try {
      const summary = await api('training/selection?' + new URLSearchParams({ folder: folder.value.slice(1), engine: engine.value }));
      if (request !== choosing || !section.isConnected) return;
      selection = summary;
      if (summary.textCounts) { update(); return; }
      classes.append(el('legend', t('Sélection des classes', 'Select classes')));
      if (!summary.classes.length)
        classes.append(el('p', t('Aucune image compatible avec une classe vérifiée dans ces partitions.',
          'These partitions contain no compatible image with a verified class.')));
      for (const item of summary.classes) {
        const label = el('label', item.name + ' (' + item.train + ' / ' + item.validation + ') ');
        const box = el('input');
        box.type = 'checkbox';
        box.disabled = !item.train || !item.validation;
        box.checked = !box.disabled && chosen().length < 32;
        box.onchange = update;
        checkboxes.set(item.name, box);
        label.prepend(box);
        classes.append(label);
      }
      update();
    } catch (error) {
      if (request === choosing) note.textContent = error.message;
    }
  };

  function linkFor(run, title, query) {
    const link = el('a', title);
    link.href = '/api/training/runs/' + encodeURIComponent(run.id) + '/artifact?' + new URLSearchParams(query);
    return link;
  }

  async function refreshRuns() {
    clearTimeout(polling);
    current = await api('training/runs');
    if (!section.isConnected) return;
    const opened = new Set([...jobs.querySelectorAll('details[open]')].map((node) => node.dataset.run));
    const articles = [];
    for (const run of current) {
      const article = el('article');
      article.append(el('h3', run.folder + ' · ' + (status[run.status] ?? run.status)),
        el('p', names[run.engine] + ' · ' + run.completedEpoch + '/' + run.config.epochs +
          t(' époques · ', ' epochs · ') + run.counts.train + ' / ' + run.counts.validation +
          (run.base ? t(' fichiers', ' files') : t(' images · ', ' images · ') + run.classes.join(', '))));
      if (run.error) article.append(el('p', run.error));
      if (run.compute) article.append(el('p', [
        providerLabels[run.compute.providerId] ?? run.compute.providerId,
        run.compute.resourceId.toUpperCase(),
        run.compute.maxWallSeconds + ' s ' + t('maximum par tentative', 'maximum per attempt'),
      ].join(' · ')));
      if (run.stopReason === 'compute-budget')
        article.append(el('p', t('Durée maximale atteinte.', 'Compute time limit reached.')));
      if (run.remote && ['complete', 'cancelled', 'failed'].includes(run.status) && !run.remote.cleanedAt)
        button(article, t('Nettoyer les fichiers distants', 'Clean up remote files'), async () => {
          if (!window.confirm(t('Supprimer les fichiers et checkpoints de cette exécution sur le serveur SSH ?', 'Delete this run’s files and checkpoints on the SSH server?'))) return;
          await api('training/runs/' + run.id + '/cleanup-remote', { confirmed: true });
          await refreshRuns();
        }, current.some(isActive));
      if (run.progress?.total) {
        const meter = el('progress');
        meter.max = run.progress.total;
        meter.value = run.progress.completed;
        meter.setAttribute('aria-label', phase[run.progress.phase] ?? run.progress.phase);
        article.append(el('p', [phase[run.progress.phase], run.progress.epoch,
          run.progress.completed + '/' + run.progress.total].filter(Boolean).join(' · ')), meter);
      }
      if (run.metrics.length) {
        const details = el('div');
        const list = el('ol');
        for (const metric of run.metrics) {
          const entry = el('li', t('Perte entraînement ', 'Training loss ') + metric.training.loss.toFixed(4) +
            t(' · perte validation ', ' · validation loss ') + metric.validation.loss.toFixed(4) +
            (run.base ? t(' · prochain token correct ', ' · next-token accuracy ')
              : t(' · exactitude validation ', ' · validation accuracy ')) + (metric.validation.accuracy * 100).toFixed(1) + '% ');
          entry.append(linkFor(run, t('Checkpoint', 'Checkpoint'), { type: 'checkpoint', epoch: metric.epoch }));
          list.append(entry);
        }
        details.append(list);
        article.append(details);
      }
      if (run.logs.length) {
        const history = el('details');
        history.dataset.run = run.id;
        history.open = opened.has(run.id);
        history.append(el('summary', t('Journal', 'Log')));
        for (const entry of run.logs) history.append(el('p', new Date(entry.date).toLocaleString() +
          ' · ' + (logs[entry.message] ?? entry.message) + (entry.epoch == null ? '' : ' ' + entry.epoch)));
        article.append(history);
      }
      if (run.artifact) article.append(linkFor(run, run.pretrained
        ? t('Télécharger la tête Safetensors', 'Download Safetensors head')
        : run.base ? t('Télécharger l’adaptateur LoRA', 'Download LoRA adapter')
          : t('Télécharger le modèle', 'Download model'), { type: 'model' }), ' ');
      if (['complete', 'cancelled', 'interrupted', 'failed'].includes(run.status)) {
        const provenance = el('a', t('Manifeste de provenance signé', 'Signed provenance manifest'));
        provenance.href = '/api/training/runs/' + encodeURIComponent(run.id) + '/provenance';
        article.append(provenance, ' ');
      }
      if (run.artifact && run.status === 'complete' && !run.base && !run.pretrained) {
        const permission = el('p');
        permission.setAttribute('role', 'status');
        button(article, t('Vérifier le droit de publication', 'Check publication rights'), async () => {
          await api('training/runs/' + run.id + '/publication');
          permission.textContent = t('Droits de publication vérifiés pour ce modèle.', 'Publication rights verified for this model.');
        });
        article.append(permission);
      }
      if (run.base) {
        const recorded = run.metrics.at(-1);
        article.append(el('p', [run.base.id, run.base.revision, run.base.sha256,
          recorded && recorded.trainableParameters + t(' paramètres LoRA', ' LoRA parameters')].filter(Boolean).join(' · ')));
        const exact = recorded?.validation.exactMatch;
        if (exact) article.append(el('p', t('Correspondance exacte en validation ', 'Validation exact match ') +
          exact.correct + '/' + exact.count));
        if (run.artifact) {
          const input = el('input');
          input.setAttribute('aria-label', t('Prompt d’essai local', 'Local preview prompt'));
          input.maxLength = 1024;
          const output = el('pre');
          article.append(linkFor(run, t('Configuration PEFT', 'PEFT configuration'), { type: 'adapter-config' }), input);
          const preview = button(article, t('Essayer localement', 'Preview locally'), async () => {
            if (!input.value.trim()) return;
            preview.disabled = true;
            try { output.textContent = (await api('training/runs/' + run.id + '/preview', { prompt: input.value })).output; }
            finally { preview.disabled = current.some(isActive) || !input.value.trim(); }
          }, true);
          input.oninput = () => { preview.disabled = current.some(isActive) || !input.value.trim(); };
          article.append(output);
        }
      }
      if (run.pretrained) {
        article.append(el('p', [run.device, run.runtime?.torch, run.pretrained.repository, run.pretrained.sha256]
          .filter(Boolean).join(' · ')));
        const metrics = run.metrics.at(-1)?.resources;
        if (metrics) article.append(el('p', [
          Number.isFinite(metrics.cpuMsSinceLaunch) ? (metrics.cpuMsSinceLaunch / 1000).toFixed(2) + ' CPU s' : '',
          Number.isFinite(metrics.cudaPeakAllocatedBytes)
            ? (metrics.cudaPeakAllocatedBytes / 1024 ** 2).toFixed(1) + ' MiB CUDA' : '',
        ].filter(Boolean).join(' · ')));
        const validation = run.metrics.at(-1)?.validation;
        if (validation?.byClass) for (const row of validation.byClass)
          article.append(el('p', row.name + ' · ' + row.correct + '/' + row.count +
            (row.f1 != null ? ' · F1 ' + (row.f1 * 100).toFixed(1) + '%' : '')));
        if (validation?.criticalConfusion) {
          const c = validation.criticalConfusion;
          article.append(el('p', t('Confusions de validation · ', 'Validation confusions · ') +
            c.classes[0] + ' → ' + c.classes[1] + ': ' + c.firstAsSecond + ' / ' +
            c.classes[1] + ' → ' + c.classes[0] + ': ' + c.secondAsFirst));
        }
        const policy = validation?.confidencePolicy;
        if (policy)
          article.append(el('p', policy.status === 'selected'
            ? t('Seuil softmax fixé sur validation ', 'Softmax cutoff fixed on validation ') + policy.threshold +
              t(' · couverture ', ' · coverage ') + (policy.coverage * 100).toFixed(1) + '%'
            : t('Aucun seuil d’abstention validé sur ces données.', 'No abstention cutoff established on this validation set.')));
        if (run.validationReplay) article.append(el('p', t('Dernière validation rejouée · ', 'Last validation replay · ') +
          (100 * run.validationReplay.metrics.accuracy).toFixed(1) + '% · ' + run.validationReplay.metrics.count));
        if (run.status === 'complete') {
          const replay = button(article, t('Rejouer la validation', 'Replay validation'), async () => {
            replay.disabled = true;
            try {
              await api('training/runs/' + run.id + '/revalidate', {});
              await refreshRuns();
            } finally { replay.disabled = false; }
          }, current.some(isActive));
        }
      }
      if (isActive(run))
        button(article, t('Annuler', 'Cancel'), async () => {
          await api('training/runs/' + run.id + '/cancel', {});
          await refreshRuns();
        }, run.status === 'cancelling');
      if ((run.status === 'interrupted' && run.remote) ||
          (['cancelled', 'interrupted'].includes(run.status) && run.checkpoint))
        button(article, run.remote && run.status === 'interrupted' ? t('Se reconnecter au travail SSH', 'Reconnect to SSH job') :
          t('Reprendre le checkpoint', 'Resume checkpoint'), async () => {
          await api('training/runs/' + run.id + '/resume', {});
          await refreshRuns();
        }, current.some(isActive));
      articles.push(article);
    }
    jobs.replaceChildren(el('h2', t('Exécutions locales', 'Local runs')), ...articles);
    if (!articles.length) jobs.append(el('p', t('Aucun entraînement enregistré.', 'No runs recorded.')));
    if (current.some(isActive) && section.isConnected)
      polling = setTimeout(() => refreshRuns().catch(report), 750);
    update();
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    busy = true;
    note.textContent = '';
    update();
    try {
      await api('training/runs', payload());
      await refreshRuns();
    } catch (error) { note.textContent = error.message; }
    finally { busy = false; update(); }
  };
  update();
  await Promise.all([detect(), refreshRuns()]);
}

function buildResourceAdvice({ section, api, el, button }) {
  const pane = el('details');
  pane.append(el('summary', t('Planifier les ressources', 'Plan compute resources')),
    el('p', t('Estimations consultatives. Aucune réservation ni garantie physique.',
      'Advisory estimates. No reservations or physical guarantees.')));
  const control = (title, input) => {
    const label = el('label', title + ' '); label.append(input); pane.append(label); return input;
  };
  const select = (title, choices) => {
    const input = control(title, el('select'));
    for (const [value, name] of choices) input.add(new Option(name, value));
    return input;
  };
  const provider = select(t('Inventaire', 'Inventory'), [['local', t('Local', 'Local')], ['private-server', 'SSH']]);
  const mode = select(t('Charge', 'Workload'), [['inference', t('Inférence', 'Inference')],
    ['full-training', t('Entraînement complet', 'Full training')], ['head-training', t('Tête seule', 'Head training')],
    ['lora', 'LoRA'], ['qlora', 'QLoRA']]);
  const precision = select(t('Format des poids', 'Weight precision'), ['fp32', 'fp16', 'bf16', 'int8', 'int4'].map((x) => [x, x]));
  const number = (label, value, min) => {
    const input = control(label, el('input')); Object.assign(input, { type: 'number', min, step: 1, value }); return input;
  };
  const parameters = number(t('Paramètres du modèle', 'Model parameters'), 100000000, 1);
  const activation = number(t('Activations par exemple (octets, facultatif)', 'Activations per sample (bytes, optional)'), '', 0);
  const trainable = number(t('Paramètres entraînables (facultatif)', 'Trainable parameters (optional)'), '', 1);
  const batch = number(t('Taille du lot', 'Batch size'), 1, 1);
  const result = el('ul'); result.setAttribute('aria-live', 'polite');
  const size = (n) => n == null ? t('inconnu', 'unknown') : (n / 1024 ** 3).toFixed(2) + ' GiB';
  const name = (fact) => fact ? fact.value + ' [' + fact.level + ']' : t('inconnu', 'unknown');
  function show({ inventory, plan }) {
    const lines = [
      'CPU · ' + name(inventory.cpu.model),
      'RAM · ' + size(inventory.memory.totalBytes?.value) + ' / ' + size(inventory.memory.availableBytes?.value) +
        ' ' + t('disponibles', 'available'),
      t('Stockage libre ', 'Free storage ') + size(inventory.storage.availableBytes?.value),
      ...inventory.accelerators.map((gpu) => [gpu.id, name(gpu.model), name(gpu.memoryType),
        size(gpu.totalBytes?.value), size(gpu.availableBytes?.value)].join(' · ')),
    ];
    if (plan) {
      for (const [index, item] of plan.devices.entries()) {
        const a = plan.assessments[index];
        lines.push([item.device, item.verdict, 'RAM ' + size(item.ramBytes), 'VRAM ' + size(item.vramBytes),
          item.usableByComputeManager ? t('moteur disponible dans UFD', 'engine available in UFD') :
            t('exécution non validée dans UFD', 'execution unverified in UFD'), ...a.conditions].join(' · '));
      }
      for (const entry of plan.recommendations) lines.push(t('Suggestion ', 'Suggestion ') + entry.action + ' · ' + entry.note);
      lines.push(t('Marge ', 'Margin ') + Math.round(plan.safetyMargin * 100) + '%');
    }
    result.replaceChildren(...lines.map((line) => el('li', line)));
  }
  button(pane, t('Détecter les ressources', 'Detect resources'), async () =>
    show(await api('compute/inventory?' + new URLSearchParams({ provider: provider.value }))));
  button(pane, t('Estimer cette charge', 'Estimate this workload'), async () => {
    if (![parameters, batch, activation, trainable].every((input) => input.reportValidity()) || !parameters.value || !batch.value) return;
    show(await api('compute/plan', { providerId: provider.value, workload: { mode: mode.value,
      parameters: Number(parameters.value), weightPrecision: precision.value, batchSize: Number(batch.value),
      ...(activation.value ? { activationBytesPerSample: Number(activation.value) } : {}),
      ...(trainable.value ? { trainableParameters: Number(trainable.value) } : {}) } }));
  });
  pane.append(result); section.append(pane);
}
