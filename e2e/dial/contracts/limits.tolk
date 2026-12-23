import "mode"

struct Limits {
    min: uint32
    max: uint32
}

struct Box<T> {
    item: T
}

type Shelf<T> = Box<T>

type Span = Limits

// In a cell of their own: a storage has room for four references.
struct Hashes {
    digest: Cell<bytes32>
    sealed: Cell<Box<bytes8>>
    others: Cell<Others>
}

struct Others {
    mode: Cell<Mode>
    text: Cell<string>
    raw: Cell<cell>
    span: Cell<Span?>
    target: any_address
}
