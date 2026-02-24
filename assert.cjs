#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { Stake } = require('./dist/src/contracts/stake');
const { parseArgs, signMessage, buildOpReturn, httpGet, wocBroadcast, bsv } = require('./lib.cjs');
const { toByteString, PubKeyHash, PubKey, DefaultProvider, TestWallet } = require('scrypt-ts');

const ARTIFACT_PATH = path.join(__dirname, 'artifacts/stake.json');
const STAKES_DIR = path.join(__dirname, 'stakes');

const args = parseArgs();
const TOPIC = args.topic;
const CLAIM = args.claim;
const STAKE_AMT = parseInt(args.stake || '1000');
const RESOLVER_PUB = args['resolver-pub'];
const RECLAIM_BLOCKS = parseInt(args['reclaim-blocks'] || '100');
const WALLET_PATH = args.wallet || path.join(__dirname, 'wallet.json');

if (!TOPIC || !CLAIM || !RESOLVER_PUB) {
  console.log('Usage: node assert.cjs --topic <topic> --claim <text> --resolver-pub <hex> [options]');
  console.log('  --stake <sats>          Stake amount (default: 1000)');
  console.log('  --reclaim-blocks <n>    Blocks until reclaim allowed (default: 100)');
  console.log('  --wallet <path>         Wallet file');
  process.exit(1);
}

