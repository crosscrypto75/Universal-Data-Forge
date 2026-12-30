# Universal Forge for Data

UFD is a local-first data collection and preparation toolkit. The first source connector searches GBIF for a bounded set of fungal photos for the MycoMap pilot. Community identifications remain unverified, and ambiguous or conflicting photo licenses stay pending.

Run the targeted tests with:

```sh
node --test --test-isolation=none test/photo-record.test.mjs test/pipeline.test.mjs test/download.test.mjs test/personal-import.test.mjs
```

Preview up to 50 records without downloading images:

```sh
node demo/gbif-sample.mjs --limit 50
```

Download eligible images only:

```sh
node demo/gbif-sample.mjs --download --limit 50
```

The demo writes images and its manifest under `data/`, which is ignored by Git. It does not train models or require a paid API key.
