import os
import sys
import json
import cv2
import numpy as np
from PIL import Image, ImageEnhance, ImageOps, ImageDraw

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ANIMEGAN_DIR = os.path.join(BASE_DIR, 'models', 'animegan2')
ANIMEGAN_WEIGHTS = os.path.join(ANIMEGAN_DIR, 'face_paint_512_v2.pt')

_anime_model = None
_sd_pipe = None


def resize_max(img, max_dim=1080):
    h, w = img.shape[:2]
    if max(h, w) <= max_dim:
        return img
    scale = max_dim / float(max(h, w))
    return cv2.resize(img, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)


def _get_anime_model():
    global _anime_model
    if _anime_model is not None:
        return _anime_model
    import torch
    sys.path.insert(0, ANIMEGAN_DIR)
    from model import Generator
    net = Generator()
    net.load_state_dict(torch.load(ANIMEGAN_WEIGHTS, map_location='cpu'))
    net.eval()
    _anime_model = net
    return _anime_model


def style_anime_opencv_fallback(img):
    """Lightweight OpenCV cel-shaded fallback."""
    smooth = img.copy()
    for _ in range(3):
        smooth = cv2.bilateralFilter(smooth, d=9, sigmaColor=55, sigmaSpace=55)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    edges = cv2.adaptiveThreshold(
        cv2.medianBlur(gray, 5), 255, cv2.ADAPTIVE_THRESH_MEAN_C, cv2.THRESH_BINARY, 9, 7
    )
    edges_bgr = cv2.cvtColor(edges, cv2.COLOR_GRAY2BGR)
    return cv2.addWeighted(smooth, 0.85, cv2.bitwise_and(smooth, edges_bgr), 0.15, 0)


