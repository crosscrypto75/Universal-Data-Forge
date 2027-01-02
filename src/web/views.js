if (query) {
  const panel = $('module'),
    home = $('start'),
    notice = $('notice');
  let navigation = 0;
  let model,
    route,
    revision = 0,
    timer;
  const el = (tag, text) => {
    const n = document.createElement(tag);
    if (text != null) n.textContent = text;
    return n;
  };
  function row(title, subtitle) {
    const block = el('article');
    block.append(el('h3', title), el('p', subtitle));
    panel.append(block);
    return block;
  }
  function report(error) {
    notice.textContent = error.message;
  }
  function button(parent, title, run, disabled = false) {
    const b = el('button', title);
    b.type = 'button';
    b.disabled = disabled;
    b.onclick = async () => {
      try {
        await run();
      } catch (error) {
        report(error);
      }
    };
    parent.append(b);
    return b;
  }
  function field(parent, title, value, options) {
    const label = el('label', title);
    const input = el(options ? 'select' : 'input');
    if (options) for (const [v, name] of options) input.add(new Option(name, v));
    else {
      input.required = true;
      input.maxLength = 80;
    }
    input.value = value;
    label.append(input);
    parent.append(label);
    return input;
  }
  function form(parent, submit, caption = t('Enregistrer', 'Save')) {
    const f = el('form');
    parent.append(f);
    f.onsubmit = async (event) => {
      event.preventDefault();
      const b = f.querySelector('button');
      b.disabled = true;
      try {
        await submit();
      } catch (error) {
        report(error);
      } finally {
        b.disabled = false;
      }
    };
    const save = el('button', caption);
    save.className = 'primary';
    f.append(save);
    save.style.order = '1';
    return f;
  }
  async function api(path, body) {
    const res = await fetch(
      '/api/' + path,
      body
        ? {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {},
    );
    const data = await res.json();
    if (!res.ok) throw Error(data.error);
    return data;
  }
  function sync(defaults = false) {
    localUI.sync(model, defaults);

    $('folders').replaceChildren(
      ...model.datasets.filter((d) => d.folder).map((d) => new Option(d.name, d.folder)),
    );
    if (defaults) {
      const s = model.settings;
      document.documentElement.dataset.theme = s.theme;
      themeButton.setAttribute('aria-pressed', String(s.theme === 'dark'));
      if (english !== (s.language === 'en')) $('lang').onclick();
      folder.value = s.folder;
      folder.oninput();
      $('limit').value = s.limit;
      $('license').value = s.license;
      remoteSource(activeSource);
    }
    update();
  }
  async function save(data) {
    model = await api('workspace', data);
    sync(data.action === 'settings');
    show();
    notice.textContent = t('Modification enregistrée.', 'Changes saved.');
  }
  function connectors() {
    for (const source of model.sources) {
      const block = row(
        source.name,
        source.name === 'Local'
          ? t('Fichiers et dossiers privés', 'Private files and folders') +
              ' · ' +
              source.types.length +
              ' formats / types'
          : source.available
            ? t(
                'Photographies · vérification des licences par image',
                'Photos · individual license checks',
              )
            : t('À venir', 'Coming soon'),
      );
      button(
        block,
        source.enabled ? t('Désactiver', 'Disable') : t('Activer', 'Enable'),
        () => save({ action: 'source', name: source.name, enabled: !source.enabled }),
        !source.available || jobActive || searchBusy || localUI.busy,
      );
      if (source.available) {
        const result = el('p');
        result.setAttribute('role', 'status');
        const probe = button(
          block,
          t('Tester la connexion', 'Test connection'),
          async () => {
            probe.disabled = true;
            result.textContent = t('Vérification en cours…', 'Checking…');
            try {
              const data = await api('connectors/check', { source: source.name });
              result.textContent =
                t('Réponse reçue', 'Response received') +
                ' · ' +
                data.sample +
                ' · ' +
                data.elapsedMs +
                ' ms';
            } catch (error) {
              result.textContent = t('Échec du test', 'Check failed') + ' · ' + error.message;
            } finally {
              probe.disabled = false;
            }
          },
          !source.enabled,
        );
        block.append(result);
      }
    }
  }
  function preferences() {
    const block = row(
      t('Valeurs par défaut', 'Defaults'),
      t('Appliquées immédiatement et au prochain lancement.', 'Applied now and at next launch.'),
    );
    const f = form(block, () =>
      save({
        action: 'settings',
        theme: theme.value,
        language: language.value,
        folder: dest.value.trim(),
        limit: Number(limit.value),
        license: license.value,
        historyEnabled: historyChoice.value === 'on',
      }),
    );
    const theme = field(f, t('Thème', 'Theme'), document.documentElement.dataset.theme, [
      ['dark', t('Sombre', 'Dark')],
      ['light', t('Clair', 'Light')],
    ]);
    const language = field(f, t('Langue', 'Language'), document.documentElement.lang, [
      ['fr', 'Français'],
      ['en', 'English'],
    ]);
    const historyChoice = field(
      f,
      t('Nouvelles recherches', 'New searches'),
      model.settings.historyEnabled === false ? 'off' : 'on',
      [
        ['on', t('Conserver localement', 'Save locally')],
        ['off', t('Ne pas conserver', 'Do not save')],
      ],
    );
    const dest = field(f, t('Sous-dossier', 'Subfolder'), model.settings.folder);
    dest.maxLength = 64;
    const limit = field(f, 'Maximum', model.settings.limit);
    limit.type = 'number';
    limit.min = 1;
    limit.max = 50;
    const license = field(
      f,
      t('Licence', 'License'),
      model.settings.license,
      Array.from($('license').options, (o) => [o.value, o.textContent]),
    );
  }
  function enabled(name) {
    return model.sources.some((s) => s.name === name && s.enabled);
  }
  function replay(entry) {
    if (jobActive || searchBusy || localUI.busy || !enabled(entry.source))
      throw Error(
        t('Vérifiez la source et les tâches en cours.', 'Check source and active tasks.'),
      );
    query.value = entry.sample ? '' : entry.query;
    if (entry.limit) $('limit').value = entry.limit;
    if (entry.license) $('license').value = entry.license;
    if (entry.folder !== undefined) {
      folder.value = entry.folder;
      folder.oninput();
    }
    localUI.choose(entry.type ?? 'image', entry.source);
    if (entry.source === 'Hugging Face')
      for (const key of hfKeys) $('hf-' + key).value = entry.filters?.[key] ?? '';
    update();
    location.hash = 'home';
    searchButton.click();
  }
  function historyView() {
    if (model.settings.historyEnabled === false)
      panel.append(
        el(
          'p',
          t(
            'Enregistrement des recherches désactivé dans Paramètres.',
            'Search history disabled in Settings.',
          ),
        ),
      );
    if (!model.history.length)
      panel.append(el('p', t('Aucune recherche enregistrée.', 'No saved searches.')));
    for (const h of model.history) {
      const block = row(
        h.query,
        [h.source, new Date(h.date).toLocaleString(), h.license, h.count + ' / ' + h.limit].join(
          ' · ',
        ),
      );
      button(block, t('Relancer', 'Run again'), () => replay(h), !enabled(h.source));
      button(block, t('Retirer de l’historique', 'Remove from history'), () =>
        save({ action: 'forget', id: h.id }),
      );
    }
  }
  function projects() {
    for (const p of [null, ...model.projects]) {
      const members = p ? model.datasets.filter((d) => d.project === p.id) : [];
      const block = row(
        p ? p.name : t('Nouveau projet', 'New project'),
        p
          ? members.map((d) => d.name).join(' · ') ||
              t('Aucun dataset associé', 'No linked datasets')
          : '',
      );
      const f = form(
        block,
        () => save({ action: 'project', id: p?.id, name: name.value }),
        p ? t('Renommer', 'Rename') : t('Créer', 'Create'),
      );
      const name = field(f, t('Nom', 'Name'), p?.name || '');
      if (p)
        button(block, t('Gérer les datasets', 'Manage datasets'), () => {
          location.hash = 'datasets';
        });
    }
  }
  function datasetRights(block, dataset) {
    const section = el('details');
    section.append(el('summary', t('Droits et conservation', 'Rights and retention')));
    const choices = [
      ['retain', t('Conserver', 'Retain')], ['train', t('Entraîner', 'Train')],
      ['validate', t('Valider', 'Validate')], ['evaluate', t('Évaluer', 'Evaluate')],
      ['remote-transfer', t('Transférer via SSH', 'Transfer over SSH')],
      ['redistribute', t('Redistribuer le dataset', 'Redistribute dataset')],
      ['analyze-metrics', t('Analyser les métriques historiques', 'Analyze historical metrics')],
      ['publish-model', t('Publier le modèle', 'Publish model')],
    ];
    const inputs = choices.map(([id, title]) => {
      const input = el('input'); input.type = 'checkbox'; input.value = id;
      const label = el('label', title); label.prepend(input); section.append(label);
      return input;
    });
    const operation = el('select');
    for (const [value, title] of [['grant', t('Autoriser', 'Grant')], ['deny', t('Refuser', 'Deny')],
      ['mark-deletion', t('Marquer pour suppression', 'Mark for deletion')]]) {
      const option = el('option', title); option.value = value; operation.append(option);
    }
    const field = (title, type) => {
      const input = el('input'); input.type = type;
      const label = el('label', title); label.append(input); section.append(label);
      return input;
    };
    section.append(operation);
    const reference = field(t('Référence justificative', 'Evidence reference'), 'text');
    const expires = field(t('Expiration de la permission', 'Permission expiry'), 'date');
    const retain = field(t('Fin de conservation', 'Retention end'), 'date');
    const attribution = field(t('Attribution obligatoire', 'Attribution required'), 'checkbox');
    const personalData = field(t('Données personnelles', 'Personal data'), 'checkbox');
    const confirmed = field(t('Je confirme cette décision pour les fichiers actuels du dataset',
      'I confirm this decision for the current dataset files'), 'checkbox');
    const status = el('ul'); status.setAttribute('aria-live', 'polite');
    const refresh = async () => {
      const { counts } = await api('datasets/rights?' + new URLSearchParams({ folder: dataset.folder }));
      status.replaceChildren(...choices.map(([id, title]) => {
        const totals = counts[id] ?? {};
        return el('li', title + ' · ' + (totals.allowed ?? 0) + t(' autorisés · ', ' allowed · ') +
          (totals['review-required'] ?? 0) + t(' à examiner · ', ' to review · ') +
          (totals.denied ?? 0) + t(' refusés', ' denied'));
      }));
    };
    const effectiveDate = (value) => value ? value + 'T00:00:00Z' : undefined;
    const save = button(section, t('Enregistrer la décision', 'Save decision'), async () => {
      const deletion = operation.value === 'mark-deletion';
      await api('datasets/rights', { folder: dataset.folder, all: true, confirmed: confirmed.checked,
        kind: deletion ? 'mark-deletion' : 'statement', effect: operation.value, reference: reference.value,
        uses: inputs.filter((input) => input.checked).map((input) => input.value),
        expiresAt: effectiveDate(expires.value), retentionUntil: effectiveDate(retain.value),
        requiresAttribution: attribution.checked, personalData: personalData.checked });
      confirmed.checked = false;
      update();
      await refresh();
    }, true);
    const update = () => {
      const deletion = operation.value === 'mark-deletion';
      for (const input of inputs) input.disabled = deletion;
      save.disabled = !confirmed.checked || reference.value.trim().length < 8 ||
        (!deletion && !inputs.some((input) => input.checked));
    };
    section.addEventListener('input', update);
    button(section, t('Vérifier les droits', 'Check rights'), refresh);
    const planResult = el('p'); planResult.setAttribute('role', 'status');
    button(section, t('Consulter le plan de suppression', 'Review deletion plan'), async () => {
      const plan = await api('datasets/rights?' + new URLSearchParams({ folder: dataset.folder, 'deletion-plan': '1' }));
      planResult.textContent = t('Suppression non exécutée. Éléments à examiner ', 'Deletion pending. Items to review ') +
        (plan.items.length + plan.models.length) + ' · ' + t('preuves conservées', 'proof records preserved');
    });
    section.append(status, planResult); block.append(section);
  }
  function datasetImport(block, dataset) {
    const details = el('details');
    details.append(el('summary', t('Import ZIP et contrôle qualité', 'ZIP import and quality checks')));
    const file = el('input');
    file.type = 'file';
    file.accept = '.zip,application/zip';
    file.setAttribute('aria-label', t('Archive ZIP', 'ZIP archive'));
    const manifest = el('input');
    manifest.placeholder = t('Manifeste CSV ou JSONL dans le ZIP (facultatif)', 'CSV or JSONL manifest inside ZIP (optional)');
    manifest.setAttribute('aria-label', t('Manifeste interne', 'Archive manifest'));
    const consent = el('input');
    consent.type = 'checkbox';
    const consentLabel = el('label', t('Je confirme le droit de conservation privée.', 'I confirm permission for private retention.'));
    consentLabel.prepend(consent);
    const status = el('p');
    status.setAttribute('role', 'status');
    const list = el('ul');
    details.append(file, manifest, consentLabel);
    const start = button(details, t('Importer le ZIP', 'Import ZIP'), async () => {
      const selected = file.files[0];
      if (!selected || !consent.checked) return;
      start.disabled = true;
      status.textContent = t('Vérification et import en cours', 'Verifying and importing');
      try {
        const query = new URLSearchParams({ folder: dataset.folder });
        if (manifest.value.trim()) query.set('manifest', manifest.value.trim());
        const response = await fetch('/api/local/import-zip?' + query, {
          method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' },
          body: selected,
        });
        const result = await response.json();
        if (!response.ok) throw Error(result.error);
        status.textContent = result.counts.imported + t(' importés · ', ' imported · ') +
          result.counts.existing + t(' existants · ', ' existing · ') + result.counts.rejected + t(' refusés', ' rejected');
        list.replaceChildren(...result.items.filter((item) => item.code)
          .map((item) => el('li', item.path + ' · ' + item.code)));
        consent.checked = false;
      } finally { start.disabled = !file.files.length || !consent.checked; }
    }, true);
    file.onchange = consent.onchange = () => { start.disabled = !file.files.length || !consent.checked; };
    button(details, t('Analyser le dataset', 'Check dataset quality'), async () => {
      const result = await api('datasets/quality?' + new URLSearchParams({ folder: dataset.folder }));
      const { files, errors, warnings } = result.summary;
      status.textContent = files + t(' fichiers examinés · ', ' files checked · ') + errors +
        t(' erreurs · ', ' errors · ') + warnings + t(' avertissements', ' warnings');
      list.replaceChildren(...result.findings.map((finding) =>
        el('li', [finding.severity, finding.code, finding.itemIds.length].join(' · '))));
    });
    details.append(status, list);
    block.append(details);
  }
  function datasets() {
    for (const d of [null, ...model.datasets]) {
      const block = row(
        d ? d.name : t('Nouveau dataset', 'New dataset'),
        d
          ? './data/' +
              d.folder +
              ' · ' +
              (d.downloaded || 0) +
              ' / ' +
              (d.count || 0) +
              t(' fichiers au manifeste', ' files in manifest')
          : t(
              'Le dossier sera créé au premier téléchargement.',
              'The first download creates the folder.',
            ),
      );
      const f = form(
        block,
        () => {
          const key = d ? d.folder : dest.value.trim();
          if (!d && model.datasets.some((item) => item.folder.toLowerCase() === key.toLowerCase()))
            throw Error(t('Dossier déjà associé.', 'Folder already linked.'));
          return save({ action: 'dataset', folder: key, name: name.value, project: project.value });
        },
        d ? t('Enregistrer', 'Save') : t('Créer', 'Create'),
      );
      const name = field(f, t('Nom', 'Name'), d?.name || '');
      const dest = d ? null : field(f, t('Sous-dossier', 'Subfolder'), '');
      const project = field(f, t('Projet', 'Project'), d?.project || '', [
        ['', t('Sans projet', 'No project')],
        ...model.projects.map((p) => [p.id, p.name]),
      ]);
      if (!d) continue;
      if (model.sources.some((s) => s.name === 'Local' && s.enabled)) datasetImport(block, d);
      datasetRights(block, d);
      button(
        block,
        t('Collecter ici', 'Collect here'),
        () => {
          folder.value = d.folder;
          localUI.destination(d.folder);
          folder.oninput();
          location.hash = 'home';
        },
        localUI.busy || jobActive,
      );
      if (model.sources.some((s) => s.name === 'Local' && s.enabled) && d.localTypes?.length)
        button(
          block,
          t('Voir les fichiers locaux', 'Browse local files'),
          () => {
            localUI.destination(d.folder);
            localUI.choose(d.localTypes[0], 'Local');
            location.hash = 'home';
          },
          localUI.busy,
        );
      const library = buildDatasetLibrary({ api, el, button, report, folder: d.folder, destinations: model.datasets });
      library.area.hidden = true;
      button(block, t('Ouvrir le dataset', 'Open dataset'), async () => {
        library.area.hidden = !library.area.hidden;
        if (!library.area.hidden) await library.refresh();
      });
      block.append(library.area);
    }
  }
  async function collection(version) {
    const list = await api('jobs');
    if (version !== revision) return;
    const localMode = $('provider').value === 'Local';
    if (localMode) {
      const summary = row(
        t('Import local', 'Local import'),
        $('local-folder').value + ' · ' + $('local-count').textContent,
      );
      summary.append(el('pre', $('local-report').textContent));
      button(summary, t('Voir la sélection locale', 'View local selection'), () => {
        location.hash = 'home';
      });
      if (localUI.busy && !$('halt-import').hidden)
        button(
          summary,
          t('Arrêter après le fichier en cours', 'Stop after current file'),
          () => $('halt-import').click(),
          $('halt-import').disabled,
        );
    }
    if (!localMode && sourceEnabled) {
      const block = row(
        t('Sélection actuelle · ', 'Current selection · ') + activeSource,
        selected.size + ' · ./data/' + folder.value + '/downloads/',
      );
      button(block, t('Modifier la sélection', 'Edit selection'), () => {
        location.hash = 'home';
      });
      button(
        block,
        t('Télécharger', 'Download'),
        async () => {
          await downloadButton.onclick();
          if (!jobActive) notice.textContent = statusEl.textContent;
          show();
        },
        downloadButton.disabled,
      );
    }
    button(panel, t('Actualiser', 'Refresh'), () => navigate());
    if (!list.length && !localMode)
      panel.append(el('p', t('Aucune tâche dans cette session.', 'No jobs this session.')));
    for (const job of list) {
      const failed = job.results.filter((r) => r.error).length;
      const state =
        job.status === 'stopped'
          ? t('Arrêté', 'Stopped')
          : job.status === 'running'
            ? job.stopRequested
              ? t('Arrêt demandé', 'Stopping')
              : job.queued
                ? t('En attente', 'Queued')
                : t('En cours', 'Running')
            : job.error || failed
              ? t('Erreur', 'Error')
              : t('Terminé', 'Finished');
      const card = row(
        job.query + ' · ' + state,
        job.source +
          ' · ' +
          new Date(job.started).toLocaleString() +
          ' · ./data/' +
          job.folder +
          '/downloads/',
      );
      const bar = el('progress');
      bar.max = job.total;
      bar.value = job.completed;
      const count = el('span', ' ' + job.completed + ' / ' + job.total);
      card.append(bar, count);
      if (job.status === 'running' && (job.queued || job.completed + 1 < job.total)) {
        button(
          card,
          job.queued
            ? t('Retirer de la file', 'Remove from queue')
            : t('Arrêter après le fichier en cours', 'Stop after current file'),
          async () => {
            await api('jobs/' + encodeURIComponent(job.id) + '/stop', {});
            if (route === 'collection') show();
          },
          job.stopRequested,
        );
      }
      if (job.error) card.append(el('p', job.error));
      for (const item of job.results)
        card.append(el('p', item.error || item.download?.path || item.photoId));
      if (job.status !== 'running')
        button(
          card,
          t('Rechercher à nouveau', 'Review again'),
          () => replay(job),
          !enabled(job.source),
        );
    }
    if (localUI.busy || jobActive || list.some((j) => j.status === 'running'))
      timer = setTimeout(show, 1000);
  }
  function models() {
    if (!model.models?.length) row(t('Aucun modèle enregistré', 'No saved models'),
      t('Référencez ou téléchargez un modèle depuis Hugging Face.', 'Reference or download a model from Hugging Face.'));
    for (const item of model.models ?? []) {
      const block = row(item.title ?? item.repository ?? item.filename,
        [item.source, item.license, item.revision, item.reference ? t('Référence distante', 'Remote reference') : item.download?.path,
          item.compatibility === 'inference' ? t('Inférence', 'Inference') : t('Compatibilité inconnue', 'Compatibility unknown')]
          .filter(Boolean).join(' · '));
      if (item.sourceUrl) {
        const link = el('a', t('Page source', 'Source page'));
        link.href = item.sourceUrl;
        link.rel = 'noopener noreferrer';
        link.target = '_blank';
        block.append(link);
      }
    }
  }
  const training = () => buildTrainingView({ panel, datasets: model.datasets, projects: model.projects, api, el, button, report });
  const ai = () => buildAiConnectionsView({ panel, api, el, button });
  const blind = () => buildBlindView({ panel, datasets: model.datasets, api, el, report });
  const comparison = () => buildBenchmarkView({ panel, api, el, button, report });
  const views = { collection, connectors, preferences, datasets, models, training, ai, blind, comparison, history: historyView, projects };
  function show() {
    clearTimeout(timer);
    const version = ++revision;
    route = location.hash.slice(1);
    if (!Object.hasOwn(views, route)) route = 'home';
    panel.hidden = route === 'home';
    home.hidden = !panel.hidden;
    panel.replaceChildren();
    for (const a of document.querySelectorAll('nav a')) {
      if (a.hash === '#' + route) {
        a.setAttribute('aria-current', 'page');
        document.title = a.textContent + ' · Universal Data Forge';
        if (!panel.hidden) panel.append(el('h1', a.textContent));
      } else a.removeAttribute('aria-current');
    }

    if (!panel.hidden) Promise.resolve(views[route](version)).catch(report);
  }
  async function navigate() {
    const request = ++navigation;
    notice.textContent = '';
    window.scrollTo(0, 0);
    const initial = !model;
    try {
      const latest = await api('workspace');
      if (request !== navigation) return;
      model = latest;
      sync(initial);
      show();
      if (!panel.hidden) panel.focus({ preventScroll: true });
      else if (!initial)
        ($('provider').value === 'Local' ? $('local-query') : query).focus({ preventScroll: true });
    } catch (error) {
      report(error);
    }
  }
  window.addEventListener('hashchange', navigate);
  window.addEventListener('ufd:idle', () => {
    if (['connectors', 'history', 'collection', 'datasets'].includes(route)) navigate();
  });
  let appearanceQueue = Promise.resolve();
  function storeAppearance() {
    if (!model) return;
    const change = {
      action: 'appearance',
      theme: document.documentElement.dataset.theme,
      language: document.documentElement.lang,
    };
    appearanceQueue = appearanceQueue
      .then(async () => {
        const updated = await api('workspace', change);
        Object.assign(model.settings, {
          theme: updated.settings.theme,
          language: updated.settings.language,
        });
      })
      .catch(report);
  }
  themeButton.addEventListener('click', () => {
    storeAppearance();
    if (route === 'preferences') show();
  });
  $('lang').addEventListener('click', storeAppearance);
  $('lang').addEventListener('click', () => {
    if (model) {
      localUI.sync(model, false);
      show();
    }
  });
  navigate();
}
