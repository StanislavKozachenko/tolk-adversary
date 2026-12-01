/// Wrapper for contract 'Dial', in the shape 'acton wrapper' generates
///
/// Trimmed by hand to what the adversarial tests use: deploy, sendAny and the getter

import "@acton/build"
import "@acton/emulation/network"
import "@acton/testing/assert"
import "@contracts/types"

/// Storage `Storage` is defined in `@contracts/types`
struct Dial {
    address: address
    stateInit: ContractState? = null
    toShard: AddressShardingOptions? = null
}

/// Creates a contract wrapper instance from the storage data
fun Dial.fromStorage(
    storage: Storage,
    toShard: AddressShardingOptions? = null,
    workchain: int8 = BASECHAIN,
): Dial {
    val stateInit = ContractState {
        code: build("Dial"),
        data: storage.toCell(),
    };
    val address = AutoDeployAddress { workchain, stateInit, toShard }.calculateAddress();
    return Dial { address, stateInit, toShard };
}

/// Creates a contract wrapper instance from the address
fun Dial.fromAddress(address: address): Dial {
    return Dial { address };
}

/// Deploys the contract to the blockchain
fun Dial.deploy(self, from: address, config: SendParams = {}): SendResultList {
    if (self.stateInit == null) {
        Assert.fail("Cannot deploy a contract created with 'fromAddress' because it lacks state init for deployment");
    }
    val genericMsg = createMessage({
        bounce: config.bounce,
        value: config.value,
        dest: {
            workchain: self.address.getWorkchain(),
            stateInit: self.stateInit,
            toShard: self.toShard,
        },
    });
    return net.send(from, genericMsg);
}

/// Send message to the contract with a custom body cell
fun Dial.sendAny(self, from: address, body: cell, config: SendParams = {}): SendResultList {
    val genericMsg = createMessage({
        bounce: config.bounce,
        value: config.value,
        dest: self.address,
        body,
    });
    return net.send(from, genericMsg);
}

fun Dial.currentValue(self): int {
    return net.runGetMethod(self.address, "currentValue");
}
