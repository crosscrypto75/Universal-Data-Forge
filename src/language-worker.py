"""Fixed CPU worker for small GPT-2 bases and PEFT LoRA adapters."""
import base64
import hashlib
import importlib.metadata
import json
from pathlib import Path
import sys

import torch
from peft import LoraConfig, get_peft_model, get_peft_model_state_dict, set_peft_model_state_dict
from safetensors.torch import load, save
from tokenizers import Tokenizer
from transformers import GPT2Config, GPT2LMHeadModel


def digest(value):
    return hashlib.sha256(value).hexdigest()


def packet():
    line = sys.stdin.buffer.readline(8 * 1024 ** 2 + 1)
    if not line or len(line) > 8 * 1024 ** 2:
        raise ValueError("Incomplete or oversized protocol packet")
    return json.loads(line)


def emit(kind, **event):
    print(json.dumps({"type": kind, **event}, allow_nan=False), flush=True)


def runtime():
    return {p: importlib.metadata.version(p) for p in ("torch", "transformers", "peft", "tokenizers", "safetensors")}


def attach(model, config):
    return get_peft_model(model, LoraConfig(
        task_type="CAUSAL_LM", r=config["rank"], lora_alpha=config["alpha"],
        lora_dropout=config["dropout"], target_modules=config["targetModules"], fan_in_fan_out=True,
    ))


def initialize(job):
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    torch.use_deterministic_algorithms(True)
    torch.manual_seed(job["config"]["seed"])
    base = Path(job["base"]["path"])
    fingerprints = job["base"]["item"]["fingerprints"]

    def checked(name, maximum):
        path = base / name
        if path.is_symlink() or not path.is_file():
            raise ValueError("Invalid base file")
        with path.open("rb") as handle:
            raw = handle.read(maximum + 1)
        if len(raw) > maximum or digest(raw) != fingerprints[name]:
            raise ValueError("Language base fingerprint mismatch")
        return raw

    raw = json.loads(checked("config.json", 65536))
    keys = ("vocab_size", "n_positions", "n_embd", "n_layer", "n_head", "n_inner")
    cfg = GPT2Config(**{key: raw[key] for key in keys if key in raw},
                     eos_token_id=raw.get("eos_token_id"), bos_token_id=raw.get("bos_token_id"),
                     pad_token_id=raw.get("pad_token_id"), use_cache=False)
    model = GPT2LMHeadModel(cfg)
    weights = load(checked("model.safetensors", 24 * 1024 ** 2))
    model_state = model.state_dict()
    if any(key not in model_state or tensor.shape != model_state[key].shape or
           not tensor.is_floating_point() or not torch.isfinite(tensor).all() for key, tensor in weights.items()):
        raise ValueError("Incompatible GPT-2 tensor layout")
    missing, unexpected = model.load_state_dict(weights, strict=False)
    if unexpected or set(missing) not in (set(), {"lm_head.weight"}):
        raise ValueError("Incomplete GPT-2 base weights")
    tokenizer = Tokenizer.from_str(checked("tokenizer.json", 4 * 1024 ** 2).decode("utf-8"))
    tokenizer.no_padding()
    tokenizer.no_truncation()
    if tokenizer.get_vocab_size() != cfg.vocab_size or any(not 0 <= v < cfg.vocab_size for v in tokenizer.get_vocab().values()):
        raise ValueError("Tokenizer vocabulary does not match the base")
    model = attach(model, job["config"])
    return model, tokenizer


def pieces(record):
    if isinstance(record, str):
        return [(record, True)]
    if not isinstance(record, dict):
        raise ValueError("Unsupported language example")
    if isinstance(record.get("text"), str):
        return [(record["text"], True)]
    if isinstance(record.get("code"), str):
        return [(record["code"], True)]
    if isinstance(record.get("messages"), list):
        messages = record["messages"]
        if not 1 <= len(messages) <= 32:
            raise ValueError("Invalid number of message turns")
        result = []
        for message in messages:
            role, content = message.get("role"), message.get("content")
            if role not in ("system", "user", "assistant") or not isinstance(content, str):
                raise ValueError("Unsupported message role or body")
            result.extend([(role + ": ", False), (content + "\n", role == "assistant")])
        return result
    question = record.get("instruction", record.get("question", record.get("prompt")))
    answer = record.get("response", record.get("answer", record.get("output", record.get("completion"))))
    instruction_input = record.get("input", "")
    if not all(isinstance(item, str) for item in (question, answer, instruction_input)):
        raise ValueError("Unsupported instruction or answer fields")
    return [(question + "\n" + instruction_input + "\n", False), (answer, True)]


