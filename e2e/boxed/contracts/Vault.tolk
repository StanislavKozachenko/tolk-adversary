import "types"

contract Vault {
    author: "StanislavKozachenko"
    version: "1.0.0"
    description: "Takes signed requests that come in a cell of their own"
    storage: Storage
    incomingMessages: Signed<AllowedRequest>
}

type AllowedRequest =
    | Touch
    | SetLimit

fun Header.check(self, seqno: uint32, subwalletId: uint32) {
    assert (self.subwalletId == subwalletId) throw Errors.InvalidSubwalletId;
    assert (self.validUntil > blockchain.now()) throw Errors.Expired;
    assert (self.seqno == seqno) throw Errors.InvalidSeqno;
}

fun onInternalMessage(in: InMessage) {
    var storage = Storage.load();
    val auth = storage.auth.load();

    // The version, the signature and what is signed.
    var signed = in.body;
    signed.skipBits(8);
    val signature = signed.loadBits(512);
    val hash = signed.hash();
    val publicKey = (auth.publicKey as slice).preloadUint(256);
    assert (isSignatureValid(hash, signature, publicKey)) throw Errors.InvalidSignature;

    // Without an `else`, an opcode of neither message is exit code 63.
    val msg = Signed<AllowedRequest>.fromSlice(in.body);
    val request = lazy msg.payload.request.load();
    match (request) {
        Touch => {
            request.header.check(storage.seqno, auth.subwalletId);
        }
        SetLimit => {
            request.header.check(storage.seqno, auth.subwalletId);
            assert (request.limit > 0) throw Errors.ZeroLimit;
        }
    }
    storage.seqno += 1;
    storage.lastRequest = hash;
    storage.save();
}

fun onBouncedMessage(_in: InMessageBounced) {}
