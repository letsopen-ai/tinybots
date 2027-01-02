"""Animated WebP writer with exact change tracking (img2webp drops pixels that look similar to the PREVIOUS frame, so slow glow leaves ghosts).
Each 8x8 block is compared with the source content last sent for it; changed blocks are sent opaque (blend), everything else stays transparent.
Where alpha itself changes (an ember over empty background) the rectangle is replaced instead (no blend). Frames are coded by cwebp, in parallel."""
import struct, subprocess, tempfile, os
from concurrent.futures import ThreadPoolExecutor
import cv2, numpy as np
from PIL import Image
B = 8


def _chunks(b):
    i = 12
    while i < len(b):
        z = struct.unpack('<I', b[i + 4:i + 8])[0]; yield b[i:i + 4], b[i:i + 8 + z + (z & 1)]; i += 8 + z + (z & 1)


def _code(a):
    f, q = a
    with tempfile.TemporaryDirectory() as d:
        Image.fromarray(f).save(d + '/a.png', compress_level=1)
        subprocess.run(['cwebp', '-quiet', '-q', str(q), '-m', '6', '-sharp_yuv', '-exact', '-alpha_q', '100', d + '/a.png', '-o', d + '/a.webp'], check=True); return b''.join(c for k, c in _chunks(open(d + '/a.webp', 'rb').read()) if k in (b'ALPH', b'VP8 ', b'VP8L'))


def write(F, durs, out, q, thr):
    """F: straight uint8 RGBA frames; q: per-frame quality; thr: (H,W) tolerance map in 8-bit premultiplied levels."""
    H, W = F[0].shape[:2]; ref = F[0].copy(); plan = [(F[0], 0, 0, False, q[0])]; u24 = lambda v: int(v).to_bytes(3, 'little')
    T = thr.reshape(H // B, B, W // B, B).min((1, 3)); mx = lambda m: m.reshape(H // B, B, W // B, B).max((1, 3))
    for f, qq in list(zip(F, q))[1:]:
        da = np.abs(f[..., 3].astype(int) - ref[..., 3]); dc = np.abs(f[..., :3].astype(int) - ref[..., :3]).max(-1) * (np.maximum(f[..., 3], ref[..., 3]) / 255.)
        rep = (da > 0).any(); blk = (mx(dc) > T) | (mx(da) > 0)
        if not blk.any(): blk[0, 0] = True
        ys, xs = np.nonzero(blk); y0, y1, x0, x1 = ys.min() * B, (ys.max() + 1) * B, xs.min() * B, (xs.max() + 1) * B; s = (slice(y0, y1), slice(x0, x1))
        if rep: p = f[s].copy(); ref[s] = f[s]
        else:
            m = np.kron(blk, np.ones((B, B), bool)) & (f[..., 3] == 255); p = f[s].copy(); ref[m] = f[m]
            # skipped pixels are transparent, but VP8 still codes a colour there and 4:2:0 chroma mixes it into the visible blocks:
            # keep the true colour next to sent blocks and a smooth version of it further away (black there gave grey seams on orange fur)
            w = (f[s][..., 3] > 0).astype(np.float32); c = f[s][..., :3].astype(np.float32); bl = cv2.GaussianBlur(c * w[..., None], (0, 0), 6) / (cv2.GaussianBlur(w, (0, 0), 6) + 1e-3)[..., None]
            near = cv2.dilate(m[s].astype(np.uint8), np.ones((5, 5))) > 0; near &= w > 0; p[..., :3] = np.where(near[..., None], c, np.clip(bl, 0, 255)); p[..., 3] = np.where(m[s], 255, 0)
        plan.append((p, x0, y0, not rep, qq))
    with ThreadPoolExecutor(3) as ex: data = list(ex.map(_code, [(p[0], p[4]) for p in plan]))
    body = b'VP8X' + struct.pack('<I', 10) + bytes([0x12, 0, 0, 0]) + u24(W - 1) + u24(H - 1) + b'ANIM' + struct.pack('<IIH', 6, 0, 0)
    for (p, x, y, bl, _), d, ms in zip(plan, data, durs):
        h = u24(x // 2) + u24(y // 2) + u24(p.shape[1] - 1) + u24(p.shape[0] - 1) + u24(ms) + bytes([0 if bl else 2]); body += b'ANMF' + struct.pack('<I', len(h) + len(d)) + h + d
    open(out, 'wb').write(b'RIFF' + struct.pack('<I', len(body) + 4) + b'WEBP' + body); return os.path.getsize(out)
