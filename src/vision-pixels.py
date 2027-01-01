"""Shared and bounded image decoding for training and trusted blind preprocessing."""
import base64
import io
import json
import sys

import PIL
from PIL import Image, ImageOps, features

SIDE = 160
MAX_BYTES = 20 * 1024 * 1024
MAX_PACKET = 29 * 1024 * 1024
FORMATS = {"JPEG", "PNG", "WEBP"}
Image.MAX_IMAGE_PIXELS = 24_000_000


def pixels(sample, size=SIDE):
    content = base64.b64decode(sample["bytes"], validate=True)
    if len(content) > MAX_BYTES:
        raise ValueError("Image exceeds the approved byte limit")
    with Image.open(io.BytesIO(content), formats=list(FORMATS)) as image:
        if image.format not in FORMATS or image.width * image.height > Image.MAX_IMAGE_PIXELS or (
            getattr(image, "n_frames", 1) != 1
        ):
            raise ValueError("Unsupported image format or dimensions")
        rgb = ImageOps.exif_transpose(image).convert("RGB")
        resized = ImageOps.fit(rgb, (size, size), method=Image.Resampling.BILINEAR)
        return resized.tobytes()



if __name__ == "__main__":
    if sys.argv[1:] == ["probe"]:
        print(json.dumps({"pillow": PIL.__version__, "jpeg": features.check("jpg"), "webp": features.check("webp")}))
    else:
        side = int(sys.argv[1]) if len(sys.argv) > 1 else SIDE
        if side not in (32, SIDE):
            raise ValueError("Unsupported image size profile")
        for raw in iter(lambda: sys.stdin.buffer.readline(MAX_PACKET + 1), b""):
            if len(raw) > MAX_PACKET:
                raise ValueError("Oversized image")
            item = json.loads(raw)
            print(json.dumps({"type": "pixels", "id": item["id"],
                              "rgb": base64.b64encode(pixels(item, side)).decode("ascii")}), flush=True)
