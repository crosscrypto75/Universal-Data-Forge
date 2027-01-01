"""Create a tiny pretrained UFD demo base from self-authored, synthetic text."""
import hashlib
import json
from pathlib import Path
import sys

import torch
from safetensors.torch import save_file
from tokenizers import Tokenizer
from tokenizers.models import BPE
from tokenizers.pre_tokenizers import ByteLevel
from tokenizers.decoders import ByteLevel as ByteDecoder
from tokenizers.trainers import BpeTrainer
from transformers import GPT2Config, GPT2LMHeadModel


def prepare(root):
    directory = root / ".ufd-language-bases" / "demo-gpt2"
    directory.mkdir(parents=True, exist_ok=False)
    torch.set_num_threads(1)
    torch.use_deterministic_algorithms(True)
    torch.manual_seed(112)
    corpus = [
        f"In the {place} the {animal} waits beside a {object_name}. "
        f"At dawn the {animal} follows a quiet trail."
        for place in ("forest", "garden", "valley", "orchard")
        for animal, object_name in (("sparrow", "stone"), ("hare", "stream"), ("fox", "tree"))
    ]
    tokenizer = Tokenizer(BPE(unk_token="<unk>"))
    tokenizer.pre_tokenizer = ByteLevel()
    tokenizer.decoder = ByteDecoder()
    tokenizer.train_from_iterator(corpus, BpeTrainer(vocab_size=256, special_tokens=["<unk>"],
                                                       initial_alphabet=ByteLevel.alphabet(), show_progress=False))
    tokenizer.save(str(directory / "tokenizer.json"))
    config = GPT2Config(vocab_size=tokenizer.get_vocab_size(), n_positions=64, n_embd=32, n_layer=2,
                       n_head=2, eos_token_id=None, bos_token_id=None, use_cache=False)
    model = GPT2LMHeadModel(config)
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.012)
    for step in range(36):
        tokens = tokenizer.encode(corpus[step % len(corpus)]).ids[:64]
        x = torch.tensor([tokens])
        optimizer.zero_grad(set_to_none=True)
        model(input_ids=x, labels=x).loss.backward()
        optimizer.step()
    config.to_json_file(directory / "config.json")
    tensors = {key: value.detach().cpu().contiguous().clone() for key, value in model.state_dict().items()}
    save_file(tensors, directory / "model.safetensors")
    fingerprints = {name: hashlib.sha256((directory / name).read_bytes()).hexdigest()
                    for name in ("config.json", "tokenizer.json", "model.safetensors")}
    (directory / "ufd-model.json").write_text(json.dumps({
        "revision": "synthetic-pretraining-v1", "license": "CC0-1.0", "sha256": fingerprints,
    }) + "\n", encoding="utf-8")
    print(json.dumps({"parameters": model.num_parameters(), "steps": 36, "fingerprints": fingerprints}))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python demo/language-fixture.py NEW_DATA_DIR")
    prepare(Path(sys.argv[1]))
