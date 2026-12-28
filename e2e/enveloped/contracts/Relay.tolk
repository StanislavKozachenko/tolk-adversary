import "types"

contract Relay {
    author: "StanislavKozachenko"
    version: "1.0.0"
    description: "Takes signed requests with the replay header in the wrapper"
    storage: Storage
    incomingMessages: Signed<AllowedRequest>
}

type AllowedRequest =
    | Touch
    | SetLimit

fun onInternalMessage(in: InMessage) {
    var storage = Storage.load();

    var signed = in.body;
    val signature = signed.loadBits(512);
    assert (isSignatureValid(signed.hash(), signature, storage.publicKey)) throw Errors.InvalidSignature;

    // Without an `else`, an opcode of neither message is exit code 63.
    val msg = Signed<AllowedRequest>.fromSlice(in.body);
    assert (msg.subwalletId == storage.subwalletId) throw Errors.InvalidSubwalletId;
    assert (msg.validUntil > blockchain.now()) throw Errors.Expired;
    assert (msg.seqno == storage.seqno) throw Errors.InvalidSeqno;
    val note = msg.note.load();
    assert (note.kind == 0) throw Errors.UnknownNote;
    val request = lazy msg.request.load();
    match (request) {
        Touch => {}
        SetLimit => {
            assert (request.limit > 0) throw Errors.ZeroLimit;
        }
    }
    storage.seqno += 1;
    storage.save();
}

fun onBouncedMessage(_in: InMessageBounced) {}
