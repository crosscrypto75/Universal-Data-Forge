"""Fixed torchvision ResNet-18 adapter. No model or dataset code is imported."""
import base64
import hashlib
import json
import os
import runpy
import sys
import time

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


def decode(sample):
    tensor = torch.frombuffer(bytearray(pixels(sample)), dtype=torch.uint8).reshape(SIDE, SIDE, 3)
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


def extract(backbone, device, initial):
    totals = {"train": 0, "validation": 0}
    features = {}
    labels = {}
    batch, positions = [], []
    batch_size = min(initial["config"]["batchSize"], 16)

    def flush():
        with torch.inference_mode():
            values = backbone(torch.stack(batch).to(device)).cpu()
        for (partition, index), value in zip(positions, values):
            features[partition][index] = value
        positions.clear()
        batch.clear()

    expected = initial["counts"]
    for part, length in expected.items():
        features[part] = torch.empty((length, FEATURES), dtype=torch.float32)
        labels[part] = torch.empty(length, dtype=torch.long)
    for step in range(sum(expected.values())):
        emit("sample")
        sample = packet()
        if sample.get("type") != "sample":
            raise ValueError("Incomplete authorized image stream")
        part, category = sample["partition"], sample["category"]
        if part not in totals or totals[part] >= expected[part] or not 0 <= category < initial["classes"]:
            raise ValueError("Image is outside the authorized training plan")
        batch.append(decode(sample))
        positions.append((part, totals[part]))
        labels[part][totals[part]] = category
        totals[part] += 1
        if len(batch) >= batch_size or step + 1 == sum(expected.values()):
            flush()
        emit("progress", phase="loading", completed=step + 1, total=sum(expected.values()))
    if totals != expected:
        raise ValueError("Wrong number of images in the authorized partitions")
    return features, labels


def measure(head, x, y, classes, device, count, batch_size):
    result = {"count": len(y), "loss": 0.0, "accuracy": 0.0,
              "byClass": [{"name": name, "count": 0, "correct": 0} for name in classes]}
    correct = 0
    with torch.no_grad():
        for start in range(0, len(y), batch_size):
            labels = y[start:start + batch_size].to(device)
            outputs = head(x[start:start + batch_size].to(device))
            result["loss"] += float(torch.nn.functional.cross_entropy(outputs, labels, reduction="sum").item())
            hits = outputs.argmax(1) == labels
            correct += int(hits.sum().item())
            for expected, matched in zip(labels.cpu().tolist(), hits.cpu().tolist()):
                result["byClass"][expected]["count"] += 1
                result["byClass"][expected]["correct"] += int(matched)
            emit("progress", phase=count, completed=min(start + batch_size, len(y)), total=len(y))
    result["loss"] /= len(y)
    result["accuracy"] = correct / len(y)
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
    backbone = backbone_for(initial, device)
    x, y = extract(backbone, device, initial)
    del backbone
    head = torch.nn.Linear(FEATURES, initial["classes"]).to(device)
    previous = initial.get("checkpoint")
    if previous is not None:
        restored = torch.tensor(previous["weights"], dtype=torch.float32, device=device).reshape(-1, FEATURES + 1)
        with torch.no_grad():
            head.weight.copy_(restored[:, :FEATURES])
            head.bias.copy_(restored[:, FEATURES])
    if initial.get("validationOnly"):
        if previous is None:
            raise ValueError("Validation replay requires trained weights")
        result = measure(head, x["validation"], y["validation"], initial["classNames"],
                         device, "validation", config["batchSize"])
        emit("complete", validation=result)
        return
    optimizer = torch.optim.SGD(head.parameters(), lr=config["learningRate"])
    for epoch in range((previous["epoch"] if previous else 0) + 1, config["epochs"] + 1):
        generator = torch.Generator().manual_seed((config["seed"] + epoch) % 2 ** 32)
        order = torch.randperm(len(y["train"]), generator=generator)
        for start in range(0, len(order), config["batchSize"]):
            batch = order[start:start + config["batchSize"]]
            optimizer.zero_grad(set_to_none=True)
            loss = torch.nn.functional.cross_entropy(head(x["train"][batch].to(device)), y["train"][batch].to(device))
            loss.backward()
            optimizer.step()
            emit("progress", phase="training", epoch=epoch, completed=start + len(batch), total=len(order))
        training = measure(head, x["train"], y["train"], initial["classNames"], device, "trainingMetrics", config["batchSize"])
        validation = measure(head, x["validation"], y["validation"], initial["classNames"], device, "validation", config["batchSize"])
        weights = torch.cat((head.weight.detach(), head.bias.detach()[:, None]), dim=1).cpu().flatten().tolist()
        resources = {"cpuMsSinceLaunch": time.process_time() * 1000, "cudaPeakAllocatedBytes": torch.cuda.max_memory_allocated(device) if device.type == "cuda" else None}
        emit("checkpoint", epoch=epoch, weights=weights,
             metrics={"epoch": epoch, "training": training, "validation": validation, "resources": resources})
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