def read_examples(sample, tokenizer, context, exact_cases):
    text = base64.b64decode(sample["bytes"], validate=True).decode("utf-8")
    fmt = sample["format"]
    if fmt == "jsonl":
        rows = (json.loads(line) for line in text.splitlines() if line.strip())
    elif fmt == "json":
        value = json.loads(text)
        rows = value if isinstance(value, list) else [value]
    else:
        rows = [text]
    for row in rows:
        if (sample["partition"] == "validation" and isinstance(row, dict) and len(exact_cases) < 16
                and isinstance(row.get("question"), str) and isinstance(row.get("answer"), str)
                and row["question"].strip() and row["answer"].strip()):
            exact_cases.append((row["question"] + "\n", row["answer"].strip()))
        ids, labels = [], []
        for text, target in pieces(row):
            tokens = tokenizer.encode(text, add_special_tokens=False).ids
            ids.extend(tokens)
            labels.extend(tokens if target else [-100] * len(tokens))
        for start in range(0, len(ids), context - 1):
            ids_slice = ids[start:start + context]
            labels_slice = labels[start:start + context]
            if len(ids_slice) > 1 and any(label != -100 for label in labels_slice[1:]):
                yield ids_slice, labels_slice


def load_samples(job, tokenizer):
    data = {"train": [], "validation": []}
    exact_cases = []
    for i in range(sum(job["counts"].values())):
        emit("sample")
        sample = packet()
        store = data[sample["partition"]]
        for item in read_examples(sample, tokenizer, job["config"]["context"], exact_cases):
            if sum(map(len, data.values())) >= 2048:
                raise ValueError("Text data exceeds 2048 token windows")
            store.append(item)
        emit("progress", phase="loading", completed=i + 1, total=sum(job["counts"].values()))
    if not all(data.values()):
        raise ValueError("Training and validation each need predictable text tokens")
    return data, exact_cases


def batch(rows):
    longest = max(len(ids) for ids, _ in rows)
    inputs, labels, mask = [], [], []
    for ids, actual in rows:
        padding = longest - len(ids)
        inputs.append(ids + [0] * padding)
        labels.append(actual + [-100] * padding)
        mask.append([1] * len(ids) + [0] * padding)
    return tuple(torch.tensor(values, dtype=torch.long) for values in (inputs, labels, mask))


def evaluate(model, data, size):
    model.eval()
    total_loss, tokens, correct = 0.0, 0, 0
    with torch.inference_mode():
        for start in range(0, len(data), size):
            inputs, labels, mask = batch(data[start:start + size])
            output = model(input_ids=inputs, attention_mask=mask).logits[:, :-1, :]
            actual = labels[:, 1:]
            kept = actual != -100
            tokens += int(kept.sum())
            correct += int(((output.argmax(-1) == actual) & kept).sum())
            total_loss += float(torch.nn.functional.cross_entropy(
                output.flatten(0, 1), actual.flatten(), ignore_index=-100, reduction="sum"))
    return {"count": len(data), "tokens": tokens, "loss": total_loss / tokens, "accuracy": correct / tokens}


def adapter_bytes(model, job):
    tensors = {key: value.detach().cpu().contiguous() for key, value in get_peft_model_state_dict(model).items()}
    return save(tensors, metadata={"format": "pt", "ufd_base": job["base"]["item"]["sha256"],
                                  "ufd_lora": json.dumps(job["config"], sort_keys=True)})


def parameter_digest(model):
    result = hashlib.sha256()
    for name, tensor in sorted(get_peft_model_state_dict(model).items()):
        result.update(name.encode("utf-8"))
        result.update(tensor.detach().cpu().contiguous().numpy().tobytes())
    return result.hexdigest()


def generate(model, tokenizer, prompt, context):
    ids = tokenizer.encode(prompt).ids[-context + 8:]
    if not ids:
        raise ValueError("Prompt has no tokens in the selected tokenizer")
    generated = []
    model.eval()
    with torch.inference_mode():
        for _ in range(8):
            logits = model(input_ids=torch.tensor([ids + generated])).logits[0, -1]
            predicted = int(logits.argmax())
            if predicted == model.config.eos_token_id:
                break
            generated.append(predicted)
    return tokenizer.decode(generated)


def exact_match(model, tokenizer, cases, context):
    correct = sum(generate(model, tokenizer, prompt, context).split("\n", 1)[0].strip() == answer
                  for prompt, answer in cases)
    return {"count": len(cases), "correct": correct, "accuracy": correct / len(cases),
            "protocol": "ufd-text-validation-exact-match/v1"}