def style_anime(img, is_preview=False):
    """AnimeGANv2 (face_paint_512_v2) preserving full portrait aspect ratio, with OpenCV fallback."""
    try:
        import torch
        from torchvision.transforms.functional import to_tensor, to_pil_image

        model = _get_anime_model()
        pil_in = Image.fromarray(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
        orig_w, orig_h = pil_in.size

        # Resize keeping aspect ratio, dimensions divisible by 8
        target_max = 288 if is_preview else 576
        scale = target_max / float(max(orig_w, orig_h))
        new_w = max(64, (int(orig_w * scale) // 8) * 8)
        new_h = max(64, (int(orig_h * scale) // 8) * 8)
        resized = pil_in.resize((new_w, new_h), Image.LANCZOS)

        with torch.no_grad():
            inp = to_tensor(resized).unsqueeze(0) * 2.0 - 1.0
            out = model(inp)[0]
            out = (out * 0.5 + 0.5).clamp(0.0, 1.0)
            pil_out = to_pil_image(out)

        if not is_preview and (orig_w > new_w or orig_h > new_h):
            pil_out = pil_out.resize((orig_w, orig_h), Image.LANCZOS)

        pil_out = ImageEnhance.Color(pil_out).enhance(1.12)
        return cv2.cvtColor(np.array(pil_out), cv2.COLOR_RGB2BGR)
    except Exception as err:
        sys.stderr.write(f"AnimeGANv2 fallback: {err}\n")
        return style_anime_opencv_fallback(img)


def _ben_day_halftone_overlay(w, h, dot_spacing=10):
    """Generate a classic Ben-Day halftone dot mask using Pillow."""
    mask = Image.new('L', (w, h), 255)
    draw = ImageDraw.Draw(mask)
    r = max(1, int(dot_spacing * 0.24))
    for y_idx, y in enumerate(range(0, h, dot_spacing)):
        offset = (dot_spacing // 2) if (y_idx % 2 == 1) else 0
        for x in range(-dot_spacing, w + dot_spacing, dot_spacing):
            cx = x + offset
            draw.ellipse((cx - r, y - r, cx + r, y + r), fill=215)
    return mask


def style_popart(img, is_preview=False):
    """Andy Warhol / Ben-Day halftone Pop Art using Pillow ImageOps.posterize + NumPy + Halftones."""
    pil_in = Image.fromarray(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
    w, h = pil_in.size

    # Boost contrast & posterize to crisp color blocks
    gray = ImageOps.autocontrast(pil_in.convert('L'), cutoff=2)
    poster = ImageOps.posterize(gray, 3)  # 8 crisp tonal levels
    arr = np.array(poster, dtype=np.uint8)

    # Map tonal bands to bold Warhol silkscreen RGB palette
    palette = np.array([
        [24, 10, 48],     # Deep shadow violet
        [170, 18, 120],   # Vivid magenta
        [255, 62, 108],   # Hot coral-pink
        [0, 208, 224],    # Electric cyan
        [255, 224, 36],   # Bright Warhol yellow
        [255, 248, 210],  # Highlight cream
    ], dtype=np.uint8)

    bins = np.digitize(arr, [42, 85, 128, 170, 212])
    pop_rgb = palette[bins]
    pop_img = Image.fromarray(pop_rgb, mode='RGB')

    # Apply Ben-Day halftone dot texture
    spacing = 7 if is_preview else max(9, min(w, h) // 75)
    halftone_mask = _ben_day_halftone_overlay(w, h, dot_spacing=spacing)
    halftone_rgb = Image.merge('RGB', (halftone_mask, halftone_mask, halftone_mask))
    pop_np = (np.array(pop_img, dtype=np.float32) * (np.array(halftone_rgb, dtype=np.float32) / 255.0))
    pop_bgr = cv2.cvtColor(np.clip(pop_np, 0, 255).astype(np.uint8), cv2.COLOR_RGB2BGR)

    # Bold comic ink outlines
    gray_cv = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    edges = cv2.adaptiveThreshold(
        cv2.medianBlur(gray_cv, 5), 255, cv2.ADAPTIVE_THRESH_MEAN_C, cv2.THRESH_BINARY, 11, 7
    )
    edges_bgr = cv2.cvtColor(edges, cv2.COLOR_GRAY2BGR)
    return cv2.bitwise_and(pop_bgr, edges_bgr)


def style_fantasy(img, is_preview=False):
    """Fantasy artform: uses Hugging Face Diffusers (sd-turbo) when USE_DIFFUSERS=1, else painterly glow."""
    if os.environ.get('USE_DIFFUSERS') == '1' and not is_preview:
        try:
            global _sd_pipe
            import torch
            from diffusers import AutoPipelineForImage2Image

            if _sd_pipe is None:
                _sd_pipe = AutoPipelineForImage2Image.from_pretrained(
                    'stabilityai/sd-turbo',
                    torch_dtype=torch.float32,
                ).to('cpu')

            pil_in = Image.fromarray(cv2.cvtColor(img, cv2.COLOR_BGR2RGB)).resize((512, 512), Image.LANCZOS)
            result = _sd_pipe(
                prompt='epic high-fantasy digital painting, glowing magic aura, ethereal lighting, intricate details',
                image=pil_in,
                num_inference_steps=2,
                strength=0.5,
                guidance_scale=0.0,
            ).images[0]
            return cv2.cvtColor(np.array(result), cv2.COLOR_RGB2BGR)
        except Exception as err:
            sys.stderr.write(f"Diffusers fallback: {err}\n")

    # Fast CPU painterly fantasy + dramatic rim light & magic aura
    h, w = img.shape[:2]
    try:
        oil = cv2.xphoto.oilPainting(img, 5, 1)
    except Exception:
        oil = img.copy()

    stylized = cv2.stylization(oil, sigma_s=55, sigma_r=0.42)
    base = cv2.addWeighted(oil, 0.35, stylized, 0.65, 0)

    # Dreamy bloom
    blur = cv2.GaussianBlur(base, (0, 0), sigmaX=16)
    bloom = cv2.addWeighted(base, 0.78, blur, 0.32, 0)

    # Fantasy nebula color wash (magenta/violet/cyan/gold)
    y_idx, x_idx = np.mgrid[0:h, 0:w].astype(np.float32)
    nx = x_idx / max(1, w)
    ny = y_idx / max(1, h)

    wash = np.zeros((h, w, 3), dtype=np.float32)
    wash[:, :, 0] = 190 * (1.0 - nx * 0.6) + 65 * np.sin(ny * 3.14)
    wash[:, :, 1] = 65 + 115 * nx * (1.0 - ny)
    wash[:, :, 2] = 185 * nx + 75 * np.cos(ny * 2.5)
    wash = np.clip(wash, 0, 255).astype(np.uint8)

    dist = np.sqrt((nx - 0.5) ** 2 + (ny - 0.45) ** 2)
    edge_weight = np.clip((dist - 0.14) * 1.15, 0.14, 0.52)[:, :, None]

    blended = np.clip(
        bloom.astype(np.float32) * (1.0 - edge_weight) + wash.astype(np.float32) * edge_weight,
        0,
        255,
    ).astype(np.uint8)

    pil_out = Image.fromarray(cv2.cvtColor(blended, cv2.COLOR_BGR2RGB))
    pil_out = ImageEnhance.Color(pil_out).enhance(1.35)
    pil_out = ImageEnhance.Contrast(pil_out).enhance(1.16)
    return cv2.cvtColor(np.array(pil_out), cv2.COLOR_RGB2BGR)


STYLES = {
    'anime': style_anime,
    'fantasy': style_fantasy,
    'popart': style_popart,
}


def main():
    if len(sys.argv) < 4:
        print(json.dumps({'error': 'Invalid arguments'}))
        sys.exit(1)

    mode = sys.argv[1]
    input_path = sys.argv[2]
    output_dir = sys.argv[3]

    img = cv2.imread(input_path)
    if img is None:
        print(json.dumps({'error': 'Could not read input image'}))
        sys.exit(1)

    if mode == 'previews':
        thumb = resize_max(img, 360)
        results = {}
        for name, fn in STYLES.items():
            out_img = fn(thumb, is_preview=True)
            out_path = f"{output_dir}/preview_{name}.jpg"
            cv2.imwrite(out_path, out_img, [cv2.IMWRITE_JPEG_QUALITY, 86])
            results[name] = out_path
        print(json.dumps({'ok': True, 'previews': results}))

    elif mode == 'generate':
        style = sys.argv[4] if len(sys.argv) > 4 else 'anime'
        fn = STYLES.get(style, style_anime)
        full_img = resize_max(img, 1080)
        out_img = fn(full_img, is_preview=False)
        out_path = f"{output_dir}/final_{style}.jpg"
        cv2.imwrite(out_path, out_img, [cv2.IMWRITE_JPEG_QUALITY, 92])
        print(json.dumps({'ok': True, 'output': out_path}))

    else:
        print(json.dumps({'error': f'Unknown mode: {mode}'}))
        sys.exit(1)


if __name__ == '__main__':
    main()
