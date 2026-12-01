import "types"

contract Dial {
    author: "StanislavKozachenko"
    version: "1.0.0"
    description: "Stores a value; its messages use 8-bit opcodes"
    storage: Storage
    incomingMessages: AllowedMessage
}

type AllowedMessage =
    | SetValue
    | AddValue

fun onInternalMessage(in: InMessage) {
    val msg = lazy AllowedMessage.fromSlice(in.body);

    match (msg) {
        SetValue => {
            var storage = lazy Storage.load();

            storage.value = msg.value;
            storage.save();
        }
        AddValue => {
            var storage = lazy Storage.load();

            storage.value += msg.delta;
            storage.save();
        }
        else => {
            assert (in.body.isEmpty()) throw Errors.InvalidMessage;
        }
    }
}

fun onBouncedMessage(_in: InMessageBounced) {}

get fun currentValue(): int {
    val storage = lazy Storage.load();

    return storage.value;
}
