import {
    assert,
    ByteString,
    hash256,
    method,
    prop,
    PubKey,
    PubKeyHash,
    Sig,
    SmartContract,
    Utils,
} from 'scrypt-ts'

export class Stake extends SmartContract {
    // Who staked
    @prop()
    stakerPub: PubKey

    @prop()
    stakerPkh: PubKeyHash

    // Resolver — trusted key that determines outcome
    @prop()
    resolverPub: PubKey

    // Which side: true = backing (1), false = denying (0)
    @prop()
    isBacking: boolean

    // Reclaim timeout — staker can reclaim after this block if resolver disappears
    @prop()
    reclaimBlock: bigint

    constructor(
        stakerPub: PubKey,
        stakerPkh: PubKeyHash,
        resolverPub: PubKey,
        isBacking: boolean,
        reclaimBlock: bigint
    ) {
        super(...arguments)
        this.stakerPub = stakerPub
        this.stakerPkh = stakerPkh
        this.resolverPub = resolverPub
        this.isBacking = isBacking
        this.reclaimBlock = reclaimBlock
    }

    // Resolver settles the stake
    // outcomeTrue: did the assertion turn out to be true?
    // If staker's side matches outcome → sats back to staker
    // If staker's side lost → sats go to winnerPkh (opposing party)
    @method()
    public settle(resolverSig: Sig, outcomeTrue: boolean, winnerPkh: PubKeyHash, amount: bigint) {
        assert(this.checkSig(resolverSig, this.resolverPub), 'invalid resolver signature')
        assert(amount > 0n && amount <= this.ctx.utxo.value, 'invalid amount')

        let dest: PubKeyHash = this.stakerPkh
        if (outcomeTrue != this.isBacking) {
            dest = winnerPkh
        }

        const outputs: ByteString = Utils.buildPublicKeyHashOutput(dest, amount)
        assert(this.ctx.hashOutputs == hash256(outputs), 'hashOutputs mismatch')
    }

    // Staker reclaims after timeout (resolver ghosted)
    @method()
    public reclaim(stakerSig: Sig, amount: bigint) {
        assert(this.checkSig(stakerSig, this.stakerPub), 'invalid staker signature')
        assert(this.ctx.locktime >= this.reclaimBlock, 'too early to reclaim')
        assert(amount > 0n && amount <= this.ctx.utxo.value, 'invalid amount')

        const outputs: ByteString = Utils.buildPublicKeyHashOutput(this.stakerPkh, amount)
        assert(this.ctx.hashOutputs == hash256(outputs), 'hashOutputs mismatch')
    }
}
