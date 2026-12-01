enum Errors {
    InvalidMessage = 0xFFFF
}

struct Storage {
    id: uint32
    value: uint32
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
