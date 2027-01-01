"""Fixed CPU evaluator. Invoke only through the UFD mount and network sandbox."""
import base64
import hashlib
import json
import os
import resource
import sys
import time

import torch
import torchvision
from torchvision.models import resnet18
from torchvision.transforms.functional import normalize
from safetensors.torch import load as load_tensors

SIDE = 160


def emit(**data):
    print(json.dumps(data, allow_nan=False), flush=True)


def verified(content, length, sha):
    if len(content) != length or hashlib.sha256(content).hexdigest() != sha:
        raise ValueError("Blind model failed integrity verification")
    return content


if sys.prefix != "/runtime" or os.path.exists("/mnt/c") or os.path.exists("/sys"):
    raise SystemExit("Blind sandbox cannot expose the host")
torch.set_num_threads(1)
torch.set_num_interop_threads(1)
if sys.argv[1:] == ["probe"]:
    result = torch.ones((1, 1)) @ torch.ones((1, 1))
    emit(type="probe", torch=str(torch.__version__), torchvision=str(torchvision.__version__),
         python=sys.version.split()[0], cpu=result.item() == 1)
    raise SystemExit(0)

initial = json.loads(sys.stdin.buffer.readline(128 * 1024))
with open("/base.safetensors", "rb") as source:
    base = verified(source.read(initial["baseBytes"] + 1), initial["baseBytes"], initial["baseSha256"])
backbone = resnet18(weights=None)
backbone.load_state_dict(load_tensors(base), strict=True)
head = load_tensors(verified(base64.b64decode(initial["head"], validate=True),
                            initial["headBytes"], initial["headSha256"]))
if sorted(head) != ["fc.bias", "fc.weight"]:
    raise ValueError("Invalid Safetensors head")
if head["fc.weight"].shape != (initial["outputs"], 512) or head["fc.bias"].shape != (initial["outputs"],):
    raise ValueError("Wrong Safetensors classes")
threshold = initial.get('threshold')
if threshold is not None and (not isinstance(threshold, (float, int)) or not 0.5 <= threshold < 1):
    raise ValueError('Invalid frozen validation cutoff')
classifier = torch.nn.Linear(512, initial["outputs"])
classifier.load_state_dict({"weight": head["fc.weight"], "bias": head["fc.bias"]}, strict=True)
backbone.fc = classifier
side = initial.get('inputSize', SIDE)
if side not in (32, SIDE):
    raise ValueError('Unsupported inference image profile')
backbone.eval()
emit(type="ready")
with torch.inference_mode():
    for line in iter(lambda: sys.stdin.buffer.readline(128 * 1024), b""):
        sample = json.loads(line)
        rgb = base64.b64decode(sample["rgb"], validate=True)
        if len(rgb) != side * side * 3:
            raise ValueError("Unexpected feature dimensions")
        started, cpu = time.perf_counter_ns(), time.process_time_ns()
        image = torch.frombuffer(bytearray(rgb), dtype=torch.uint8).reshape(side, side, 3)
        x = normalize(image.permute(2, 0, 1).to(torch.float32).div_(255),
                      [.485, .456, .406], [.229, .224, .225])
        logits = backbone(x.unsqueeze(0))[0]
        if not bool(torch.isfinite(logits).all()):
            raise ValueError("Non-finite prediction")
        prediction = int(logits.argmax().item())
        if threshold is not None and float(logits.softmax(0).max().item()) < threshold:
            prediction = None
        emit(type="prediction", id=sample["id"], index=prediction,
             elapsedNs=time.perf_counter_ns()-started, cpuNs=time.process_time_ns()-cpu,
             rssBytes=1024*resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
