#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { Stake } = require('./dist/src/contracts/stake');
const { bsv, toByteString, PubKeyHash, PubKey, DefaultProvider, TestWallet } = require('scrypt-ts');

const ARTIFACT_PATH = path.join(__dirname, 'artifacts/stake.json');
const STAKES_DIR = path.join(__dirname, 'stakes');

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i].startsWith('--')) args[process.argv[i].replace(/^--/, '')] = process.argv[++i];
}

const STAKE_AMT = parseInt(args.stake || '2000');
const IS_BACKING = args.side !== 'deny';
const RESOLVER_PUB = args['resolver-pub'];
const RECLAIM_BLOCKS = parseInt(args['reclaim-blocks'] || '100');
const WALLET_PATH = args.wallet || path.join(__dirname, 'wallet.json');
const ASSERT_TXID = args['assert-txid'] || '';
const TOPIC = args.topic || '';
const CLAIM = args.claim || '';
const REASON = args.reason || '';
const UTXO_TXID = args['utxo-txid']; // optionally specify which UTXO to use

if (!RESOLVER_PUB) {
  console.log('Usage: node deploy-stake.cjs --resolver-pub <hex> --side <back|deny> [options]');
  console.log('  --stake <sats>          Amount (default: 2000)');
  console.log('  --side <back|deny>      Which side (default: back)');
  console.log('  --assert-txid <txid>    Assertion being staked on');
  console.log('  --topic <text>          Topic (for new assertions)');
  console.log('  --claim <text>          Claim (for new assertions)');
  console.log('  --reason <text>         Denial reason');
  console.log('  --reclaim-blocks <n>    Blocks until reclaim (default: 100)');
  console.log('  --utxo-txid <txid>      Specific UTXO to use');
  console.log('  --wallet <path>         Wallet file');
  process.exit(1);
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { Accept: 'application/json' } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode === 404) return resolve(null);
        try { resolve(JSON.parse(d)); }
        catch { resolve(null); }
      });
    }).on('error', reject);
  });
}

function wocBroadcast(txhex) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ txhex });
    const req = https.request({
      hostname: 'api.whatsonchain.com',
      path: '/v1/bsv/main/tx/raw',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error(`Broadcast: ${d}`));
        resolve(d.replace(/"/g, '').trim());
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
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

  const type = ASSERT_TXID ? (IS_BACKING ? 'BACK1' : 'DENY1') : 'ASSERT1';

  console.log(`${IS_BACKING ? '👍' : '👎'} Deploying ${type} stake (covenant)`);
  console.log(`   Side:     ${IS_BACKING ? 'BACK' : 'DENY'}`);
  console.log(`   Stake:    ${STAKE_AMT} sats`);
  console.log(`   Reclaim:  block ${reclaimBlock} (+${RECLAIM_BLOCKS})`);
  console.log(`   Staker:   ${address.toString()}`);
  if (ASSERT_TXID) console.log(`   Assert:   ${ASSERT_TXID.slice(0, 16)}...`);
  if (TOPIC) console.log(`   Topic:    ${TOPIC}`);
  if (CLAIM) console.log(`   Claim:    ${CLAIM}`);
  console.log();

  const stakerPkh = toByteString(bsv.Address.fromString(address.toString()).hashBuffer.toString('hex'));
  const stake = new Stake(
    PubKey(toByteString(pubKey.toHex())),
    PubKeyHash(stakerPkh),
    PubKey(toByteString(RESOLVER_PUB)),
    IS_BACKING,
    BigInt(reclaimBlock)
  );

  // Get UTXOs
  const utxos = await httpGet(`https://api.whatsonchain.com/v1/bsv/main/address/${address.toString()}/unspent`);
  if (!utxos || utxos.length === 0) { console.error('❌ No UTXOs'); process.exit(1); }

  // Pick UTXO — prefer specific one if given, else largest
  let utxo;
  if (UTXO_TXID) {
    utxo = utxos.find(u => u.tx_hash === UTXO_TXID);
    if (!utxo) { console.error('❌ Specified UTXO not found'); process.exit(1); }
  } else {
    utxo = utxos.sort((a, b) => b.value - a.value)[0];
  }

  if (utxo.value < STAKE_AMT + 500) { console.error(`❌ UTXO too small: ${utxo.value}`); process.exit(1); }

  // Build tx manually
  const lockingScript = stake.lockingScript;
  const tx = new bsv.Transaction();

  tx.addInput(new bsv.Transaction.Input.PublicKeyHash({
    output: new bsv.Transaction.Output({
      script: bsv.Script.buildPublicKeyHashOut(address),
      satoshis: utxo.value,
    }),
    prevTxId: utxo.tx_hash,
    outputIndex: utxo.tx_pos,
    script: bsv.Script.empty(),
  }));

  // Output 0: Stake covenant
  tx.addOutput(new bsv.Transaction.Output({
    script: lockingScript,
    satoshis: STAKE_AMT,
  }));

  // Output 1: Change
  const fee = 500;
  const change = utxo.value - STAKE_AMT - fee;
  if (change > 0) {
    tx.addOutput(new bsv.Transaction.Output({
      script: bsv.Script.buildPublicKeyHashOut(address),
      satoshis: change,
    }));
  }

  // Sign
  const sighashType = bsv.crypto.Signature.SIGHASH_ALL | bsv.crypto.Signature.SIGHASH_FORKID;
  const sig = bsv.Transaction.Sighash.sign(
    tx, privKey, sighashType,
    0, tx.inputs[0].output.script, new bsv.crypto.BN(tx.inputs[0].output.satoshis)
  );
  const scriptSig = new bsv.Script();
  scriptSig.add(Buffer.concat([sig.toDER(), Buffer.from([sighashType & 0xff])]));
  scriptSig.add(pubKey.toBuffer());
  tx.inputs[0].setScript(scriptSig);

  const txhex = tx.uncheckedSerialize();
  console.log(`   TX size: ${txhex.length / 2} bytes`);
  console.log('   Broadcasting...');

  const txid = await wocBroadcast(txhex);

  // Save state
  if (!fs.existsSync(STAKES_DIR)) fs.mkdirSync(STAKES_DIR);
  const state = {
    txid,
    type,
    assertTxid: ASSERT_TXID || txid,
    topic: TOPIC,
    claim: CLAIM,
    reason: REASON,
    stake: STAKE_AMT,
    isBacking: IS_BACKING,
    stakerAddress: address.toString(),
    stakerPub: pubKey.toHex(),
    resolverPub: RESOLVER_PUB,
    reclaimBlock,
    deployedAt: new Date().toISOString(),
    blockHeight: currentHeight,
  };
  fs.writeFileSync(path.join(STAKES_DIR, `${txid.slice(0, 16)}.json`), JSON.stringify(state, null, 2));

  console.log();
  console.log('═══════════════════════════════════════════════');
  console.log(`   ${IS_BACKING ? '👍' : '👎'} ${type} stake deployed!`);
  console.log(`   TXID:    ${txid}`);
  console.log(`   Stake:   ${STAKE_AMT} sats (covenant-locked)`);
  console.log(`   Reclaim: block ${reclaimBlock}`);
  console.log(`   https://whatsonchain.com/tx/${txid}`);
  console.log('═══════════════════════════════════════════════');
}

main().catch(err => { console.error('❌', err.message); process.exit(1); });
