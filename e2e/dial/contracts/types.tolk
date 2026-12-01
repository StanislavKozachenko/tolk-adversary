enum Errors {
    InvalidMessage = 0xFFFF
}

enum Mode {
    Idle = 0
    Active = 1
}

struct Limits {
    min: uint32
    max: uint32
}

// A nested struct and an enum, which the synthesized deploy has to fill in.
struct Storage {
    id: uint32
    value: uint32
    mode: Mode
    limits: Limits
}

fun Storage.load(): Storage {
    return Storage.fromCell(contract.getData());
}

fun Storage.save(self) {
    contract.setData(self.toCell());
}

// 8-bit opcodes, picked so that the usual 32-bit "unknown opcode" probes
// 0xFFFFFFFF and 0xDEADBEEF start with a known message.
struct (0xFF) SetValue {
    value: uint32
}

struct (0xDE) AddValue {
    delta: uint32
}
