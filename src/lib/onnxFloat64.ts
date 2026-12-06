/**
 * onnxruntime-web has no float64 kernels, so a graph with a Cast to DOUBLE
 * cannot create a session there ("Could not find an implementation for
 * Cast(13)"). Kitten TTS 2's decoder has exactly one: its sine generator
 * accumulates the F0 phase as cumsum(x.double()).float(). Rewriting that Cast
 * to FLOAT keeps the graph valid (the CumSum runs in float32 and the closing
 * Cast becomes float to float) at a precision cost measured to be below the
 * graph's own sampling noise.
 *
 * The rewrite walks only the protobuf framing (ModelProto.graph ->
 * GraphProto.node -> NodeProto.attribute) and overwrites the attribute's
 * one-byte varint 11 (DOUBLE) with 1 (FLOAT) in place, so no length prefix
 * changes and the initializers are never copied or decoded.
 */

const MODEL_GRAPH = 7;
const GRAPH_NODE = 1;
const NODE_OP_TYPE = 4;
const NODE_ATTRIBUTE = 5;
const ATTRIBUTE_NAME = 1;
const ATTRIBUTE_INT = 3;
const ONNX_FLOAT = 1;
const ONNX_DOUBLE = 11;

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_LENGTH = 2;
const WIRE_FIXED32 = 5;

interface Field {
  field: number;
  wire: number;
  /** For varints: the value. */
  value: number;
  /** Byte range of the varint value or the length-delimited payload. */
  start: number;
  end: number;
}

function readVarint(bytes: Uint8Array, offset: number): { value: number; end: number } {
  let value = 0;
  let scale = 1;
  let cursor = offset;
  for (;;) {
    if (cursor >= bytes.length) throw new Error("Truncated ONNX model.");
    const byte = bytes[cursor++];
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return { value, end: cursor };
    scale *= 128;
    if (scale > 2 ** 63) throw new Error("Invalid varint in ONNX model.");
  }
}

function* fields(bytes: Uint8Array, start: number, end: number): Generator<Field> {
  let cursor = start;
  while (cursor < end) {
    const key = readVarint(bytes, cursor);
    const field = Math.floor(key.value / 8);
    const wire = key.value % 8;
    cursor = key.end;
    if (wire === WIRE_VARINT) {
      const value = readVarint(bytes, cursor);
      yield { field, wire, value: value.value, start: cursor, end: value.end };
      cursor = value.end;
    } else if (wire === WIRE_LENGTH) {
      const length = readVarint(bytes, cursor);
      const payloadEnd = length.end + length.value;
      if (payloadEnd > end) throw new Error("Truncated ONNX model.");
      yield { field, wire, value: length.value, start: length.end, end: payloadEnd };
      cursor = payloadEnd;
    } else if (wire === WIRE_FIXED64 || wire === WIRE_FIXED32) {
      const size = wire === WIRE_FIXED64 ? 8 : 4;
      yield { field, wire, value: 0, start: cursor, end: cursor + size };
      cursor += size;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wire} in ONNX model.`);
    }
  }
  if (cursor !== end) throw new Error("Truncated ONNX model.");
}

const decoder = new TextDecoder();

function text(bytes: Uint8Array, field: Field): string {
  return decoder.decode(bytes.subarray(field.start, field.end));
}

/**
 * Rewrite every Cast-to-DOUBLE in the top-level graph of `model` to a
 * Cast-to-FLOAT, in place. Returns how many casts were rewritten.
 */
export function castFloat64ToFloat32(model: Uint8Array): number {
  let rewritten = 0;
  for (const graph of fields(model, 0, model.length)) {
    if (graph.field !== MODEL_GRAPH || graph.wire !== WIRE_LENGTH) continue;
    for (const node of fields(model, graph.start, graph.end)) {
      if (node.field !== GRAPH_NODE || node.wire !== WIRE_LENGTH) continue;
      const nodeFields = [...fields(model, node.start, node.end)];
      const opType = nodeFields.find((entry) => entry.field === NODE_OP_TYPE && entry.wire === WIRE_LENGTH);
      if (!opType || text(model, opType) !== "Cast") continue;
      for (const attribute of nodeFields) {
        if (attribute.field !== NODE_ATTRIBUTE || attribute.wire !== WIRE_LENGTH) continue;
        const attributeFields = [...fields(model, attribute.start, attribute.end)];
        const name = attributeFields.find((entry) => entry.field === ATTRIBUTE_NAME && entry.wire === WIRE_LENGTH);
        const to = attributeFields.find((entry) => entry.field === ATTRIBUTE_INT && entry.wire === WIRE_VARINT);
        if (!name || text(model, name) !== "to" || to?.value !== ONNX_DOUBLE || to.end - to.start !== 1) continue;
        // 11 and 1 are both one-byte varints, so the rewrite keeps every length.
        model[to.start] = ONNX_FLOAT;
        rewritten += 1;
      }
    }
  }
  return rewritten;
}
