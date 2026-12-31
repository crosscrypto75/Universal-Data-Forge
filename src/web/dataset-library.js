
function buildDatasetLibrary({ api, el, button, report, folder, destinations }) {
  const area = el('section');
  const facets = el('div');
  const stats = el('p');
  const results = el('div');
  const selected = new Set();
  const reservations = new Map();
  let plan;
  const partitionNames = {
    train: t('Entraînement', 'Training'), validation: t('Validation', 'Validation'), test: t('Test final', 'Final test'),
  };
  const modes = { automatic: t('Automatique', 'Automatic'), manual: t('Manuelle', 'Manual'),
    mixed: t('Mixte', 'Mixed') };
  const splitPanel = el('fieldset');
  const splitStatus = el('p');
  const controlsForSplit = el('div');
  const exportLinks = el('div');
  splitPanel.append(el('legend', t('Préparer les partitions', 'Prepare partitions')), splitStatus,
    controlsForSplit, exportLinks);
  const addField = (text, input) => {
    const label = el('label', text + ' ');
    label.append(input);
    controlsForSplit.append(label);
    return input;
  };
  const mode = addField(t('Méthode', 'Method'), el('select'));
  for (const [id, name] of Object.entries(modes)) mode.add(new Option(name, id));
  mode.onchange = () => render();
  const seed = addField(t('Graine', 'Seed'), el('input'));
  seed.value = 'ufd-v1';
  seed.maxLength = 100;
  const ratios = {};
  for (const [i, [id, name]] of Object.entries(partitionNames).entries()) {
    const input = addField(name + ' %', el('input'));
    input.type = 'number';
    input.min = 0;
    input.max = 100;
    input.step = 1;
    input.value = [80, 10, 10][i];
    ratios[id] = input;
  }
  const privateUse = addField(t('Garder les fichiers privés en usage local', 'Keep private files for local use'), el('input'));
  privateUse.type = 'checkbox';
  const reviewed = addField(t('J’ai contrôlé les variantes proches et les groupes avant verrouillage',
    'I reviewed similar files and groups before locking'), el('input'));
  reviewed.type = 'checkbox';
  reviewed.onchange = () => splitControls();
  button(controlsForSplit, t('Générer la répartition', 'Generate split'), async () => {
    plan = await api('datasets/split', {
      folder, seed: seed.value, mode: mode.value, privateUse: privateUse.checked,
      ratios: Object.fromEntries(Object.entries(ratios).map(([id, input]) => [id, Number(input.value)])),
      assignments: mode.value === 'automatic' ? {} : Object.fromEntries(reservations),
    });
    reviewed.checked = false;
    splitControls();
    render();
  });
  const lock = button(controlsForSplit, t('Verrouiller le test final', 'Lock final test'), async () => {
    if (!window.confirm(t('Verrouiller définitivement cette partition ?', 'Permanently lock this split?'))) return;
    plan = await api('datasets/split/lock', { folder, id: plan.id, reviewed: reviewed.checked });
    splitControls();
    render();
  }, true);
  function splitControls() {
    const locked = Boolean(plan?.lockedAt);
    controlsForSplit.hidden = locked;
    lock.disabled = !plan || locked || !reviewed.checked || !plan.counts.test || !plan.counts.train;
    splitStatus.textContent = !plan
      ? t('Regroupez les variantes et les observations proches avant le verrouillage.',
        'Group similar files and related observations before locking.')
      : [...Object.entries(plan.counts).map(([id, n]) => partitionNames[id] + ' ' + n),
          plan.excluded + t(' exclus', ' excluded'),
          plan.reviewedMatchCoverage + t(' comparés automatiquement', ' compared automatically'),
          locked ? t('Test verrouillé · aucun moteur d’évaluation connecté', 'Test locked · no evaluation engine connected') : '']
        .filter(Boolean).join(' · ');
    exportLinks.replaceChildren();
    if (locked) {
      for (const [id, label] of Object.entries({
        train: t('Exporter entraînement', 'Export training'), validation: t('Exporter validation', 'Export validation'),
        blind: t('Exporter les identifiants aveugles', 'Export blind identifiers'),
      })) {
        const link = el('a', label);
        link.href = '/api/datasets/split/' + (id === 'blind' ? 'blind-index?' : 'export?') +
          new URLSearchParams(id === 'blind' ? { folder } : { folder, partition: id });
        exportLinks.append(link, ' ');
      }
    }
  }
  const filterLabels = {
    type: t('Type', 'Type'), format: t('Format', 'Format'), license: t('Licence', 'License'),
    source: t('Source', 'Source'), status: t('Statut', 'Status'),
  };
  const params = new URLSearchParams({ folder });
  const filters = new Map();
  const destination = el('select');
  destination.setAttribute('aria-label', t('Dataset de destination', 'Destination dataset'));
  destination.add(new Option(t('Choisir un dataset', 'Choose a dataset'), ''));
  for (const item of destinations) {
    if (item.folder.toLowerCase() !== folder.toLowerCase())
      destination.add(new Option(item.name, ':' + item.folder));
  }
  const output = el('a', t('Exporter le manifeste du dataset', 'Export dataset manifest'));
  output.href = '/api/datasets/export?' + params;
  output.download = 'dataset-manifest.json';
  const rowTools = el('div');
  area.append(stats, facets, rowTools, splitPanel, results, output);

  let revision = 0;
  let current = [];
  for (const [key, title] of Object.entries(filterLabels)) {
    const label = el('label', title + ' ');
    const select = el('select');
    select.onchange = () => { selected.clear(); refresh().catch(report); };
    filters.set(key, select);
    label.append(select);
    facets.append(label);
  }
  const count = el('span');
  const all = button(rowTools, t('Sélectionner les résultats', 'Select results'), () => {
    selected.clear();
    for (const item of current.slice(0, 1000)) selected.add(item.id);
    render();
  });
  const clear = button(rowTools, t('Vider la sélection', 'Clear selection'), () => {
    selected.clear();
    render();
  });
  rowTools.append(count, destination);
  async function mutate(action) {
    await api('datasets/membership', {
      folder, target: destination.value.slice(1), ids: [...selected], action,
    });
    selected.clear();
    await refresh();
  }
  const attach = button(rowTools, t('Rattacher', 'Attach'), () => mutate('attach'));
  const move = button(rowTools, t('Déplacer', 'Move'), () => mutate('move'));
  const remove = button(rowTools, t('Retirer du dataset', 'Remove from dataset'), async () => {
    if (window.confirm(t('Retirer cette sélection du dataset ?', 'Remove the selection from this dataset?')))
      await mutate('remove');
  });
  destination.onchange = controls;
  function controls() {
    count.textContent = selected.size + ' / ' + current.length + ' ';
    all.disabled = current.length === 0;
    clear.disabled = selected.size === 0;
    remove.disabled = selected.size === 0;
    attach.disabled = move.disabled = !selected.size || !destination.value ||
      current.some((item) => selected.has(item.id) && item.status !== 'available');
  }
  function annotationPanel(item) {
    const details = el('details');
    const title = el('summary', item.annotation
      ? t('Annotation · version ', 'Annotation · revision ') + item.annotation.version
      : t('Annotation et groupe', 'Annotation and group'));
    const body = el('div');
    details.append(title, body);
    let wasOpened = false;
    details.ontoggle = async () => {
      if (!details.open || wasOpened) return;
      wasOpened = true;
      try {
        const history = await api('datasets/annotation?' + new URLSearchParams({ folder, id: item.id }));
        const last = history.revisions.at(-1);
        const form = el('form');
        const field = (name, value, max = 120) => {
          const label = el('label', name + ' ');
          const input = el('input');
          input.value = value ?? '';
          input.maxLength = max;
          label.append(input);
          form.append(label);
          return input;
        };
        if (!history.fields.length)
          body.append(el('p', t('Annotation spécialisée indisponible pour ce type. Le groupe reste modifiable.',
            'Specialized annotation is unavailable for this type. Grouping is available.')));
        const author = field(t('Auteur de la révision', 'Revision author'), last?.author);
        author.required = true;
        const group = field(t('Groupe de variantes ou de spécimens', 'Variant or specimen group'), last?.group);
        const names = {
          class: t('Classe', 'Class'), identification: t('Identification', 'Identification'),
          category: t('Catégorie', 'Category'), metadata: t('Métadonnées', 'Metadata'),
          language: t('Langage', 'Language'), task: t('Type de tâche', 'Task type'),
        };
        const inputs = history.fields.map((key) => [key, field(names[key], last?.fields[key],
          key === 'metadata' ? 1000 : 160)]);
        const labels = history.fields.length
          ? field(t('Étiquettes séparées par des virgules', 'Comma-separated labels'), last?.labels.join(', '), 1500)
          : null;
        const status = el('select');
        status.setAttribute('aria-label', t('Validation humaine', 'Human validation'));
        status.add(new Option(t('Brouillon', 'Draft'), 'draft'));
        if (history.fields.length) {
          status.add(new Option(t('Validée par une personne', 'Human verified'), 'verified'));
          status.add(new Option(t('Rejetée', 'Rejected'), 'rejected'));
          form.append(status);
        }
        status.value = last?.status ?? 'draft';
        const log = el('ol');
        for (const revision of history.revisions)
          log.append(el('li', [revision.version, revision.author, revision.date, revision.status,
            ...Object.values(revision.fields).filter(Boolean), ...revision.labels, revision.group]
            .filter(Boolean).join(' · ')));
        const save = el('button', t('Enregistrer la révision', 'Save revision'));
        save.type = 'submit';
        form.append(save);
        body.append(form, log);
        let version = last?.version ?? 0;
        form.onsubmit = async (event) => {
          event.preventDefault();
          if (save.disabled) return;
          save.disabled = true;
          try {
            const entry = await api('datasets/annotation', {
              folder, id: item.id, version, author: author.value, group: group.value,
              fields: Object.fromEntries(inputs.map(([key, input]) => [key, input.value])),
              labels: labels?.value.split(',') ?? [], status: status.value,
            });
            version = entry.version;
            item.annotation = entry;
            title.textContent = t('Annotation · version ', 'Annotation · revision ') + version;
            log.append(el('li', [version, entry.author, entry.date, entry.status,
              ...Object.values(entry.fields).filter(Boolean), ...entry.labels, entry.group]
              .filter(Boolean).join(' · ')));
          } catch (error) { report(error); }
          finally { save.disabled = false; }
        };
      } catch (error) {
        wasOpened = false;
        report(error);
      }
    };
    return details;
  }
  function render() {
    results.replaceChildren(...current.map((item) => {
      const card = el('article');
      const label = el('label', item.title ?? item.id);
      const check = el('input');
      check.type = 'checkbox';
      check.checked = selected.has(item.id);
      check.onchange = () => {
        if (check.checked && selected.size >= 1000) {
          check.checked = false;
          report(Error(t('Maximum de 1 000 éléments par opération', 'Maximum 1,000 items per operation')));
          return;
        }
        if (check.checked) selected.add(item.id);
        else selected.delete(item.id);
        controls();
      };
      label.prepend(check);
      card.append(label, el('p', [item.type, item.format, item.source, item.license ?? item.rights,
        t({ available: 'Disponible', pending: 'En attente', failed: 'Échec' }[item.status], item.status),
        item.provenance.creator, item.provenance.doi, item.provenance.revision, item.sha256]
        .filter(Boolean).join(' · ')));
      if (/^https:\/\//.test(item.provenance.sourceUrl ?? '')) {
        const link = el('a', t('Page source', 'Source page'));
        link.href = item.provenance.sourceUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        card.append(link, ' ');
      }
      if (item.status === 'available') {
        const link = el('a', t('Télécharger le fichier vérifié', 'Download verified file'));
        link.href = '/api/datasets/file?' + new URLSearchParams({ folder, id: item.id });
        card.append(link, annotationPanel(item));
        const assignment = plan?.assignments.find((entry) => entry.id === item.id);
        if (assignment) card.append(el('p', partitionNames[assignment.partition]));
        if (!plan?.lockedAt && mode.value !== 'automatic' && item.rights !== 'pending' && item.type !== 'model') {
          const label = el('label', t('Réserver pour ', 'Reserve for '));
          const select = el('select');
          select.add(new Option(t('Sans réservation', 'No reservation'), ''));
          for (const [id, name] of Object.entries(partitionNames)) select.add(new Option(name, id));
          select.value = reservations.get(item.id) ?? '';
          select.onchange = () => {
            if (select.value) reservations.set(item.id, select.value);
            else reservations.delete(item.id);
          };
          label.append(select);
          card.append(label);
        }
      }
      return card;
    }));
    controls();
  }
  async function refresh() {
    const version = ++revision;
    for (const [key, select] of filters) {
      if (select.value) params.set(key, select.value);
      else params.delete(key);
    }
    const [data, savedPlan] = await Promise.all([api('datasets/files?' + params),
      api('datasets/split?' + new URLSearchParams({ folder }))]);
    if (version !== revision) return;
    current = data.records;
    if (!plan && savedPlan) {
      seed.value = savedPlan.seed;
      mode.value = savedPlan.mode;
      for (const [id, input] of Object.entries(ratios)) input.value = savedPlan.ratios[id];
    }
    plan = savedPlan;
    splitControls();
    stats.textContent = [
      data.stats.total + t(' entrées', ' entries'),
      data.stats.uniqueFiles + t(' fichiers uniques', ' unique files'),
      data.stats.bytes.toLocaleString() + t(' octets référencés', ' referenced bytes'),
    ].join(' · ');
    for (const [key, select] of filters) {
      const previous = select.value;
      select.replaceChildren(new Option(t('Tous', 'All'), ''), ...Object.entries(data.stats.facets[key])
        .map(([name, size]) => new Option(name + ' (' + size + ')', name)));
      select.value = previous;
    }
    render();
  }
  return { area, refresh };
}