async function main() {
  Stake.loadArtifact(JSON.parse(fs.readFileSync(ARTIFACT_PATH, 'utf8')));

  const wallet = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8'));
  const privKey = bsv.PrivateKey.fromWIF(wallet.wif);
  const pubKey = privKey.toPublicKey();
  const address = privKey.toAddress();

  const chainInfo = await httpGet('https://api.whatsonchain.com/v1/bsv/main/chain/info');
  const currentHeight = chainInfo.blocks;
  const reclaimBlock = currentHeight + RECLAIM_BLOCKS;

  console.log('📢 ASSERT1 — Publishing Assertion (covenant-staked)');
  console.log(`   Topic:    ${TOPIC}`);
  console.log(`   Claim:    ${CLAIM}`);
  console.log(`   Stake:    ${STAKE_AMT} sats (locked in covenant)`);
  console.log(`   Reclaim:  block ${reclaimBlock} (+${RECLAIM_BLOCKS})`);
  console.log(`   Signer:   ${address.toString()}`);
  console.log();

  // Sign the assertion
  const sigDER = signMessage(privKey,
    Buffer.from(pubKey.toHex(), 'hex'),
    Buffer.from(TOPIC, 'utf8'),
    Buffer.from(CLAIM, 'utf8')
  );

  // Build OP_RETURN for the assertion data
  const opReturn = buildOpReturn([
    'ASSERT1',
    Buffer.from([0x01]),
    Buffer.from(TOPIC, 'utf8'),
    Buffer.from(CLAIM, 'utf8'),
    Buffer.from(sigDER),
  ]);

  // Create stake covenant
  const stakerPkh = toByteString(bsv.Address.fromString(address.toString()).hashBuffer.toString('hex'));
  const stake = new Stake(
    PubKey(toByteString(pubKey.toHex())),
    PubKeyHash(stakerPkh),
    PubKey(toByteString(RESOLVER_PUB)),
    true, // isBacking = true (asserter backs their own claim)
    BigInt(reclaimBlock)
  );

  const provider = new DefaultProvider({ network: bsv.Networks.mainnet });
  const signer = new TestWallet(privKey, provider);
  await stake.connect(signer);

  // Deploy: sCrypt deploy creates the covenant UTXO
  // We need to add OP_RETURN as an additional output
  const deployTx = await stake.deploy(STAKE_AMT);
  
  // Now broadcast a second tx with the OP_RETURN referencing the stake
  // Actually, let's put OP_RETURN in the same deploy tx by using a custom method
  // For simplicity, the stake TXID IS the assertion — scanner reads both covenant + OP_RETURN

  // Save state
  if (!fs.existsSync(STAKES_DIR)) fs.mkdirSync(STAKES_DIR);
  const txid = deployTx.id;

  const state = {
    txid,
    type: 'ASSERT1',
    topic: TOPIC,
    claim: CLAIM,
    stake: STAKE_AMT,
    isBacking: true,
    stakerAddress: address.toString(),
    stakerPub: pubKey.toHex(),
    resolverPub: RESOLVER_PUB,
    reclaimBlock,
    deployedAt: new Date().toISOString(),
    blockHeight: currentHeight,
  };
  fs.writeFileSync(path.join(STAKES_DIR, `${txid.slice(0, 16)}.json`), JSON.stringify(state, null, 2));

  // Now broadcast the OP_RETURN as a separate tx linking to the stake
  const utxos = await httpGet(`https://api.whatsonchain.com/v1/bsv/main/address/${address.toString()}/unspent`);
  if (utxos && utxos.length > 0) {
    const opTx = new bsv.Transaction();
    let totalIn = 0;
    for (const utxo of utxos) {
      if (utxo.tx_hash === txid) continue; // skip the stake UTXO
      opTx.addInput(new bsv.Transaction.Input.PublicKeyHash({
        output: new bsv.Transaction.Output({
          script: bsv.Script.buildPublicKeyHashOut(address),
          satoshis: utxo.value,
        }),
        prevTxId: utxo.tx_hash,
        outputIndex: utxo.tx_pos,
        script: bsv.Script.empty(),
      }));
      totalIn += utxo.value;
      if (totalIn >= 500) break;
    }

    if (totalIn >= 500) {
      // Add OP_RETURN with stake txid reference
      const fullOpReturn = buildOpReturn([
        'ASSERT1',
        Buffer.from([0x01]),
        Buffer.from(txid, 'hex').reverse(), // stake txid reference
        Buffer.from(TOPIC, 'utf8'),
        Buffer.from(CLAIM, 'utf8'),
        Buffer.from(sigDER),
      ]);

      opTx.addOutput(new bsv.Transaction.Output({ script: fullOpReturn, satoshis: 0 }));
      const change = totalIn - 300;
      if (change > 0) {
        opTx.addOutput(new bsv.Transaction.Output({
          script: bsv.Script.buildPublicKeyHashOut(address),
          satoshis: change,
        }));
      }

      const sighashType = bsv.crypto.Signature.SIGHASH_ALL | bsv.crypto.Signature.SIGHASH_FORKID;
      for (let i = 0; i < opTx.inputs.length; i++) {
        const sig = bsv.Transaction.Sighash.sign(
          opTx, privKey, sighashType,
          i, opTx.inputs[i].output.script, new bsv.crypto.BN(opTx.inputs[i].output.satoshis)
        );
        const scriptSig = new bsv.Script();
        scriptSig.add(Buffer.concat([sig.toDER(), Buffer.from([sighashType & 0xff])]));
        scriptSig.add(pubKey.toBuffer());
        opTx.inputs[i].setScript(scriptSig);
      }

      const opTxid = await wocBroadcast(opTx.uncheckedSerialize());
      state.opReturnTxid = opTxid;
      fs.writeFileSync(path.join(STAKES_DIR, `${txid.slice(0, 16)}.json`), JSON.stringify(state, null, 2));
    }
  }

  console.log('═══════════════════════════════════════════════');
  console.log('   📢 Assertion published!');
  console.log(`   Stake TX: ${txid}`);
  if (state.opReturnTxid) console.log(`   Data TX:  ${state.opReturnTxid}`);
  console.log(`   Topic:    ${TOPIC}`);
  console.log(`   Claim:    ${CLAIM}`);
  console.log(`   Stake:    ${STAKE_AMT} sats (covenant-locked)`);
  console.log(`   Reclaim:  block ${reclaimBlock}`);
  console.log(`   https://whatsonchain.com/tx/${txid}`);
  console.log('═══════════════════════════════════════════════');
}

main().catch(err => { console.error('❌', err.message); process.exit(1); });
