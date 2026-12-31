const $ = (id) => document.querySelector('#' + id);
let english = false;
const t = (fr, en) => (english ? en : fr);
const folder = $('folder'),
  query = $('query'),
  all = $('all');

const sidebar = document.querySelector('#sidebar'),
  sidebarToggle = document.querySelector('#sidebar-toggle'),
  floating = document.querySelector('#floating-progress'),
  floatingState = document.querySelector('#floating-state'),
  floatingFill = document.querySelector('#floating-fill'),
  floatingPercent = document.querySelector('#floating-percent'),
  gauge = document.querySelector('#progress-gauge'),
  statusEl = document.querySelector('#status'),
  rowsEl = document.querySelector('#gallery'),
  downloadButton = document.querySelector('#download'),
  searchButton = document.querySelector('#search'),
  themeButton = document.querySelector('#theme'),
  jobDetails = document.querySelector('#job-details'),
  resultsEl = document.querySelector('#job-results'),
  countEl = document.querySelector('#result-count'),
  selectionCount = document.querySelector('#selection-count'),
  progressState = document.querySelector('#progress-state'),
  progressPercent = document.querySelector('#progress-percent'),
  progressFill = document.querySelector('#progress-fill'),
  progressTrack = document.querySelector('#progress-track');
const systemTheme = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
const effectiveDark = () => systemTheme?.matches ?? false;
themeButton.setAttribute(
  'aria-pressed',
  String(
    (document.documentElement.dataset.theme ?? (effectiveDark() ? 'dark' : 'light')) === 'dark',
  ),
);
systemTheme?.addEventListener?.('change', (event) => {
  if (!document.documentElement.dataset.theme)
    themeButton.setAttribute('aria-pressed', String(event.matches));
});
themeButton.onclick = () => {
  const root = document.documentElement,
    current = root.dataset.theme ?? (effectiveDark() ? 'dark' : 'light'),
    next = current === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  themeButton.setAttribute('aria-pressed', String(next === 'dark'));
};
let records = [],
  searchId = null,
  jobActive = false,
  searchBusy = false,
  selected = new Set();
