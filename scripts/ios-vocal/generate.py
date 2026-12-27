"""从桌面端固定版本的 UVR 模型生成 Core ML 图和权重索引，仓库不包含权重。

仅更新模型时运行，依赖 onnx、coremltools 9.0 和 numpy。
python scripts/ios-vocal/generate.py /path/to/UVR_MDXNET_9482.onnx
"""

import sys
from base64 import b64encode
from hashlib import sha256
from pathlib import Path

import onnx
from coremltools.models.datatypes import Array
from coremltools.models.neural_network import NeuralNetworkBuilder


def convert(path, steps):
    """按输入频谱长度建立静态计算图，保留卷积和反卷积的原始权重顺序。"""
    graph = onnx.load(path).graph
    weights = {x.name: onnx.numpy_helper.to_array(x) for x in graph.initializer}
    shape = Array(1, 4, 2048, steps)
    b = NeuralNetworkBuilder(
        [("input", shape)],
        [("output", shape)],
        disable_rank5_shape_mapping=True,
        use_float_arraytype=True,
    )
    for i, n in enumerate(graph.node):
        op = n.op_type
        name = str(i)
        src = n.input[0]
        dst = n.output[0]
        attr = {a.name: onnx.helper.get_attribute_value(a) for a in n.attribute}
        args = [weights[k] for k in n.input[1:] if k in weights]
        if op in ("Conv", "ConvTranspose"):
            w, bias = args
            deconv = op == "ConvTranspose"
            ki, ko = w.shape[:2] if deconv else reversed(w.shape[:2])
            top, left, bottom, right = attr["pads"]
            b.add_convolution(
                name,
                ki,
                ko,
                *attr["kernel_shape"],
                *attr["strides"],
                "valid",
                1,
                w.transpose((2, 3, 0, 1) if deconv else (2, 3, 1, 0)),
                bias,
                True,
                is_deconv=deconv,
                input_name=src,
                output_name=dst,
                padding_top=top,
                padding_bottom=bottom,
                padding_left=left,
                padding_right=right,
            )
        elif op == "MatMul":
            w = args[0]
            b.add_batched_mat_mul(
                name,
                [src],
                dst,
                weight_matrix_rows=w.shape[0],
                weight_matrix_columns=w.shape[1],
                W=w,
            )
        elif op == "BatchNormalization":
            b.add_batchnorm(
                name,
                len(args[0]),
                *args,
                input_name=src,
                output_name=dst,
                epsilon=attr["epsilon"],
            )
        elif op == "Relu":
            b.add_activation(name, "RELU", src, dst)
        elif op == "Transpose":
            b.add_transpose(name, attr["perm"], src, dst)
        elif op == "Add":
            b.add_add_broadcastable(name, list(n.input), dst)
        elif op == "Mul":
            b.add_multiply_broadcastable(name, list(n.input), dst)
        else:
            raise ValueError(op)
    return b.spec


DIGEST = "f4f365207c56deb115bceedff3ad8fe98a751c745f9e370cecec6226b8b47184"
TARGET = (
    Path(__file__).resolve().parents[2]
    / "src-tauri/plugins/native-audio/ios/Sources/VocalGraph.generated.swift"
)


def encode(data):
    """图结构独立于下载的模型权重，可直接静态链接进插件。"""
    return b64encode(data).decode("ascii")


def generate(path):
    """把序列化后的计算图拆成公共描述和按需从 ONNX 原件读取的张量。"""
    source = path.read_bytes()
    if sha256(source).hexdigest() != DIGEST:
        raise ValueError("模型与固定版本不符")
    graphs = {
        steps: convert(path, steps).SerializeToString() for steps in (64, 96, 128, 192)
    }
    spec = graphs[128]
    slices = []
    for tensor in onnx.load(path).graph.initializer:
        raw = tensor.raw_data
        offset = source.index(raw)
        rows = 0
        if len(tensor.dims) == 2:
            rows = tensor.dims[0]
            raw = onnx.numpy_helper.to_array(tensor).T.tobytes()
        slices.append((spec.index(raw), offset, len(raw), rows))

    header_end = min(slices)[0]
    body = spec[header_end:]
    result = [
        "// 由 scripts/ios-vocal/generate.py 生成，只包含计算图与索引，不含模型权重",
        "enum VocalGraph {",
        f'  static let sha256 = "{DIGEST}"',
        f"  static let size = {len(source)}",
        "  static let headers = [",
    ]
    for steps, data in graphs.items():
        if not data.endswith(body):
            raise ValueError("图结构随窗口大小变化")
        result.append(f'    {steps}: "{encode(data[: -len(body)])}",')
    result += [
        "  ]",
        "  // 每个张量之前的图描述、ONNX 字节偏移、字节长度和需转置的矩阵行数",
        "  static let tensors: [(prefix: String, offset: Int, count: Int, rows: Int)] = [",
    ]
    pos = header_end
    for start, offset, size, rows in sorted(slices):
        if start < pos:
            raise ValueError("权重区间重叠")
        result.append(f'    ("{encode(spec[pos:start])}", {offset}, {size}, {rows}),')
        pos = start + size
    result += ["  ]", f'  static let tail = "{encode(spec[pos:])}"', "}"]
    TARGET.write_text("\n".join(result) + "\n")


if __name__ == "__main__":
    generate(Path(sys.argv[1]))
