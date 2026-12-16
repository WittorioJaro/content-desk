#!/usr/bin/env python3
"""
Forced wav2vec2 CTC word alignment using torchaudio (MMS_FA for multilingual including en/pl,
or WAV2VEC2_ASR_BASE_960H for English). Reads a JSON payload from stdin:
  { "wav": "/path/to/16k.wav", "language": "en", "words": [{ "w": "...", "s": 1.2, "e": 1.5, "variants": ["..."] }] }
Outputs JSON to stdout:
  { "model": "...", "words": [{ "s": 1.21, "e": 1.48, "score": 0.91, "aligned": true }] }
"""
import json
import math
import re
import sys
import numpy as np
import torch
import torchaudio


def load_wav_16k(path: str) -> torch.Tensor:
    import wave
    with wave.open(path, "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        sw = wf.getsampwidth()
        raw = wf.readframes(wf.getnframes())
    if sw != 2:
        raise RuntimeError(f"Expected 16-bit PCM WAV, got {sw*8}-bit")
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        arr = arr.reshape(-1, nch).mean(axis=1)
    wav = torch.from_numpy(arr).unsqueeze(0)
    if sr != 16000:
        wav = torchaudio.functional.resample(wav, sr, 16000)
    return wav


def normalize_token(text: str, vocab: dict) -> str:
    t = text.lower().strip()
    # Map common accented Latin letters (e.g. Polish) to base ASCII if needed by vocab.
    repl = str.maketrans("ąćęłńóśźżäöüßéèêëàâîïôùûç", "acelnoszzaouseeeeaaiiouuc")
    if any(ch not in vocab for ch in t):
        t = t.translate(repl)
    out = "".join(ch for ch in t if ch in vocab)
    return out


def align_chunk(emission: torch.Tensor, chunk_words: list, vocab: dict, blank_id: int, frame_dur: float, t0: float):
    """Run CTC forced alignment on one emission slice for `chunk_words`."""
    tokens = []
    word_token_spans = []
    for w in chunk_words:
        variants = w.get("variants") or [w["w"]]
        # Pick the longest vocab-valid variant (spoken number expansion happens on JS side).
        best_chars = ""
        for v in variants:
            # Join multi-word spoken expansions with space if space is in vocab, else concatenate letters.
            parts = [normalize_token(p, vocab) for p in re.split(r"\s+", v) if p]
            cand = "".join(parts)
            if len(cand) > len(best_chars):
                best_chars = cand
        if not best_chars:
            word_token_spans.append(None)
            continue
        start_idx = len(tokens)
        for ch in best_chars:
            tokens.append(vocab[ch])
        word_token_spans.append((start_idx, len(tokens)))

    if not tokens or emission.shape[1] < len(tokens):
        return [None] * len(chunk_words)

    targets = torch.tensor([tokens], dtype=torch.int32)
    try:
        aligned_tokens, scores = torchaudio.functional.forced_align(emission, targets, blank=blank_id)
        spans = torchaudio.functional.merge_tokens(aligned_tokens[0], scores[0].exp())
    except Exception:
        return [None] * len(chunk_words)

    if len(spans) != len(tokens):
        return [None] * len(chunk_words)

    out = []
    for span_idx in word_token_spans:
        if span_idx is None:
            out.append(None)
            continue
        a, b = span_idx
        w_spans = spans[a:b]
        if not w_spans:
            out.append(None)
            continue
        s = t0 + w_spans[0].start * frame_dur
        e = t0 + w_spans[-1].end * frame_dur
        sc = float(sum(sp.score for sp in w_spans) / len(w_spans))
        out.append({"s": round(s, 3), "e": round(max(s + 0.02, e), 3), "score": round(sc, 3), "aligned": True})
    return out


def main():
    payload = json.load(sys.stdin)
    wav_path = payload["wav"]
    words = payload.get("words") or []
    lang = (payload.get("language") or "en").lower()
    if not words:
        print(json.dumps({"model": "none", "words": []}))
        return

    # MMS_FA supports 1,100+ languages (including Polish & English); fall back to WAV2VEC2_ASR_BASE_960H if unavailable.
    bundle = None
    model_name = ""
    if hasattr(torchaudio.pipelines, "MMS_FA"):
        bundle = torchaudio.pipelines.MMS_FA
        model_name = "torchaudio:MMS_FA"
    else:
        bundle = torchaudio.pipelines.WAV2VEC2_ASR_BASE_960H
        model_name = "torchaudio:WAV2VEC2_ASR_BASE_960H"

    device = torch.device("cpu")  # CPU avoids Apple Silicon WebGPU/MPS strided-conv drift on wav2vec2.
    model = bundle.get_model(with_star=False).to(device) if model_name.endswith("MMS_FA") else bundle.get_model().to(device)
    model.eval()
    raw_dict = bundle.get_dict(star=None) if model_name.endswith("MMS_FA") else {c.lower(): i for i, c in enumerate(bundle.get_labels())}
    vocab = {k.lower(): v for k, v in raw_dict.items() if len(k) == 1 and k.isalpha()}
    blank_id = raw_dict.get("-", 0)

    wav = load_wav_16k(wav_path)
    total_dur = wav.shape[1] / 16000.0

    # Chunk words into ~25s spans with 4-word lookahead context (Scarlet's CONTEXT_WORDS = 4) to bound memory & prevent drift.
    chunks = []
    cur = []
    for idx, w in enumerate(words):
        if cur and (w["e"] - cur[0][1]["s"] > 24.0 or (w["s"] - cur[-1][1]["e"] > 2.5 and len(cur) >= 6)):
            chunks.append(cur)
            cur = []
        cur.append((idx, w))
    if cur:
        chunks.append(cur)

    results = [{"s": w["s"], "e": w["e"], "score": None, "aligned": False} for w in words]
    CONTEXT_WORDS = 4
    with torch.inference_mode():
        for ci, ch in enumerate(chunks):
            extra = chunks[ci + 1][:CONTEXT_WORDS] if ci + 1 < len(chunks) else []
            combined = ch + extra
            t0 = max(0.0, combined[0][1]["s"] - 0.35)
            t1 = min(total_dur, combined[-1][1]["e"] + 0.35)
            s0, s1 = int(t0 * 16000), int(t1 * 16000)
            if s1 - s0 < 400:
                continue
            seg = wav[:, s0:s1].to(device)
            em, _ = model(seg)
            em = torch.log_softmax(em, dim=-1).cpu()
            frame_dur = (t1 - t0) / max(1, em.shape[1])
            aligned = align_chunk(em, [w for _, w in combined], vocab, blank_id, frame_dur, t0)
            for k in range(len(ch)):
                orig_idx, orig_w = ch[k]
                a = aligned[k]
                if a is None:
                    continue
                # Guard against wildly drifted CTC jumps (> 0.65 s away from ASR anchor).
                if abs(a["s"] - orig_w["s"]) <= 0.65 and abs(a["e"] - orig_w["e"]) <= 0.65 and a["e"] > a["s"]:
                    results[orig_idx] = a

    print(json.dumps({"model": model_name, "words": results}))


if __name__ == "__main__":
    main()
