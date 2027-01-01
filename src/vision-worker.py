"""Fixed torchvision ResNet-18 adapter. No model or dataset code is imported."""
import base64
import hashlib
import json
import os
import runpy
import sys
import time
import math

import PIL
import safetensors
from safetensors.torch import load as load_tensors
import torch
import torchvision
from torchvision.models import resnet18
from torchvision.transforms import functional as transforms

SIDE = 160
FEATURES = 512
MAX_BYTES = 20 * 1024 * 1024
MAX_PACKET = 29 * 1024 * 1024
FeatureStore = runpy.run_path(os.path.join(os.path.dirname(__file__), 'vision-features.py'))['FeatureStore']
pixels = runpy.run_path(os.path.join(os.path.dirname(__file__), 'vision-pixels.py'))['pixels']


def emit(kind, **payload):
    print(json.dumps({"type": kind, **payload}, allow_nan=False), flush=True)


def packet():
    raw = sys.stdin.buffer.readline(MAX_PACKET + 1)
    if not raw or len(raw) > MAX_PACKET:
        raise ValueError("Missing or oversized vision input packet")
    return json.loads(raw)


def probe():
    # Loading torchvision plus an actual operation catches missing or incompatible native extensions.
    boxes = torch.tensor([[0.0, 0.0, 2.0, 2.0]])
    torchvision.ops.nms(boxes, torch.tensor([1.0]), .5)
    devices = [{"id": "cpu", "name": "CPU"}]
    if torch.cuda.is_available():
        for index in range(torch.cuda.device_count()):
            try:
                device = torch.device("cuda", index)
                x = torch.ones((1, 1), device=device)
                if (x @ x).item() == 1.0:
                    prop = torch.cuda.get_device_properties(device)
                    devices.append({"id": str(device), "name": prop.name, "bytes": prop.total_memory})
            except RuntimeError:
                continue
    return {
        "torch": str(torch.__version__), "torchvision": str(torchvision.__version__),
        "safetensors": safetensors.__version__, "pillow": PIL.__version__,
        "python": ".".join(map(str, sys.version_info[:3])),
        "cudaRuntime": torch.version.cuda, "devices": devices,
    }


def decode(sample, side):
    tensor = torch.frombuffer(bytearray(pixels(sample, side)), dtype=torch.uint8).reshape(side, side, 3)
    return transforms.normalize(tensor.permute(2, 0, 1).to(torch.float32).div_(255),
                                [.485, .456, .406], [.229, .224, .225])


def backbone_for(config, device):
    with open(config["weightsPath"], "rb") as stream:
        data = stream.read(config["weightsBytes"] + 1)
    if len(data) != config["weightsBytes"] or hashlib.sha256(data).hexdigest() != config["weightsSha256"]:
        raise ValueError("Pretrained weights failed runtime integrity verification")
    backbone = resnet18(weights=None)
    backbone.load_state_dict(load_tensors(data), strict=True)
    backbone.fc = torch.nn.Identity()
    backbone.requires_grad_(False)
    return backbone.eval().to(device)


def extract(backbone, device, initial, store, side):
    totals = {"train": 0, "validation": 0}
    batch, positions = [], []
    batch_size = min(initial["config"]["batchSize"], 16)
    expected = initial["counts"]
    augment = initial["config"].get("augmentation") == "horizontal-flip"

    def flush():
        if not batch:
            return
        with torch.inference_mode():
            values = backbone(torch.stack(batch).to(device)).cpu()
        for (partition, category), value in zip(positions, values):
            store.append(partition, category, value)
        positions.clear()
        batch.clear()

    for step in range(sum(expected.values())):
        emit("sample")
        sample = packet()
        if sample.get("type") != "sample":
            raise ValueError("Incomplete authorized image stream")
        part, category = sample["partition"], sample["category"]
        if part not in totals or totals[part] >= expected[part] or not 0 <= category < initial["classes"]:
            raise ValueError("Image is outside the authorized training plan")
        image = decode(sample, side)
        views = (image, image.flip(-1)) if augment and part == "train" else (image,)
        for view in views:
            batch.append(view)
            positions.append((part, category))
            if len(batch) == batch_size:
                flush()
        totals[part] += 1
        if (step + 1) % 128 == 0:
            peak = process_peak_bytes()
            if peak is not None and peak > 1280 * 1024 ** 2:
                raise MemoryError('Vision worker exceeded its 1.25 GiB resident-memory budget')
        if (step + 1) % 16 == 0 or step + 1 == sum(expected.values()):
            emit("progress", phase="loading", completed=step + 1, total=sum(expected.values()))
    flush()
    if totals != expected:
        raise ValueError("Wrong number of images in the authorized partitions")


