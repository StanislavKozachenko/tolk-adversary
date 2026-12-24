import "@stdlib/gas-payments"
import "types"

contract Purse {
    author: "StanislavKozachenko"
    version: "1.0.0"
    description: "Takes signed requests on both entries, as a wallet does"
    storage: Storage
    incomingMessages: Signed<TouchInternal>
    incomingExternal: Signed<TouchExternal>
}

fun Header.check(self, seqno: uint32) {
    assert (self.validUntil > blockchain.now()) throw Errors.Expired;
    assert (self.seqno == seqno) throw Errors.InvalidSeqno;
}

fun onInternalMessage(in: InMessage) {
    var storage = Storage.load();
    val msg = Signed<TouchInternal>.fromSlice(in.body);
    // Not an error: until the signature is checked, it can be anyone's message.
    if (!isSignatureValid(msg.request.hash(), msg.signature as slice, storage.publicKey)) { return; }

    msg.request.load().header.check(storage.seqno);
    storage.seqno += 1;
    storage.save();
}

fun onExternalMessage(inMsgBody: slice) {
    var storage = Storage.load();
    val msg = Signed<TouchExternal>.fromSlice(inMsgBody);
    assert (isSignatureValid(msg.request.hash(), msg.signature as slice, storage.publicKey)) throw Errors.InvalidSignature;

    msg.request.load().header.check(storage.seqno);
    acceptExternalMessage();
    storage.seqno += 1;
    storage.save();
}

fun onBouncedMessage(_in: InMessageBounced) {}
