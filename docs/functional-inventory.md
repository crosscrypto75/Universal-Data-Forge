# UFD functional inventory

Initial inspection at 89bcb41. Status is per operation. A passing simulated DOM test does not verify a native browser dialog. The visual review remains open.

| Area and controls | Status at inspection | Evidence or gap |
| --- | --- | --- |
| Home, route links, limit, search, individual and bulk selection | Functional and tested | Seven-view DOM run, GBIF fox and mushroom queries, HTTP tests |
| GBIF names and disambiguation | Functional and tested | Live species choice and download, test/taxonomy.test.mjs |
| Collection, review, progress, stop | Functional and tested | Verified file hash, API stop between records in test/collection-controls.test.mjs |
| Queue removal before dispatch, refresh and replay buttons | Implemented, unverified | No recorded interactive run for these specific buttons |
| Data connectors | Partial | GBIF test and enable switch verified. Other sources unavailable |
| Non-image type controls | Not implemented | Disabled placeholders |
| Project creation, rename, dataset assignment, manifest export | Functional and tested via API | test/workspace.test.mjs. Browser forms still need verification |
| Dataset browser, private import and native organization | Partial | Folder labels and manifests only. Personal photo helper has no web path |
| History and settings | Partial | Persistence, opt-out, removal and language tested. Full browser replay still pending |
| Sidebar toggle, light and dark themes | Implemented, unverified visually | Script tests cover theme state |
| Annotation, AI connectors, model manager, training | Not implemented | No execution or connection path |
| Blind evaluation, benchmark, comparison, training exports | Not implemented | Architecture only. Manifest download is a separate operation |
| Club UFD | Not implemented | Deferred |

## Collection boundary for this increment

A type descriptor declares ID, labels, accepted extensions and inspection routine. Providers declare supported types and operations. GBIF stays responsible for reviewed eligible image URLs. Local input accepts user-selected bytes only, with explicit authorization for private use. The browser never supplies a server filesystem path. Store bytes under a digest in the private data directory, reference them from dataset manifests and serialize manifest writes with the existing collection queue. Local authorization does not imply a public license. Never execute, render inline, unpack or train on an imported object. Search metadata by dataset, type, format and filename. Serve only verified attachments.

Later batches can add sources independently. Candidate families are iNaturalist for observations, Wikimedia Commons and Openverse for media, GitHub and GitLab for code, Hugging Face for datasets and model artifacts, Zenodo for scientific data, arXiv for papers, OpenStreetMap for geography and licensed 3D catalogs. URL and custom providers must declare permissions, rate limits, rights and network boundaries before activation. AI inference and training connections remain separate.
