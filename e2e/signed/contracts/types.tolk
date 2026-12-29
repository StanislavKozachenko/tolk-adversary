enum Errors {
    InvalidSeqno = 133
    InvalidSubwalletId = 134
    InvalidSignature = 135
    Expired = 136
    InvalidMessage = 0xFFFF
}

struct Auth {
    publicKey: bits256
    subwalletId: uint32 = 698983191
}

// The deploy leaves both numbers at their defaults, so the requests have to carry them.
struct Storage {
    seqno: uint32 = 1
    lastRequest: uint256
    auth: Cell<Auth>
}

fun Storage.load(): Storage {
    return Storage.fromCell(contract.getData());
}

fun Storage.save(self) {
    contract.setData(self.toCell());
}

struct Proof {
    signature: bits512
    queryId: uint64
}

// The messages come after other fields, the signature among them in a struct:
// it covers `queryId` and the request, not `version`.
struct Signed<T> {
    version: uint8
    proof: Proof
    request: T
}

struct Header {
    subwalletId: uint32
    validUntil: uint32
    seqno: uint32
}

struct (0x5e7a0001) Touch {
    header: Header
}

struct (0x5e7a0002) SetLimit {
    header: Header
    limit: coins
}