def process_peak_bytes():
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        class Counters(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD)] + [
                (name, ctypes.c_size_t) for name in ("PeakWorkingSetSize", "WorkingSetSize",
                  "QuotaPeakPagedPoolUsage", "QuotaPagedPoolUsage", "QuotaPeakNonPagedPoolUsage",
                  "QuotaNonPagedPoolUsage", "PagefileUsage", "PeakPagefileUsage")
            ]

        size = ctypes.sizeof(Counters)
        info = Counters()
        info.cb = size
        handle = ctypes.windll.kernel32.GetCurrentProcess
        handle.restype = wintypes.HANDLE
        read = ctypes.windll.psapi.GetProcessMemoryInfo
        read.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
        if read(handle(), ctypes.byref(info), size):
            return info.PeakWorkingSetSize
        return None

    import resource
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak if sys.platform == "darwin" else 1024 * peak


THRESHOLDS = (0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 0.975, 0.99)


def operating_point(target, n, coverage):
    if target is None:
        return None
    result = {
        "method": "validation-softmax-operating-point-v1",
        "targetSelectiveAccuracy": target, "minimumCoverage": 0.5, "total": n,
        "status": "insufficient-validation" if n < 30 else "target-not-met",
    }
    if n >= 30:
        for threshold, (accepted, correct) in zip(THRESHOLDS, coverage):
            if accepted >= max(20, math.ceil(n / 2)) and correct / accepted >= target:
                return {**result, "status": "selected", "threshold": threshold,
                        "accepted": accepted, "coverage": accepted / n, "selectiveAccuracy": correct / accepted}
    return result


