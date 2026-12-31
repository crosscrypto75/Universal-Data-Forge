
function buildDatasetLibrary({ api, el, button, report, folder, destinations }) {
  const area = el('section');
  const facets = el('div');
  const stats = el('p');
  const results = el('div');
  const selected = new Set();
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
  area.append(stats, facets, rowTools, results, output);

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
        card.append(link);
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
    const data = await api('datasets/files?' + params);
    if (version !== revision) return;
    current = data.records;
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
