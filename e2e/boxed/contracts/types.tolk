enum Errors {
    InvalidSeqno = 133
    InvalidSubwalletId = 134
    InvalidSignature = 135
    Expired = 136
    ZeroLimit = 137
}

struct Auth {
    publicKey: bits256
    subwalletId: uint32
}

struct Storage {
    seqno: uint32
    lastRequest: uint256
    auth: Cell<Auth>
}

fun Storage.load(): Storage {
    return Storage.fromCell(contract.getData());
}

fun Storage.save(self) {
    contract.setData(self.toCell());
}

// The message is in a cell of its own, in a nested struct, with fields around
// it. The signature covers all that follows it, `queryId` to `amount`.
struct Signed<T> {
    version: uint8
    signature: bits512
    payload: Payload<T>
    amount: coins
}

struct Payload<T> {
    queryId: uint64
    request: Cell<T>
    urgent: bool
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
