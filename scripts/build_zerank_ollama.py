#!/usr/bin/env python3
"""Build a zerank-2 GGUF whose relevance score Ollama can return.

zerank-2 scores a question-passage pair by the raw logit of "Yes" after the
prompt. That logit sits far below the model's top tokens, so the 20
log-probabilities Ollama returns never include it. This copies a zerank-2 GGUF
and gives it an output layer that keeps only the "Yes" row, plus its negation on
"No"; every other token gets logit 0. Ollama's log-probabilities then carry the
score exactly: logprob("Yes") - logprob(any other token) when it is positive,
logprob(any other token) - logprob("No") when it is negative.

    pip install "gguf>=0.19" numpy
    ollama pull hf.co/mradermacher/zerank-2-GGUF:Q8_0
    python scripts/build_zerank_ollama.py <that model's GGUF blob> zerank-2-score.gguf
    echo FROM ./zerank-2-score.gguf > Modelfile
    ollama create zerank-2-score -f Modelfile

With --embedding it writes an embedding model instead, which reranks faster:
Ollama scores a whole batch per request and does not copy its prompt cache
between passages.

    python scripts/build_zerank_ollama.py --embedding <blob> zerank-2-embed.gguf
    echo FROM ./zerank-2-embed.gguf > Modelfile
    ollama create zerank-2-embed -f Modelfile

Ollama returns the last token's final hidden state scaled to length 1. The final
RMS norm fixes that state's length before its weights are applied, so the
weights move out of the model and into a vector in its metadata
(zerank.score_head). The dot product of that vector and the returned embedding
is the "Yes" logit.

The blob is the largest file named in
~/.ollama/models/manifests/hf.co/mradermacher/zerank-2-GGUF/Q8_0.
"""

import argparse
from pathlib import Path

import gguf
import numpy as np

YES_TOKEN = "Yes"
NO_TOKEN = "No"
NORM_TENSOR = "output_norm.weight"
SCORE_HEAD_KEY = "zerank.score_head"


def token_id(reader, token):
    return reader.get_field(gguf.Keys.Tokenizer.LIST).contents().index(token)


def output_weights(reader):
    tensors = {tensor.name: tensor for tensor in reader.tensors}
    return tensors.get("output.weight", tensors["token_embd.weight"])


def yes_row(reader):
    weights = output_weights(reader)
    yes = token_id(reader, YES_TOKEN)
    return gguf.quants.dequantize(weights.data[yes : yes + 1], weights.tensor_type)[0]


def score_head(reader):
    weights = output_weights(reader)
    row = yes_row(reader)
    head = np.zeros((weights.shape[1], weights.shape[0]), dtype=np.float16)
    head[token_id(reader, YES_TOKEN)] = row
    head[token_id(reader, NO_TOKEN)] = -row
    return head


def embedding_score_head(reader, norm_weights):
    row = yes_row(reader)
    return np.sqrt(len(row)) * norm_weights * row


def copy_metadata(reader, writer):
    for field in reader.fields.values():
        if field.name == gguf.Keys.General.ARCHITECTURE or field.name.startswith("GGUF."):
            continue
        value_type = field.types[0]
        sub_type = field.types[-1] if value_type == gguf.GGUFValueType.ARRAY else None
        writer.add_key_value(field.name, field.contents(), value_type, sub_type=sub_type)
    writer.data_alignment = reader.alignment


def build(source: Path, output: Path, embedding: bool):
    reader = gguf.GGUFReader(source)
    writer = gguf.GGUFWriter(
        output,
        arch=reader.get_field(gguf.Keys.General.ARCHITECTURE).contents(),
        endianess=reader.endianess,
    )
    copy_metadata(reader, writer)

    tensors = [
        (tensor.name, tensor.data, tensor.tensor_type)
        for tensor in reader.tensors
        if tensor.name != "output.weight"
    ]
    if embedding:
        norm = next(data for name, data, _ in tensors if name == NORM_TENSOR)
        head = embedding_score_head(reader, norm)
        writer.add_pooling_type(gguf.PoolingType.LAST)
        writer.add_array(SCORE_HEAD_KEY, [float(value) for value in head])
        tensors = [
            (name, np.ones_like(data) if name == NORM_TENSOR else data, tensor_type)
            for name, data, tensor_type in tensors
        ]
    else:
        tensors.append(
            ("output.weight", score_head(reader), gguf.GGMLQuantizationType.F16)
        )

    for name, data, tensor_type in tensors:
        writer.add_tensor_info(name, data.shape, data.dtype, data.nbytes, tensor_type)

    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_ti_data_to_file()
    for _, data, _ in tensors:
        writer.write_tensor_data(data, tensor_endianess=reader.endianess)
    writer.close()


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("source", type=Path, help="zerank-2 GGUF")
    parser.add_argument("output", type=Path, help="GGUF to write")
    parser.add_argument(
        "--embedding", action="store_true", help="write the batched embedding model"
    )
    args = parser.parse_args()
    build(args.source, args.output, args.embedding)
    print(f"Wrote {args.output}")


if __name__ == "__main__":
    main()
