import "limits"
import "mode"

enum Errors {
    InvalidMessage = 0xFFFF
}

// Mode and Limits live in files of their own: the generated test has to find
// and import them, since Tolk imports are not transitive.
struct Storage {
    id: uint32
    value: uint32
    mode: Mode
    limits: Limits
    key: bits256
    packed: Cell<Limits>
    label: string
    tag: bytes8
    hashes: Cell<Hashes>
    boxed: Cell<Box<Span?>>
    shelf: Shelf<Limits>
    private revision: uint16 = 3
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
