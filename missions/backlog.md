# UFD follow-up backlog

## UFD-003: local service and web interface

- Serialize collection sessions and manifest updates in the local service so parallel browser requests cannot overwrite each other's checkpoint records.
- Recover completed local files from the manifest and sidecars when a source search is unavailable, without starting a new download.
- Harden cross-process stale download-lock recovery; the current local pilot uses per-destination locks but does not yet provide a fully serialized multi-session scheduler.
- Cancel discarded HTTP response bodies before retrying an unusable range response.
- Reconcile restartable work with the web service's pause, resume, and stop controls.
