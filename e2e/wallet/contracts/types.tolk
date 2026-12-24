enum Errors {
    InvalidSeqno = 133
    InvalidSignature = 135
    Expired = 136
}

struct Storage {
    seqno: uint32
    publicKey: uint256
}

fun Storage.load(): Storage {
    return Storage.fromCell(contract.getData());
}

fun Storage.save(self) {
    contract.setData(self.toCell());
}

// All that follows the signature is one cell, and its hash is what is signed.
struct Signed<T> {
    signature: bits512
    request: Cell<T>
}

struct Header {
    validUntil: uint32
    seqno: uint32
}

struct (0x5e7a0001) TouchInternal {
    header: Header
}

struct (0x5e7a0002) TouchExternal {
    header: Header
}
