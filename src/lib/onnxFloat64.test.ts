import { describe, expect, it } from "vitest";
import { castFloat64ToFloat32 } from "./onnxFloat64";

// Hand-encoded protobuf: just enough of ModelProto/GraphProto/NodeProto/AttributeProto.
function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return bytes;
}
const lengthField = (field: number, payload: number[]) => [...varint(field * 8 + 2), ...varint(payload.length), ...payload];
const varintField = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const textField = (field: number, value: string) => lengthField(field, Array.from(new TextEncoder().encode(value)));

function attribute(name: string, value: number): number[] {
  // name (1), i (3), type INT (20)
  return lengthField(5, [...textField(1, name), ...varintField(3, value), ...varintField(20, 2)]);
}

function node(op: string, name: string, attributes: number[][]): number[] {
  return lengthField(1, [...textField(1, `${name}_in`), ...textField(2, `${name}_out`), ...textField(3, name), ...textField(4, op), ...attributes.flat()]);
}

function model(nodes: number[][], initializer: number[] = []): Uint8Array {
  // ir_version (1), a float initializer (graph field 5), then the graph (7).
  const graph = [...nodes.flat(), ...lengthField(5, initializer)];
  return Uint8Array.from([...varintField(1, 8), ...textField(2, "test"), ...lengthField(7, graph)]);
}

describe("castFloat64ToFloat32", () => {
  it("rewrites only Cast-to-DOUBLE attributes, in place, without changing the length", () => {
    const bytes = model([
      node("Cast", "to_double", [attribute("to", 11)]),
      node("Cast", "to_float", [attribute("to", 1)]),
      node("Gather", "gather", [attribute("axis", 11)]),
      node("CumSum", "cumsum", []),
    ], [1, 2, 3, 0x0b, 0x0b]);
    const before = Uint8Array.from(bytes);

    expect(castFloat64ToFloat32(bytes)).toBe(1);

    expect(bytes.length).toBe(before.length);
    const changed = Array.from(bytes.keys()).filter((index) => bytes[index] !== before[index]);
    expect(changed).toHaveLength(1);
    expect([before[changed[0]], bytes[changed[0]]]).toEqual([11, 1]);
    // A second pass finds nothing left to rewrite.
    expect(castFloat64ToFloat32(bytes)).toBe(0);
  });

  it("rewrites every float64 Cast and leaves graphs without one untouched", () => {
    expect(castFloat64ToFloat32(model([node("Cast", "a", [attribute("to", 11)]), node("Cast", "b", [attribute("to", 11)])]))).toBe(2);
    const plain = model([node("Cast", "c", [attribute("to", 7)])]);
    const copy = Uint8Array.from(plain);
    expect(castFloat64ToFloat32(plain)).toBe(0);
    expect(plain).toEqual(copy);
  });

  it("rewrites float64 Casts inside If, Loop and Scan bodies, at any depth", () => {
    const inner = [...node("Cast", "deep", [attribute("to", 11)])];
    const loopBody = [...node("Cast", "body", [attribute("to", 11)]), ...node("If", "nested", [lengthField(5, [...textField(1, "then_branch"), ...lengthField(6, inner)])])];
    const scanBodies = lengthField(5, [...textField(1, "bodies"), ...lengthField(11, node("Cast", "listed", [attribute("to", 11)])), ...lengthField(11, node("Cast", "kept", [attribute("to", 1)]))]);
    const bytes = model([
      node("Loop", "loop", [lengthField(5, [...textField(1, "body"), ...lengthField(6, loopBody)])]),
      lengthField(1, [...textField(4, "Scan"), ...scanBodies]),
    ]);

    expect(castFloat64ToFloat32(bytes)).toBe(3);
    expect(castFloat64ToFloat32(bytes)).toBe(0);
  });

  it("rejects bytes that are not a protobuf", () => {
    expect(() => castFloat64ToFloat32(new TextEncoder().encode("not a graph"))).toThrow(/ONNX model/);
    expect(() => castFloat64ToFloat32(model([node("Cast", "a", [attribute("to", 11)])]).subarray(0, 20))).toThrow("Truncated ONNX model.");
  });
});