sidebarToggle.onclick = () => {
  const hidden = !sidebar.hidden;
  sidebar.hidden = hidden;
  sidebarToggle.setAttribute('aria-expanded', String(!hidden));
  sidebarToggle.setAttribute(
    'aria-label',
    hidden ? 'Afficher la barre latérale' : 'Masquer la barre latérale',
  );
  sidebarToggle.title = hidden ? 'Afficher la barre latérale' : 'Masquer la barre latérale';
};
function paintProgress(job, percent, state) {
  progressState.textContent = state + ' · ' + job.completed + ' / ' + job.total + ' photos';
  progressPercent.textContent = percent + ' %';
  gauge.style.setProperty('--progress', String(percent));
  progressTrack.setAttribute('aria-valuemax', String(job.total));
  progressTrack.setAttribute('aria-valuenow', String(job.completed));
  progressFill.style.width = percent + '%';
  floating.hidden = false;
  floatingState.textContent = state + ' · ' + job.completed + ' / ' + job.total;
  floatingPercent.textContent = percent + ' %';
  floatingFill.style.width = percent + '%';
}
function setAmbient() {
  const image = records.find((r) => !r.extension && r.type !== 'code' && r.eligibility === 'eligible' && r.mediaUrl);
  const value = image
    ? 'url("/api/previews/' +
      encodeURIComponent(image.photoId) +
      '?searchId=' +
      encodeURIComponent(searchId) +
      '")'
    : 'none';
  document.documentElement.style.setProperty('--ambient', value);
}
let sourceEnabled = !query;
let activeSource = 'GBIF';
const hfKeys = ['task', 'architecture', 'format', 'licenseId'];
function hfFilters() {
  return Object.fromEntries(hfKeys.map((key) => [key, $('hf-' + key)?.value.trim() ?? '']));
}
function formatBytes(bytes) {
  return bytes.toLocaleString() + t(' octets', ' bytes');
}
function selectedBytes() {
  return records.reduce((total, record) => total + (selected.has(record.photoId) ? record.size ?? 0 : 0), 0);
}
function remoteSource(name) {
  const changed = name !== activeSource;
  activeSource = name;
  sourceEnabled = !!name;
  const bio = name === 'GBIF';
  const code = name === 'GitHub';
  const hf = name === 'Hugging Face';
  const zenodo = name === 'Zenodo';
  const filters = $('hf-filters');
  if (filters) filters.hidden = !hf;
  if (hf) {
    const format = $('hf-format');
    const previous = format.value;
    const formats = { model: ['gguf', 'safetensors'], structured: ['csv', 'tsv', 'json', 'jsonl', 'parquet'], text: ['txt', 'md', 'rst'] };
    const choices = formats[$('data-type').value] ?? [];
    format.replaceChildren(new Option(t('Tous les formats', 'All formats'), ''), ...choices.map((ext) => new Option(ext, ext)));
    if (choices.includes(previous)) format.value = previous;
  }
  const license = $('license');
  for (const option of license.options) {
    option.disabled = (code || hf) && ['cc0', 'by', 'by-sa'].includes(option.value);
    if (option.value === 'eligible')
      option.textContent = (code || hf || zenodo) ? t('Licences admissibles', 'Eligible licenses') : 'CC0, CC BY, CC BY-SA';
  }
  if (license.selectedOptions[0]?.disabled) license.value = 'eligible';
  $('species-help').hidden = !bio;
  query.placeholder = zenodo ? t('Mots-cl\u00e9s ou DOI Zenodo', 'Keywords or Zenodo DOI') : hf ? t('Nom du dépôt ou mots-clés', 'Repository name or keywords') : code ? t('Ex. lodash/lodash ou utilitaire JavaScript', 'Try lodash/lodash or JavaScript utility') : bio
    ? t('Ex. Des photos de cèpes de Bordeaux', 'Try photos of porcini mushrooms')
    : t('Ex. phare, architecture, océan', 'Try lighthouse, architecture, ocean');
  $('limit').max = name === 'Openverse' ? 20 : 50;
  if (Number($('limit').value) > Number($('limit').max)) $('limit').value = $('limit').max;
  if (changed) {
    selected.clear();
    records = [];
    searchId = null;
    taxonChoices = [];
    rowsEl.replaceChildren();
    countEl.textContent = '';
    setAmbient();
  }
  if (!searchId && !taxonChoices.length && !jobActive && !searchBusy)
    statusEl.textContent = bio
      ? t(
          'Saisissez un nom français, anglais ou scientifique, ou lancez l’exemple champignons.',
          'Enter a French, English or scientific name, or try the mushroom sample.',
        )
      : t(
          'Saisissez des mots-clés. Vérifiez la licence sur la page source.',
          'Enter keywords. Check the license on the source page.',
        );
  update();
}
function update() {
  searchButton.disabled = jobActive || searchBusy;
  const chosen = [...selected];
  selectionCount.textContent = ['Hugging Face', 'Zenodo'].includes(activeSource) && chosen.length
    ? chosen.length + ' · ' + formatBytes(selectedBytes()) : chosen.length;
  if ($('hf-filters')) $('hf-filters').disabled = searchBusy || jobActive;
  downloadButton.disabled = jobActive || searchBusy || chosen.length === 0;
  if (all) {
    const available = records.filter((r) => r.mediaUrl && r.eligibility === 'eligible');
    all.disabled = jobActive || searchBusy || !available.length;
    all.textContent =
      chosen.length && chosen.length === available.length
        ? t('Désélectionner', 'Clear selection')
        : t('Tout sélectionner', 'Select all');
    for (const id of ['query', 'limit', 'license', 'folder', 'lang'])
      $(id).disabled = jobActive || searchBusy;
    if ($('remote-panel') && !$('remote-panel').hidden) {
      $('provider').disabled = jobActive || searchBusy || $('provider').options.length <= 1;
      $('data-type').disabled = jobActive || searchBusy;
    }
  }
  if (!sourceEnabled) {
    searchButton.disabled = true;
    downloadButton.disabled = true;
  }
  document
    .querySelectorAll('.photo-select')
    .forEach(
      (input) =>
        (input.disabled =
          jobActive ||
          searchBusy ||
          !records.some(
            (r) =>
              r.photoId === input.dataset.photoId && r.eligibility === 'eligible' && r.mediaUrl,
          )),
    );
}
function render() {
  rowsEl.replaceChildren(
    ...records.map((r) => {
      const card = document.createElement('article');
      card.className = 'photo';
      const media = document.createElement('div');
      media.className = 'photo-media';
      card.append(media);
      const safe = r.eligibility === 'eligible' && r.mediaUrl;
      if (safe && ['audio', 'video'].includes(r.type)) {
        if (r.size > 10_000_000) {
          media.textContent = t('Fichier trop volumineux pour un aper\u00e7u', 'File too large to preview');
        } else {
          const player = document.createElement(r.type);
          player.controls = true;
          player.preload = 'none';
          player.setAttribute('aria-label', r.title);
          if (r.type === 'video') player.width = 320;
          player.src = '/api/previews/' + encodeURIComponent(r.photoId) + '?searchId=' + encodeURIComponent(searchId);
          player.addEventListener('error', () => {
            player.remove();
            media.textContent = t('Aper\u00e7u indisponible', 'Preview unavailable');
          }, { once: true });
          media.append(player);
        }
      } else if (r.source === 'Hugging Face') {
        media.textContent = r.extension ? '.' + r.extension + ' · ' + formatBytes(r.size) : t('Référence distante', 'Remote reference');
      } else if (r.extension) {
        media.textContent = '.' + r.extension + (r.size ? ' - ' + formatBytes(r.size) : '');
      } else if (safe) {
        const image = document.createElement('img');
        image.src =
          '/api/previews/' +
          encodeURIComponent(r.photoId) +
          '?searchId=' +
          encodeURIComponent(searchId);
        image.alt = t('Aperçu : ', 'Preview: ') + (r.title || r.scientificName || r.photoId);
        image.loading = 'lazy';
        image.width = 320;
        image.height = 180;
        image.addEventListener(
          'error',
          () => {
            image.remove();
            const unavailable = document.createElement('div');
            unavailable.className = 'img-unavailable';
            unavailable.setAttribute('role', 'img');
            unavailable.setAttribute('aria-label', t('Aperçu indisponible', 'Preview unavailable'));
            unavailable.textContent = t('Aperçu indisponible', 'Preview unavailable');
            media.append(unavailable);
          },
          { once: true },
        );
        media.append(image);
      } else {
        const unavailable = document.createElement('div');
        unavailable.className = 'img-unavailable';
        unavailable.setAttribute('role', 'img');
        unavailable.setAttribute(
          'aria-label',
          'Aperçu indisponible : droits non admissibles ou en attente',
        );
        unavailable.textContent = t('Droits en attente', 'Rights pending');
        media.append(unavailable);
      }
      const body = document.createElement('div');
      body.className = 'photo-body';
      const name = document.createElement('div');
      name.className = 'photo-name';
      name.textContent = r.title || r.scientificName || r.photoId;
      const meta = document.createElement('div');
      meta.className = 'photo-meta';
      meta.textContent =
        (r.license || t('Licence en attente', 'License pending')) +
        ' · ' +
        (r.type === 'image' || r.extension || r.source === 'Hugging Face'
          ? r.source
          : t('Identification non vérifiée', 'Unverified identification'));
      body.append(name, meta);
      const author = document.createElement('div');
      author.className = 'photo-meta';
      author.textContent = r.creator ?? r.author ?? t('Auteur inconnu', 'Unknown author');
      body.append(author);
      if (r.source === 'Zenodo') {
        const details = document.createElement('div');
        details.className = 'photo-meta';
        details.textContent = [r.doi, r.version, r.publicationDate].filter(Boolean).join(' \u00b7 ');
        body.append(details);
      }
      if (r.source === 'Hugging Face') {
        const details = document.createElement('div');
        details.className = 'photo-meta';
        details.textContent = [r.task, ...r.architectures, r.revision, r.updated,
          formatBytes(r.totalSize), r.type === 'model' ? (r.compatibility === 'inference'
            ? t('Inférence', 'Inference') : t('Compatibilité inconnue', 'Compatibility unknown')) : ''].filter(Boolean).join(' · ');
        body.append(details);
        if (r.type === 'model') {
          const reference = document.createElement('button');
          reference.type = 'button';
          reference.textContent = t('Référencer le modèle', 'Reference model');
          reference.onclick = async () => {
            reference.disabled = true;
            try {
              const response = await fetch('/api/models/reference', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ searchId, photoId: r.photoId }),
              });
              if (!response.ok) throw Error((await response.json()).error);
              reference.textContent = t('Modèle r?f?renc?', 'Model referenced');
            } catch (error) {
              statusEl.textContent = error.message;
              reference.disabled = false;
            }
          };
          body.append(reference);
        }
      }
      if (r.type === 'code' && r.licenseUrl) {
        const licenseLink = document.createElement('a');
        licenseLink.href = r.licenseUrl;
        licenseLink.target = '_blank';
        licenseLink.rel = 'noopener noreferrer';
        licenseLink.textContent = t('Consulter la licence', 'View license');
        body.append(licenseLink);
      }
      if (r.occurrenceId || r.sourceUrl) {
        const link = document.createElement('a');
        link.href = !r.occurrenceId
          ? r.sourceUrl
          : 'https://www.gbif.org/occurrence/' + encodeURIComponent(r.occurrenceId);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = r.occurrenceId
          ? t('Fiche GBIF', 'GBIF record')
          : t('Page source', 'Source page');
        body.append(link);
      }
      const label = document.createElement('label');
      label.className = 'select-hit';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'photo-select';
      check.dataset.photoId = r.photoId;
      check.setAttribute(
        'aria-label',
        t('Sélectionner ', 'Select ') +
          (r.title || r.scientificName || r.photoId) +
          ' (' +
          (r.occurrenceId ?? r.photoId) +
          ') photo ' +
          r.photoId +
          ' · ' +
          (r.license ?? 'droits en attente'),
      );
      check.checked = selected.has(r.photoId);
      check.disabled = jobActive || searchBusy || !safe;
      check.addEventListener('change', () => {
        check.checked ? selected.add(r.photoId) : selected.delete(r.photoId);
        update();
      });
      label.append(check, document.createTextNode(t('Sélectionner', 'Select')));
      body.append(label);
      card.append(body);
      return card;
    }),
  );
  countEl.textContent =
    records.length + ' photo' + (records.length === 1 ? '' : 's') + ' ' + activeSource;
  if (records.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = t('Aucun résultat pour ces filtres.', 'No results for these filters.');
    rowsEl.replaceChildren(empty);
  }
  update();
  setAmbient();
}
let taxonChoices = [];
function showTaxonChoices() {
  statusEl.textContent = t(
    'Choisissez une espèce pour afficher ses photos.',
    'Choose a species to see its photos.',
  );
  const list = document.createElement('div');
  list.className = 'taxon-choices';
  for (const candidate of taxonChoices) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = [
      candidate.name,
      candidate.label === candidate.name ? '' : candidate.label,
      candidate.kingdom,
      'GBIF ' + candidate.key,
    ]
      .filter(Boolean)
      .join(' · ');
    button.onclick = () => {
      if (searchButton.disabled) return;
      query.value = candidate.name;
      runSearch(candidate.key);
    };
    list.append(button);
  }
  rowsEl.replaceChildren(list);
}
searchButton.onclick = () => runSearch();
async function runSearch(taxonKey) {
  if (searchButton.disabled || jobActive || searchBusy) return;
  if ($('limit') && !$('limit').reportValidity()) return;
  if (activeSource !== 'GBIF' && !query.value.trim() &&
      !(activeSource === 'Hugging Face' && Object.values(hfFilters()).some(Boolean))) {
    statusEl.textContent = t('Saisissez des mots-clés.', 'Enter keywords.');
    query.focus();
    return;
  }
  searchBusy = true;
  if (query) {
    taxonChoices = [];
    selected.clear();
    records = [];
    searchId = null;
    rowsEl.replaceChildren();
    countEl.textContent = '';
    setAmbient();
  }
  update();
  statusEl.textContent = t('Recherche en cours · ', 'Searching · ') + activeSource;
  try {
    const r = await fetch('/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: query?.value.trim() || '',
          taxonKey,
          license: $('license')?.value,
          limit: Number($('limit')?.value ?? 50),
          source: activeSource,
          ...(activeSource === 'Hugging Face' ? { filters: hfFilters() } : {}),
          type: $('data-type')?.value || 'image',
        }),
      }),
      data = await r.json();
    if (!r.ok) throw Error(data.error);
    if (data.choices) {
      taxonChoices = data.choices;
      showTaxonChoices();
      return;
    }
    records = data.records;
    searchId = data.searchId;
    selected.clear();
    render();
    statusEl.textContent =
      activeSource !== 'GBIF'
        ? activeSource +
          ' · ' +
          t('Vérifiez les droits sur la page source.', 'Check rights on the source page.') +
          (data.warning
            ? ' · ' + t('Résultats partiels', 'Partial results') + ' · ' + data.warning
            : '')
        : data.taxa.join(' · ') +
          ' — ' +
          t('Identification non vérifiée', 'Unverified identification');
  } catch (e) {
    statusEl.textContent =
      e.message === 'unknownTaxon'
        ? t(
            'Espèce inconnue. Essayez un nom scientifique comme Vulpes vulpes.',
            'Unknown species. Try a scientific name such as Vulpes vulpes.',
          )
        : t('Erreur de recherche : ', 'Search failed: ') + e.message;
  } finally {
    searchBusy = false;
    update();
    if (query) window.dispatchEvent(new Event('ufd:idle'));
  }
}
async function poll(jobId, retries = 0) {
  try {
    const response = await fetch('/api/jobs/' + encodeURIComponent(jobId));
    if (!response.ok) throw Error('HTTP ' + response.status);
    const job = await response.json(),
      percent = job.total ? Math.round((job.completed / job.total) * 100) : 0;
    const failed = job.results?.filter((r) => r.error).length;
    const state =
      job.status === 'stopped'
        ? t('Arrêté', 'Stopped')
        : job.status === 'running'
          ? job.stopRequested
            ? t('Arrêt demandé', 'Stopping')
            : t('En cours', 'Running')
          : job.status === 'error'
            ? t('Erreur', 'Error')
            : failed
              ? t('Échecs', 'Failures') + ' (' + failed + ')'
              : t('Terminé', 'Finished');
    statusEl.textContent =
      state +
      ' · ' +
      job.completed +
      ' / ' +
      job.total +
      ' photos' +
      (job.error ? '\nErreur : ' + job.error : '');
    paintProgress(job, percent, state);
    jobDetails.hidden = !(job.results?.length || job.error);
    resultsEl.textContent = JSON.stringify(job.results ?? [], null, 2);
    if (job.status === 'running') setTimeout(() => poll(jobId), 500);
    else {
      jobActive = false;
      if (query) window.dispatchEvent(new Event('ufd:idle'));
      floating.hidden = true;
      update();
    }
  } catch (e) {
    statusEl.textContent = t('Erreur de progression : ', 'Progress error: ') + e.message;
    if (retries < 3) setTimeout(() => poll(jobId, retries + 1), 1000);
    else {
      statusEl.textContent = t(
        'Suivi interrompu. Vérifiez le manifeste local.',
        'Tracking interrupted. Check the local manifest.',
      );
      floating.hidden = true;
      jobActive = false;
      update();
    }
  }
}
downloadButton.onclick = async () => {
  if (jobActive || searchBusy) return;
  const photoIds = [...selected];
  if (photoIds.length === 0) return;
  const bytes = selectedBytes();
  let confirmedBytes;
  if (['Hugging Face', 'Zenodo'].includes(activeSource) && bytes >= 100 * 1024 * 1024) {
    if (!window.confirm(t('Confirmer le téléchargement de ', 'Confirm download of ') + formatBytes(bytes) + '?')) return;
    confirmedBytes = bytes;
  }
  jobActive = true;
  update();
  jobDetails.hidden = true;
  resultsEl.textContent = '';
  floating.hidden = true;
  statusEl.textContent = t('Démarrage…', 'Starting…');
  progressState.textContent = t('Préparation…', 'Preparing…');
  progressPercent.textContent = '0 %';
  progressFill.style.width = '0%';
  try {
    const r = await fetch('/api/downloads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ searchId, photoIds, confirmedBytes, folder: folder?.value.trim() }),
      }),
      data = await r.json();
    if (!r.ok) throw Error(data.error);
    statusEl.textContent = t('Téléchargement lancé.', 'Download started.');
    poll(data.id);
    if (query) location.hash = 'collection';
  } catch (e) {
    statusEl.textContent = progressState.textContent =
      e.message === 'invalidFolder'
        ? t('Nom de dossier invalide', 'Invalid folder name')
        : t('Erreur : ', 'Error: ') + e.message;
    jobActive = false;
    update();
  }
};

