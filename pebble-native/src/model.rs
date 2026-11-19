//! Minimal ONNX ModelProto writer for one MatMulNBits with immutable initializers.
//! Field numbers follow ONNX's public onnx.proto schema. Raw tensor bytes are copied
//! unchanged; no quantization, float conversion, external files or model download.

#[derive(Default)]
struct Message(Vec<u8>);
impl Message {
    fn varint(&mut self, mut value: u64) {
        while value >= 128 {
            self.0.push((value as u8 & 127) | 128);
            value >>= 7;
        }
        self.0.push(value as u8);
    }
    fn integer(&mut self, field: u32, value: u64) {
        self.varint(u64::from(field) << 3);
        self.varint(value);
    }
    fn bytes(&mut self, field: u32, value: &[u8]) {
        self.varint((u64::from(field) << 3) | 2);
        self.varint(value.len() as u64);
        self.0.extend_from_slice(value);
    }
    fn text(&mut self, field: u32, value: &str) {
        self.bytes(field, value.as_bytes());
    }
    fn message(&mut self, field: u32, value: Self) {
        self.bytes(field, &value.0);
    }
}
fn tensor(name: &str, kind: u64, dimensions: &[i64], data: &[u8]) -> Message {
    let mut out = Message::default();
    for &dimension in dimensions {
        out.integer(1, dimension as u64);
    }
    out.integer(2, kind);
    out.text(8, name);
    out.bytes(9, data);
    out
}
fn value(name: &str, last: i64) -> Message {
    let mut shape = Message::default();
    for dimension in [Some(1), None, Some(last)] {
        let mut dim = Message::default();
        if let Some(n) = dimension {
            dim.integer(1, n as u64);
        } else {
            dim.text(2, "M");
        }
        shape.message(1, dim);
    }
    let mut tensor = Message::default();
    tensor.integer(1, 1);
    tensor.message(2, shape);
    let mut kind = Message::default();
    kind.message(1, tensor);
    let mut out = Message::default();
    out.text(1, name);
    out.message(2, kind);
    out
}
fn attribute(name: &str, value: i64) -> Message {
    let mut out = Message::default();
    out.text(1, name);
    out.integer(3, value as u64);
    out.integer(20, 2); // AttributeProto::INT
    out
}
pub(super) fn matrix(k: i64, n: i64, weights: &[u8], scales: &[u8]) -> Vec<u8> {
    let mut node = Message::default();
    for input in ["X", "W", "S"] {
        node.text(1, input);
    }
    node.text(2, "Y");
    node.text(4, "MatMulNBits");
    node.text(7, "com.microsoft");
    for (name, number) in [
        ("K", k),
        ("N", n),
        ("bits", 4),
        ("block_size", 32),
        ("accuracy_level", 4),
    ] {
        node.message(5, attribute(name, number));
    }
    let mut graph = Message::default();
    graph.message(1, node);
    graph.text(2, "vitriol_native_prepacked");
    graph.message(5, tensor("W", 2, &[n, k / 32, 16], weights));
    graph.message(5, tensor("S", 1, &[n * k / 32], scales));
    graph.message(11, value("X", k));
    graph.message(12, value("Y", n));
    let mut opset = Message::default();
    opset.text(1, "com.microsoft");
    opset.integer(2, 1);
    let mut model = Message::default();
    model.integer(1, 10);
    model.text(2, "vitriol-pebble-native");
    model.message(7, graph);
    model.message(8, opset);
    model.0
}
#[cfg(test)]
mod tests {
    use super::Message;
    #[test]
    fn protobuf_lengths_cross_varint_boundaries() {
        let mut out = Message::default();
        for n in [0, 127, 128, 16384] {
            out.varint(n);
        }
        assert_eq!(out.0, [0, 127, 128, 1, 128, 128, 1]);
        let mut field = Message::default();
        field.bytes(9, &[1, 2, 3]);
        assert_eq!(field.0, [74, 3, 1, 2, 3]);
    }
}
