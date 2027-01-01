"""Bounded scratch feature storage for one approved training attempt."""
from contextlib import ExitStack
from pathlib import Path

import torch

FEATURES = 512
ROW_BYTES = FEATURES * 4
PARTITIONS = ("train", "validation")


class FeatureStore:
    def __init__(self, directory, capacities):
        root = Path(directory)
        self.stack = ExitStack()
        self.labels = {part: bytearray() for part in PARTITIONS}
        self.capacity = capacities
        self.written = 0
        try:
            self.files = {
                part: self.stack.enter_context((root / (part + ".f32")).open("x+b"))
                for part in PARTITIONS
            }
        except OSError:
            self.stack.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.stack.close()

    def __len__(self):
        return sum(len(items) for items in self.labels.values())

    def append(self, part, label, values):
        if len(self.labels[part]) >= self.capacity[part]:
            raise ValueError("Scratch feature budget exceeded")
        raw = values.detach().to(dtype=torch.float32, device="cpu").contiguous().numpy().tobytes()
        if len(raw) != ROW_BYTES:
            raise ValueError("Unexpected vision feature shape")
        if self.files[part].write(raw) != ROW_BYTES:
            raise OSError("Short feature cache write")
        self.labels[part].append(label)
        self.written += len(raw)

    def batch(self, part, indices):
        buffer = bytearray(len(indices) * ROW_BYTES)
        view = memoryview(buffer)
        source = self.files[part]
        targets = []
        for i, row in enumerate(indices):
            source.seek(row * ROW_BYTES)
            if source.readinto(view[i * ROW_BYTES:(i + 1) * ROW_BYTES]) != ROW_BYTES:
                raise OSError("Scratch feature cache is incomplete")
            targets.append(self.labels[part][row])
        return torch.frombuffer(buffer, dtype=torch.float32).reshape(-1, FEATURES), torch.tensor(targets)
