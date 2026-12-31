import "mode"
import "packed"

struct Limits {
    min: uint32
    max: uint32
}

struct Box<T> {
    item: T
}

type Shelf<T> = Box<T>

type Span = Limits

struct (0x01) Paused {
    since: uint32
}

struct (0x02) Running {
    limits: Limits
}

@overflow1023_policy("suppress")
struct Lists {
    levels: array<Limits>
    pair: (int32, Limits)
    range: [uint8, Mode]
    state: Paused | Running
    either: uint32 | bool
    flags: bits3
    private checked: bool = true
    prices: Cell<map<uint32, Limits>>
    history: Cell<Paused | Running>
    spans: Cell<array<Span>>
    packed: Cell<Packed>
}

// Aliases with a layout of their own, which a cell of their target has not.
struct Packed {
    records: Cell<Records>
    range: Cell<Range>
    either: Cell<Range | bool>
    rest: Cell<RemainingBitsAndRefs>
}

// In a cell of their own: a storage has room for four references.
struct Hashes {
    digest: Cell<bytes32>
    sealed: Cell<Box<bytes8>>
    others: Cell<Others>
    lists: Cell<Lists>
}

@overflow1023_policy("suppress")
struct Others {
    mode: Cell<Mode>
    text: Cell<string>
    raw: Cell<cell>
    span: Cell<Span?>
    target: any_address
    admin: any_address
}
