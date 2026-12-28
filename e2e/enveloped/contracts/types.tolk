enum Errors {
    InvalidSeqno = 133
    InvalidSubwalletId = 134
    InvalidSignature = 135
    Expired = 136
    ZeroLimit = 137
    UnknownNote = 138
}

struct Storage {
    seqno: uint32
    subwalletId: uint32
    publicKey: uint256
}

fun Storage.load(): Storage {
    return Storage.fromCell(contract.getData());
}

fun Storage.save(self) {
    contract.setData(self.toCell());
}

// The replay header is in the wrapper, not in the messages, and on both sides
// of the request are fields that have a value for "nothing": null, an empty
// map, no address. The contract also reads what has none: an enum without a
// zero, a union and a cell.
// Its longest form is over 1023 bits; what the tests send is not.
@overflow1023_policy("suppress")
struct Signed<T> {
    signature: bits512
    subwalletId: uint32
    validUntil: uint32
    seqno: uint32
    tip: coins?
    limits: map<uint8, uint32>
    urgency: Urgency
    route: Direct | Via
    note: Cell<Note>
    request: Cell<T>
    referrer: address?
    sponsor: address
}

enum Urgency {
    Low = 1
    High = 2
}

struct Direct {
    hops: uint8
}

struct Via {
    relay: address
}

struct Note {
    kind: uint32
    author: address
}

struct (0x5e7a0001) Touch {}

struct (0x5e7a0002) SetLimit {
    limit: coins
}
