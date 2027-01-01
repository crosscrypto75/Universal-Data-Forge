"""Prepare the public TensorFlow Flowers fixture in a new local UFD data root."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tarfile

ARCHIVE_SHA = "4c54ace7911aaffe13a365c34f650e71dd5bf1be0a58b464e5a7183e3e595d9c"
WEIGHTS_SHA = "694f673df6520a3158624e8a89af086f59923ee4cd7436fe5bc3bc71d295ad81"
FOLDER = "Vision Scale Flowers"
CLASSES = {"daisy", "dandelion", "roses", "sunflowers", "tulips"}
LICENSE = "https://creativecommons.org/licenses/by/2.0/"


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def output(path, data):
    with path.open("x", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, separators=(",", ":"))
        handle.write("\n")


def prepare(archive, dest, base):
    if digest(archive) != ARCHIVE_SHA or digest(base) != WEIGHTS_SHA:
        raise ValueError("The demo requires the pinned Flowers archive and pinned ResNet-18 base")
    dest.mkdir(mode=0o700)
    objects = dest / ".ufd-objects"
    objects.mkdir()
    cached = dest / ".ufd-vision-weights"
    cached.mkdir()
    os.link(base, cached / (WEIGHTS_SHA + ".safetensors"))
    fixture = dest / FOLDER
    fixture.mkdir()
    records, annotations = [], {}
    with tarfile.open(archive) as bundle:
        with bundle.extractfile("flower_photos/LICENSE.txt") as handle:
            notice = handle.read(1024 * 1024).decode("utf-8")
        if LICENSE not in notice:
            raise ValueError("Unexpected attribution file")
        credits = {}
        for line in notice.splitlines():
            match = re.fullmatch(r"([^\s]+\.jpg) CC-BY by (.+) - (https?://\S+)", line)
            if match:
                name, artist, source = match.groups()
                credits[name] = (artist, source)
        (fixture / "LICENSE.txt").write_text(notice, encoding="utf-8")
        for member in bundle:
            parts = member.name.split("/")
            if (not member.isfile() or len(parts) != 3 or parts[0] != "flower_photos" or
                    parts[1] not in CLASSES or not re.fullmatch(r"[\w-]+\.jpg", parts[2])):
                continue
            category, filename = parts[1:]
            provenance = credits.get(category + "/" + filename)
            if not provenance or not 0 < member.size <= 4 * 1024 * 1024:
                continue
            artist, source = provenance
            with bundle.extractfile(member) as handle:
                data = handle.read()
            if len(data) != member.size or not data.startswith(b"\xff\xd8\xff"):
                raise ValueError("Invalid photo member")
            sha = hashlib.sha256(data).hexdigest()
            try:
                with (objects / sha).open("xb") as handle:
                    handle.write(data)
            except FileExistsError:
                pass
            # Preserve attribution and group a photographer's work as a conservative fixture policy.
            group = "author:" + hashlib.sha256(artist.casefold().encode()).hexdigest()
            record_id = category + "/" + filename
            photo_id = "local:flowers:" + record_id
            item_key = json.dumps([FOLDER.lower(), photo_id], separators=(",", ":"))
            item_id = hashlib.sha256(item_key.encode()).hexdigest()
            records.append({
                "id": record_id, "photoId": photo_id, "source": "Local", "filename": filename,
                "type": "image", "extension": "jpg", "creator": artist, "sourceUrl": source,
                "license": LICENSE, "rights": "private-use-only", "download": {"bytes": len(data), "sha256": sha},
            })
            annotations[item_id] = [{
                "version": 1, "type": "image", "fields": {"class": category}, "labels": [],
                "status": "verified", "group": group, "author": "TensorFlow Flowers fixture labels",
                "date": "2026-01-01T00:00:00.000Z",
            }]
    if len(records) < 3600:
        raise ValueError("This scale fixture requires at least 3,600 attributed photographs")
    output(fixture / "manifest.json", {"schemaVersion": 1, "records": records})
    output(dest / ".ufd-datasets.json", {"schemaVersion": 1, "annotations": annotations, "memberships": {}, "splits": {}})
    print(json.dumps({"photos": len(records), "unique": len({r["download"]["sha256"] for r in records})}))


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: vision-scale-prepare.py FLOWER_ARCHIVE NEW_DATA_DIR PINNED_BASE_FILE")
    prepare(*(Path(value).resolve() for value in sys.argv[1:]))
