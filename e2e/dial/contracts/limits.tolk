struct Limits {
    min: uint32
    max: uint32
}

struct Box<T> {
    item: T
}

type Shelf<T> = Box<T>

type Span = Limits