def run(job):
    model, tokenizer = initialize(job)
    config = job["config"]
    trainable = [p for p in model.parameters() if p.requires_grad]
    initial = parameter_digest(model)
    previous = job.get("checkpoint")
    if previous:
        restore(model, base64.b64decode(previous["weights"], validate=True))
    if job.get("prompt") is not None:
        emit("complete", output=generate(model, tokenizer, job["prompt"], config["context"]))
        return

    data, exact_cases = load_samples(job, tokenizer)
    optimizer = torch.optim.SGD(trainable, lr=config["learningRate"])
    for epoch in range((previous["epoch"] if previous else 0) + 1, config["epochs"] + 1):
        torch.manual_seed(config["seed"] + epoch)
        model.train()
        order = torch.randperm(len(data["train"])).tolist()
        size = config["batchSize"]
        steps = [order[i:i + size] for i in range(0, len(order), size)]
        accumulation = config["accumulation"]
        for start in range(0, len(steps), accumulation):
            bundle = steps[start:start + accumulation]
            optimizer.zero_grad(set_to_none=True)
            for indices in bundle:
                inputs, labels, mask = batch([data["train"][i] for i in indices])
                loss = model(input_ids=inputs, attention_mask=mask, labels=labels).loss
                (loss / len(bundle)).backward()
            optimizer.step()
            emit("progress", phase="training", epoch=epoch, completed=start + len(bundle), total=len(steps))
        raw = adapter_bytes(model, job)
        validation = evaluate(model, data["validation"], size)
        if epoch == config["epochs"] and exact_cases:
            validation["exactMatch"] = exact_match(model, tokenizer, exact_cases, config["context"])
        fingerprint = parameter_digest(model)
        emit("checkpoint", epoch=epoch, weights=base64.b64encode(raw).decode("ascii"), metrics={
            "epoch": epoch, "training": evaluate(model, data["train"], size),
            "validation": validation,
            "trainableParameters": sum(p.numel() for p in trainable),
            "initialParameterSha256": initial, "parameterSha256": fingerprint,
            "adapterChanged": fingerprint != initial,
        })
        if packet().get("type") != "continue":
            raise ValueError("Checkpoint was not acknowledged")
    emit("complete")


def restore(model, raw):
    weights = load(raw)
    expected = get_peft_model_state_dict(model)
    if set(weights) != set(expected) or any(value.shape != expected[key].shape
                                            or value.dtype != expected[key].dtype
                                            or not torch.isfinite(value).all()
                                            for key, value in weights.items()):
        raise ValueError("Invalid LoRA checkpoint")
    set_peft_model_state_dict(model, weights)


def isolation():
    import os
    import socket
    # Ordinary host mounts and every non-loopback link must be absent.
    return (os.getpid() > 1 and {name for _, name in socket.if_nameindex()} == {"lo"}
            and all(not Path(name).exists() for name in ("/home", "/mnt", "/run", "/var", "/etc")))


def blind():
    import resource
    import re
    import time
    if not isolation():
        raise ValueError("Text sandbox isolation failed")
    job = packet()
    raw = base64.b64decode(job["adapter"], validate=True)
    if len(raw) > 4 * 1024 ** 2 or digest(raw) != job["adapterSha256"]:
        raise ValueError("LoRA artifact fingerprint changed")
    model, tokenizer = initialize({"base": {"path": "/base", "item": job["base"]}, "config": job["config"]})
    restore(model, raw)
    emit("ready")
    for line in iter(sys.stdin.buffer.readline, b""):
        if len(line) > 8192:
            raise ValueError("Oversized blind prompt")
        sample = json.loads(line)
        if set(sample) != {"id", "prompt"} or not re.fullmatch(r"[a-f0-9]{64}", sample["id"]):
            raise ValueError("Invalid blind prompt packet")
        prompt = sample["prompt"]
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt.encode("utf-8")) > 1024:
            raise ValueError("Invalid blind prompt")
        start = time.perf_counter_ns()
        output = generate(model, tokenizer, prompt, job["config"]["context"])
        elapsed = time.perf_counter_ns() - start
        emit("prediction", id=sample["id"], output=output, elapsedNs=elapsed,
             peakRssBytes=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024)


try:
    if sys.argv[1:] == ["blind"]:
        blind()
    elif sys.argv[1:] in (["probe"], ["blind-probe"]):
        if sys.argv[1] == "blind-probe":
            if not isolation() or Path(sys.argv[0]).resolve() != Path("/runner.py"):
                raise ValueError("Text sandbox isolation failed")
            # The probe's setup supplies a real host-only canary as its sole input.
            canary = packet()["canary"]
            try:
                with open(canary, "rb") as handle:
                    handle.read(1)
            except OSError:
                pass
            else:
                raise ValueError("Host file is visible inside the text sandbox")
        model = GPT2LMHeadModel(GPT2Config(vocab_size=24, n_positions=32, n_embd=16, n_head=1, n_layer=1))
        adapted = attach(model, {"rank": 2, "alpha": 4, "dropout": 0, "targetModules": ["c_attn"]})
        if sys.argv[1] == "blind-probe":
            with torch.inference_mode():
                if not torch.isfinite(adapted(input_ids=torch.tensor([[1, 2]])).logits).all():
                    raise ValueError("CPU inference probe failed")
            emit("probe", isolated=True, runtime=runtime())
        else:
            adapted(input_ids=torch.tensor([[1, 2]]), labels=torch.tensor([[1, 2]])).loss.backward()
            print(json.dumps(runtime()), flush=True)
    else:
        run(packet())
except Exception:
    emit("error", message="Language worker rejected the base, input format or checkpoint")
