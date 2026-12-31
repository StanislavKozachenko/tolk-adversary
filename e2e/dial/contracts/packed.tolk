import "limits"

type Records = map<uint8, cell>

fun Records.packToBuilder(self, mutate b: builder) {
    b.storeUint(0xAB, 8);
    b.storeDict(self.toLowLevelDict());
}

fun Records.unpackFromSlice(mutate s: slice): Records {
    assert (s.loadUint(8) == 0xAB) throw 55;
    return createMapFromLowLevelDict<uint8, cell>(s.loadDict());
}

type Range = Limits

fun Range.packToBuilder(self, mutate b: builder) {
    b.storeUint(self.min, 32);
    b.storeUint(self.max - self.min, 32);
}

fun Range.unpackFromSlice(mutate s: slice): Range {
    val min = s.loadUint(32);
    return { min, max: min + s.loadUint(32) };
}
