"""Build the installed KV fixture with NumPy 2.2.6 and gguf 0.17.1.

Run with Python 3.12, OPENBLAS_NUM_THREADS=1 and VECLIB_MAXIMUM_THREADS=1.
The original GGUF supplies only the vocabulary. All weights are trained here.
"""
import hashlib
import sys
from pathlib import Path

import gguf
import numpy as np


def train():
    rng = np.random.default_rng(42)
    width = 8
    # Byte fallback tokens in the pinned vocabulary start at ID 3.
    corpus = b"".join(
        f"Item {i:03d} has {i % 13} units. The order is {['open', 'ready', 'closed'][i % 3]}.\n".encode()
        for i in range(128)
    )
    data = np.frombuffer(corpus, dtype=np.uint8).astype(np.int32) + 3
    weights = {name: rng.normal(0, 0.2, shape) for name, shape in [
        ("token_embd", (512, width)), ("output", (width, 512)),
        ("attn_q", (width, width)), ("attn_k", (width, width)),
        ("attn_v", (width, width)), ("attn_output", (width, width)),
        ("ffn_gate", (width, 16)), ("ffn_up", (width, 16)), ("ffn_down", (16, width)),
    ]}
    # One causal Llama block with RMS normalization, RoPE and SwiGLU.
    positions = np.arange(32)[:, None] * 10000 ** (-np.arange(0, width, 2) / width)
    cosine, sine = np.cos(positions), np.sin(positions)

    def rotate(x, direction=1):
        a, b = x[..., ::2], x[..., 1::2]
        return np.stack([a * cosine - direction * b * sine, b * cosine + direction * a * sine], -1).reshape(x.shape)

    def norm(x):
        scale = (np.mean(x * x, axis=-1, keepdims=True) + 1e-5) ** -0.5
        y = x * scale
        return y, lambda grad: scale * (grad - y * np.mean(grad * y, axis=-1, keepdims=True))

    def softmax(x):
        exp = np.exp(x - x.max(axis=-1, keepdims=True))
        return exp / exp.sum(axis=-1, keepdims=True)

    def step(batch):
        w = weights
        ids, target = batch[:, :-1], batch[:, 1:]
        x = w["token_embd"][ids]
        a, back_a = norm(x)
        q, k = rotate(a @ w["attn_q"]), rotate(a @ w["attn_k"])
        v = a @ w["attn_v"]
        attention = softmax(np.where(np.triu(np.ones((32, 32)), 1), -np.inf, q @ k.swapaxes(-1, -2) / width**0.5))
        mixed = attention @ v
        residual = x + mixed @ w["attn_output"]
        b, back_b = norm(residual)
        gate, up = b @ w["ffn_gate"], b @ w["ffn_up"]
        sigmoid = 1 / (1 + np.exp(-gate))
        hidden = gate * sigmoid * up
        out, back_out = norm(residual + hidden @ w["ffn_down"])
        prob = softmax(out @ w["output"])
        rows = np.arange(target.size)
        loss = -np.log(prob.reshape(-1, 512)[rows, target.ravel()]).mean()
        prob.reshape(-1, 512)[rows, target.ravel()] -= 1
        grad = prob / target.size
        grads = {}

        def backward(name, inputs, delta):
            grads[name] = inputs.reshape(-1, inputs.shape[-1]).T @ delta.reshape(-1, delta.shape[-1])
            return delta @ w[name].T

        delta = back_out(backward("output", out, grad))
        dh = backward("ffn_down", hidden, delta)
        delta += back_b(backward("ffn_up", b, dh * gate * sigmoid) +
                        backward("ffn_gate", b, dh * up * sigmoid * (1 + gate * (1 - sigmoid))))
        dm = backward("attn_output", mixed, delta)
        da = dm @ v.swapaxes(-1, -2)
        ds = attention * (da - (da * attention).sum(axis=-1, keepdims=True)) / width**0.5
        delta += back_a(backward("attn_v", a, attention.swapaxes(-1, -2) @ dm) +
                        backward("attn_q", a, rotate(ds @ k, -1)) +
                        backward("attn_k", a, rotate(ds.swapaxes(-1, -2) @ q, -1)))
        grads["token_embd"] = np.zeros_like(w["token_embd"])
        np.add.at(grads["token_embd"], ids, delta)
        return loss, grads

    first = {name: np.zeros_like(w) for name, w in weights.items()}
    second = {name: np.zeros_like(w) for name, w in weights.items()}
    for iteration in range(1, 501):
        batch = data[rng.integers(0, len(data) - 33, (8, 1)) + np.arange(33)]
        loss, grads = step(batch)
        if iteration in (1, 500):
            print(iteration, loss)
        for name, grad in grads.items():
            first[name] = 0.9 * first[name] + 0.1 * grad
            second[name] = 0.999 * second[name] + 0.001 * grad**2
            weights[name] -= 0.01 * first[name] / (np.sqrt(second[name]) + 1e-8)
    assert loss < 2
    return weights


def export(source, destination):
    assert hashlib.sha256(source.read_bytes()).hexdigest() == "270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d"
    reader = gguf.GGUFReader(source)
    writer = gguf.GGUFWriter(destination, "llama")
    writer.add_name("Harness installed KV fixture v1")
    writer.add_context_length(176128)
    writer.add_embedding_length(8)
    writer.add_block_count(1)
    writer.add_feed_forward_length(16)
    writer.add_head_count(1)
    writer.add_head_count_kv(1)
    writer.add_rope_dimension_count(8)
    writer.add_layer_norm_rms_eps(1e-5)
    for key, field in reader.fields.items():
        if key.startswith("tokenizer.ggml."):
            writer.add_key_value(key, field.contents(), field.types[0], field.types[-1])
    for name, tensor in train().items():
        if name.startswith(("attn_", "ffn_")):
            name = "blk.0." + name
        writer.add_tensor(name + ".weight", np.ascontiguousarray(tensor if name == "token_embd" else tensor.T, dtype=np.float32))
    for name in ("output_norm", "blk.0.attn_norm", "blk.0.ffn_norm"):
        writer.add_tensor(name + ".weight", np.ones(8, dtype=np.float32))
    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()
    print(hashlib.sha256(destination.read_bytes()).hexdigest())


if __name__ == "__main__":
    export(Path(sys.argv[1]), Path(sys.argv[2]))