if (query) {
  query.oninput = () => {
    if (taxonChoices.length) {
      taxonChoices = [];
      rowsEl.replaceChildren();
      statusEl.textContent = '';
    }
  };
  query.onkeydown = (e) => {
    if (e.key === 'Enter') searchButton.click();
  };
  folder.oninput = () => {
    $('path').textContent =
      './data/' + (folder.value.trim() ? folder.value.trim() + '/' : '') + 'downloads/';
  };
  all.onclick = () => {
    const boxes = [...document.querySelectorAll('.photo-select')].filter((el) => !el.disabled);
    const choose = boxes.some((el) => !el.checked);
    selected.clear();
    for (const el of boxes) {
      el.checked = choose;
      if (choose) selected.add(el.dataset.photoId);
    }
    update();
  };
  const initial = statusEl.textContent;
  $('lang').onclick = () => {
    english = !english;
    document.documentElement.lang = t('fr', 'en');
    $('lang').textContent = t('EN', 'FR');
    for (const node of document.querySelectorAll('[data-en]')) {
      node.dataset.fr ??= node.textContent;
      node.textContent = t(node.dataset.fr, node.dataset.en);
    }

    jobDetails.querySelector('summary').textContent = t(
      'Détails de téléchargement par photo',
      'Download details per photo',
    );
    if (!jobDetails.hidden) progressState.textContent = t('Dernière tâche', 'Last task');
    statusEl.textContent = searchId
      ? ''
      : t(initial, 'Enter a French, English or scientific name, or try the mushroom sample.');
    if (taxonChoices.length) showTaxonChoices();
    else if (searchId) render();
    else update();
  };
  update();
}