def measure(head, store, classes, device, partition, phase, config):
    size = len(store.labels[partition])
    result = {"count": size, "loss": 0.0, "accuracy": 0.0,
              "byClass": [{"name": name, "count": 0, "correct": 0} for name in classes]}
    confusion = [[0] * len(classes) for _ in classes]
    correct = 0
    target = config.get("abstentionTarget") if partition == "validation" else None
    coverage = [[0, 0] for _ in THRESHOLDS]
    batch_size = config["batchSize"]
    with torch.no_grad():
        for start in range(0, size, batch_size):
            x, y = store.batch(partition, range(start, min(start + batch_size, size)))
            labels = y.to(device)
            outputs = head(x.to(device))
            result["loss"] += float(torch.nn.functional.cross_entropy(outputs, labels, reduction="sum").item())
            predictions = outputs.argmax(1)
            hits = predictions == labels
            correct += int(hits.sum().item())
            for expected, predicted in zip(y.tolist(), predictions.cpu().tolist()):
                result["byClass"][expected]["count"] += 1
                result["byClass"][expected]["correct"] += int(expected == predicted)
                confusion[expected][predicted] += 1
            if target is not None:
                scores = outputs.softmax(1).max(1).values
                for position, threshold in enumerate(THRESHOLDS):
                    kept = scores >= threshold
                    coverage[position][0] += int(kept.sum().item())
                    coverage[position][1] += int((kept & hits).sum().item())
            if (start // batch_size) % 20 == 0 or start + batch_size >= size:
                emit("progress", phase=phase, completed=min(start + batch_size, size), total=size)
    result["loss"] /= size
    result["accuracy"] = correct / size
    result["confusionMatrix"] = confusion
    for i, row in enumerate(result["byClass"]):
        predicted = sum(line[i] for line in confusion)
        correct = row["correct"]
        row["precision"] = correct / predicted if predicted else None
        row["recall"] = correct / row["count"] if row["count"] else None
        row["f1"] = 2 * correct / (predicted + row["count"]) if predicted + row["count"] else None
    pair = config.get('criticalConfusion')
    if pair:
        a, b = (classes.index(name) for name in pair)
        result['criticalConfusion'] = {'classes': pair, 'firstAsSecond': confusion[a][b], 'secondAsFirst': confusion[b][a]}
    decision = operating_point(target, size, coverage)
    if decision:
        result["confidencePolicy"] = decision
    return result


def run(initial):
    config = initial["config"]
    device = torch.device(initial["device"])
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    torch.use_deterministic_algorithms(True)
    torch.manual_seed(config["seed"])
    if device.type == "cuda":
        torch.cuda.reset_peak_memory_stats(device)
    side = config.get('inputSize', SIDE)
    if side not in (32, SIDE):
        raise ValueError('Unsupported image size profile')
    backbone = backbone_for(initial, device)
    capacities = dict(initial["counts"])
    if config.get("augmentation") == "horizontal-flip":
        capacities["train"] *= 2
    with FeatureStore(initial["scratchPath"], capacities) as store:
        started = time.perf_counter()
        extract(backbone, device, initial, store, side)
        del backbone
        prepared = (time.perf_counter() - started) * 1000
        head = torch.nn.Linear(FEATURES, initial["classes"]).to(device)
        previous = initial.get("checkpoint")
        if previous is not None:
            restored = torch.tensor(previous["weights"], dtype=torch.float32, device=device).reshape(-1, FEATURES + 1)
            with torch.no_grad():
                head.weight.copy_(restored[:, :FEATURES])
                head.bias.copy_(restored[:, FEATURES])
        def validate():
            return measure(head, store, initial["classNames"], device, "validation", "validation", config)
        if initial.get("validationOnly"):
            if previous is None:
                raise ValueError("Validation replay requires trained weights")
            emit("complete", validation=validate())
            return

        weights = None
        if config.get("classBalance") == "inverse-frequency":
            frequencies = [store.labels["train"].count(index) for index in range(initial["classes"])]
            weights = torch.tensor([capacities["train"] / (len(frequencies) * n) for n in frequencies], device=device)
        optimizer = torch.optim.SGD(head.parameters(), lr=config["learningRate"])
        for epoch in range((previous["epoch"] if previous else 0) + 1, config["epochs"] + 1):
            epoch_started = time.perf_counter()
            generator = torch.Generator().manual_seed((config["seed"] + epoch) % 2 ** 32)
            order = torch.randperm(capacities["train"], generator=generator)
            for start in range(0, len(order), config["batchSize"]):
                indices = order[start:start + config["batchSize"]].tolist()
                x, y = store.batch("train", indices)
                optimizer.zero_grad(set_to_none=True)
                loss = torch.nn.functional.cross_entropy(head(x.to(device)), y.to(device), weight=weights)
                loss.backward()
                optimizer.step()
                if (start // config["batchSize"]) % 20 == 0 or start + len(indices) == len(order):
                    emit("progress", phase="training", epoch=epoch, completed=start + len(indices), total=len(order))
            training = measure(head, store, initial["classNames"], device, "train", "trainingMetrics", config)
            validation = validate()
            params = torch.cat((head.weight.detach(), head.bias.detach()[:, None]), dim=1).cpu().flatten().tolist()
            resources = {
                "cpuMsSinceLaunch": time.process_time() * 1000,
                "peakRssBytes": process_peak_bytes(),
                "cudaPeakAllocatedBytes": torch.cuda.max_memory_allocated(device) if device.type == "cuda" else None,
                "featureWallMs": prepared, "epochWallMs": (time.perf_counter() - epoch_started) * 1000,
                "scratchBytesWritten": store.written,
            }
            emit("checkpoint", epoch=epoch, weights=params, metrics={
                "epoch": epoch, "training": training, "validation": validation, "resources": resources,
            })
            if packet().get("type") != "continue":
                raise ValueError("Checkpoint was not acknowledged")
    emit("complete")


try:
    if len(sys.argv) == 2 and sys.argv[1] == "probe":
        print(json.dumps(probe(), allow_nan=False), flush=True)
    elif len(sys.argv) == 2 and sys.argv[1] == "features":
        for raw in iter(lambda: sys.stdin.buffer.readline(MAX_PACKET + 1), b""):
            if len(raw) > MAX_PACKET:
                raise ValueError("Oversized image")
            item = json.loads(raw)
            emit("pixels", id=item["id"], rgb=base64.b64encode(pixels(item)).decode("ascii"))
    else:
        run(packet())
except Exception as error:
    # Only protocol-safe error text leaves the trusted worker.
    emit("error", message=str(error)[:400])
    sys.exit(1)
