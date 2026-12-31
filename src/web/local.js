const localUI =
  query &&
  (() => {
    const type = $('data-type'),
      provider = $('provider'),
      panel = $('local-panel'),
      dest = $('local-folder'),
      format = $('local-format');
    const pick = $('file-picker'),
      directory = $('directory-picker'),
      rights = $('rights'),
      submit = $('import-local');
    const status = $('local-status'),
      results = $('local-results'),
      review = $('local-review'),
      report = $('local-report');
    let workspace,
      busy = false,
      stop = false,
      files = [],
      generation = 0,
      context = '';
    const descriptor = () => workspace.types.find((d) => d.id === type.value);
    const node = (tag, text) => {
      const n = document.createElement(tag);
      n.textContent = text;
      return n;
    };
    function options(control, entries, value) {
      control.replaceChildren(...entries.map(([key, label]) => new Option(label, key)));
      if (entries.some(([key]) => key === value)) control.value = value;
    }
    async function search() {
      const ticket = ++generation;
      results.replaceChildren();
      if (panel.hidden) return;
      status.textContent = t('Recherche…', 'Searching…');
      const folder = dest.value.trim();
      try {
        const response = await fetch('/api/local/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            folder,
            type: type.value,
            format: format.value,
            query: $('local-query').value,
            limit: Number($('local-limit').value),
          }),
        });
        const data = await response.json();
        if (ticket !== generation) return;
        if (!response.ok) throw Error(data.error);
        status.textContent =
          data.records.length +
          ' / ' +
          data.total +
          t(' fichiers · usage privé', ' files · private use');
        for (const item of data.records) {
          const card = node('article', '');
          const link = node('a', t('Télécharger', 'Download'));
          link.href = '/api/local/download?' + new URLSearchParams({ folder, id: item.id });
          link.download = item.filename;
          const detail = node('details', '');
          detail.append(
            node('summary', t('Métadonnées', 'Metadata')),
            node('p', JSON.stringify(item.metadata)),
            node('code', 'SHA-256 · ' + item.download.sha256),
          );
          card.append(
            node('strong', item.filename),
            node(
              'p',
              item.download.bytes +
                t(' octets · ', ' bytes · ') +
                new Date(item.importedAt).toLocaleString(),
            ),
            link,
            detail,
          );
          results.append(card);
        }
      } catch (error) {
        if (ticket === generation) status.textContent = error.message;
      }
    }
    function count() {
      const n = files.filter((entry) => entry.box.checked).length;
      $('local-count').textContent = n + ' / ' + files.length + t(' sélectionnés', ' selected');
      submit.disabled = busy || !rights.checked || !n;
    }
    function stage(list) {
      files = [];
      review.replaceChildren();
      rights.checked = false;
      report.textContent = '';
      const spec = descriptor();
      let skipped = 0;
      for (const file of list) {
        const ext = file.name.split('.').pop().toLowerCase();
        if (
          !file.size ||
          file.size > spec.maxBytes ||
          /(^|[\\/])\./.test(file.webkitRelativePath || file.name) ||
          /\.(pem|key|pfx|p12|env)$/i.test(file.name) ||
          (format.value
            ? ext !== format.value
            : !spec.extensions.includes('*') && !spec.extensions.includes(ext))
        ) {
          skipped++;
          continue;
        }
        if (files.length === 500) {
          files = [];
          review.replaceChildren();
          report.textContent = t(
            'Limitez la sélection à 500 fichiers compatibles.',
            'Select up to 500 compatible files.',
          );
          count();
          return;
        }
        const label = node('label', ''),
          box = node('input', '');
        box.type = 'checkbox';
        box.checked = true;
        box.onchange = count;
        label.append(
          box,
          node('span', (file.webkitRelativePath || file.name) + ' · ' + file.size + ' B'),
        );
        review.append(label);
        files.push({ file, box });
      }
      if (skipped)
        report.textContent =
          skipped +
          t(
            ' ignorés (format, taille ou fichier sensible).',
            ' skipped (format, size or sensitive file).',
          );
      count();
    }
    function configure() {
      const spec = descriptor();
      const enabled = workspace.sources.filter((s) => s.enabled && s.types.includes(type.value));
      options(
        provider,
        enabled.map((s) => [s.name, s.name]),
        provider.value || 'GBIF',
      );
      if (!enabled.length) provider.replaceChildren(new Option('—', ''));
      provider.disabled = busy || enabled.length <= 1;
      type.disabled = busy;
      $('source-unavailable').hidden = enabled.length > 0;
      $('remote-panel').hidden = !provider.value || provider.value === 'Local';
      remoteSource($('remote-panel').hidden ? '' : provider.value);
      panel.hidden = provider.value !== 'Local';
      const key = type.value + '/' + provider.value;
      options(
        format,
        [['', t('Tous', 'All')], ...spec.extensions.filter((e) => e !== '*').map((e) => [e, e])],
        format.value,
      );
      format.disabled = busy || spec.extensions.includes('*');
      $('format-info').textContent =
        spec.extensions.join(', ') + ' · ' + spec.maxBytes / 1048576 + ' MiB max';
      pick.accept = spec.extensions.includes('*')
        ? ''
        : spec.extensions.map((e) => '.' + e).join(',');
      if (context !== key && !busy) {
        context = key;
        stage([]);
        $('local-query').value = '';
        format.value = '';
        search();
      }
    }
    function choose(id, source) {
      if (busy) return;
      type.value = id;
      configure();
      provider.value = source;
      configure();
      if (!panel.hidden) search();
    }
    function destination(name) {
      if (busy) return;
      dest.value = name;
      stage([]);
      search();
    }
    function sync(model, defaults) {
      workspace = model;
      if (defaults && !busy && dest.value !== model.settings.folder) {
        dest.value = model.settings.folder;
        context = '';
      }
      options(
        type,
        workspace.types.map((d) => [d.id, d[english ? 'en' : 'fr']]),
        type.value || 'image',
      );
      configure();
    }
    type.onchange = () => {
      provider.value = '';
      configure();
    };
    provider.onchange = configure;
    format.onchange = () => {
      stage([]);
      search();
    };
    dest.oninput = () => {
      generation++;
      results.replaceChildren();
      status.textContent = '';
      rights.checked = false;
      count();
    };
    dest.onchange = search;
    $('local-search').onsubmit = (e) => {
      e.preventDefault();
      search();
    };
    $('choose-files').onclick = () => pick.click();
    $('choose-directory').disabled = !('webkitdirectory' in directory);
    $('choose-directory').onclick = () => directory.click();
    for (const input of [pick, directory])
      input.onchange = () => {
        stage([...input.files]);
        input.value = '';
      };
    rights.onchange = count;
    const halt = $('halt-import'),
      progress = $('local-progress');
    halt.onclick = () => {
      stop = true;
      halt.disabled = true;
    };
    submit.onclick = async () => {
      if (busy || submit.disabled || !rights.checked) return;
      const batch = files.filter((e) => e.box.checked);
      const folder = dest.value.trim();
      const controls = [
        type,
        provider,
        dest,
        format,
        rights,
        submit,
        $('choose-files'),
        $('choose-directory'),
        ...files.map((e) => e.box),
      ];
      const states = controls.map((el) => el.disabled);
      controls.forEach((el) => (el.disabled = true));
      busy = true;
      stop = false;
      halt.hidden = batch.length < 2;
      halt.disabled = false;
      progress.hidden = false;
      progress.max = batch.length;
      progress.value = 0;
      let added = 0,
        reused = 0,
        errors = [];
      try {
        for (const { file, box } of batch) {
          if (stop) break;
          halt.hidden = progress.value + 1 >= batch.length;
          report.textContent = progress.value + ' / ' + batch.length + ' · ' + file.name;
          try {
            const params = new URLSearchParams({ type: type.value, folder, name: file.name });
            const r = await fetch('/api/local/import?' + params, {
              method: 'POST',
              headers: {
                'content-type': 'application/octet-stream',
                'x-ufd-rights': 'private-use',
              },
              body: file,
            });
            const data = await r.json();
            if (!r.ok) throw Error(data.error);
            if (!data.existing) added++;
            if (data.reused) reused++;
            box.checked = false;
          } catch (error) {
            errors.push(file.name + ' · ' + error.message);
          }
          progress.value++;
        }
      } finally {
        busy = false;
        controls.forEach((el, i) => (el.disabled = states[i]));
        halt.hidden = true;
        rights.checked = false;
        count();
        report.textContent = [
          progress.value + ' / ' + batch.length + (stop ? t(' · arrêté', ' · stopped') : ''),
          added + t(' entrées ajoutées', ' entries added'),
          reused + t(' fichiers réutilisés', ' files reused'),
          ...errors,
        ].join('\n');
        $('local-query').value = '';
        await search();
        window.dispatchEvent(new Event('ufd:idle'));
      }
    };
    return {
      sync,
      choose,
      destination,
      get busy() {
        return busy;
      },
    };
  })();
