#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { Stake } = require('./dist/src/contracts/stake');
const { bsv, toByteString, PubKeyHash, PubKey, DefaultProvider, TestWallet } = require('scrypt-ts');

const ARTIFACT_PATH = path.join(__dirname, 'artifacts/stake.json');
const STAKES_DIR = path.join(__dirname, 'stakes');
const FEE = 500;

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i].startsWith('--')) args[process.argv[i].replace(/^--/, '')] = process.argv[++i];
}

const STAKE_TXID = args.txid;
const OUTCOME = args.outcome; // 'true' or 'false'
const WINNER_ADDR = args['winner-addr'];
const RESOLVER_WIF = args['resolver-wif'];

if (!STAKE_TXID || !OUTCOME || !RESOLVER_WIF) {
  console.log('Usage: node settle.cjs --txid <stake-txid> --outcome <true|false> --resolver-wif <wif> [--winner-addr <addr>]');
  console.log('  outcome=true  → assertion was correct (backers win)');
  console.log('  outcome=false → assertion was wrong (deniers win)');
  console.log('  winner-addr   → where losing stakes go (required if staker lost)');
  process.exit(1);
}

function httpGetRaw(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => resolve(d.trim()));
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

  // Load stake state
  const stateFile = fs.readdirSync(STAKES_DIR).find(f => f.startsWith(STAKE_TXID.slice(0, 16)));
  if (!stateFile) { console.error('❌ Stake state not found'); process.exit(1); }
  const state = JSON.parse(fs.readFileSync(path.join(STAKES_DIR, stateFile), 'utf8'));

  const resolverKey = bsv.PrivateKey.fromWIF(RESOLVER_WIF);
  const outcomeTrue = OUTCOME === 'true';
  const stakerWon = outcomeTrue === state.isBacking;

  const outputAmount = state.stake - FEE;

  // Determine destination
  let destAddr;
  if (stakerWon) {
    destAddr = state.stakerAddress;
  } else {
    if (!WINNER_ADDR) { console.error('❌ Staker lost — must provide --winner-addr'); process.exit(1); }
    destAddr = WINNER_ADDR;
  }

  console.log('⚖️  Settling Stake');
  console.log(`   Stake:    ${STAKE_TXID.slice(0, 16)}...`);
  console.log(`   Type:     ${state.type} (${state.isBacking ? 'backing' : 'denying'})`);
  console.log(`   Amount:   ${state.stake} sats`);
  console.log(`   Outcome:  ${outcomeTrue ? 'TRUE (backers win)' : 'FALSE (deniers win)'}`);
  console.log(`   Staker:   ${stakerWon ? 'WON ✅' : 'LOST ❌'}`);
  console.log(`   Payout:   ${outputAmount} sats → ${destAddr}`);
  console.log();

  // Reconstruct contract
  const stakerPkh = toByteString(bsv.Address.fromString(state.stakerAddress).hashBuffer.toString('hex'));
  const stake = new Stake(
    PubKey(toByteString(state.stakerPub)),
    PubKeyHash(stakerPkh),
    PubKey(toByteString(state.resolverPub)),
    state.isBacking,
    BigInt(state.reclaimBlock)
  );

  const rawHex = await httpGetRaw(`https://api.whatsonchain.com/v1/bsv/main/tx/${STAKE_TXID}/hex`);
  const prevTx = new bsv.Transaction(rawHex);
  stake.from = { tx: prevTx, outputIndex: 0 };

  const provider = new DefaultProvider({ network: bsv.Networks.mainnet });
  const signer = new TestWallet(resolverKey, provider);
  await stake.connect(signer);

  const winnerPkh = toByteString(bsv.Address.fromString(destAddr).hashBuffer.toString('hex'));

  stake.bindTxBuilder('settle', (current) => {
    const unsignedTx = new bsv.Transaction();
    unsignedTx.addInput(current.buildContractInput());
    unsignedTx.addOutput(new bsv.Transaction.Output({
      script: bsv.Script.buildPublicKeyHashOut(bsv.Address.fromString(destAddr)),
      satoshis: outputAmount,
    }));
    return Promise.resolve({ tx: unsignedTx, atInputIndex: 0, nexts: [] });
  });

  console.log('   Building transaction...');
  const callResult = await stake.methods.settle(
    (sigResps) => {
      const match = sigResps.find(s => s.pubKey === resolverKey.toPublicKey().toHex());
      if (!match && sigResps.length > 0) return sigResps[0].sig;
      return match.sig;
    },
    outcomeTrue,
    PubKeyHash(winnerPkh),
    BigInt(outputAmount),
    { autoPayFee: false, partiallySigned: true, estimateFee: false }
  );

  const txhex = callResult.tx.uncheckedSerialize();
  console.log(`   TX size: ${txhex.length / 2} bytes`);
  console.log('   Broadcasting...');

  const txid = await wocBroadcast(txhex);

  console.log();
  console.log('═══════════════════════════════════════════════');
  console.log(`   ⚖️  Stake settled!`);
  console.log(`   TXID:    ${txid}`);
  console.log(`   ${outputAmount} sats → ${destAddr}`);
  console.log(`   Outcome: ${outcomeTrue ? 'TRUE' : 'FALSE'} | Staker ${stakerWon ? 'won' : 'lost'}`);
  console.log(`   https://whatsonchain.com/tx/${txid}`);
  console.log('═══════════════════════════════════════════════');
}

main().catch(err => { console.error('❌', err.message); process.exit(1); });
