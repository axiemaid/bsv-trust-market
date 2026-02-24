#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { Stake } = require('./dist/src/contracts/stake');
const { parseArgs, httpGet, bsv } = require('./lib.cjs');
const { toByteString, PubKeyHash, PubKey, DefaultProvider, TestWallet } = require('scrypt-ts');

const ARTIFACT_PATH = path.join(__dirname, 'artifacts/stake.json');
const STAKES_DIR = path.join(__dirname, 'stakes');

const args = parseArgs();
const ASSERT_TXID = args.txid;
const REASON = args.reason || '';
const STAKE_AMT = parseInt(args.stake || '1000');
const RESOLVER_PUB = args['resolver-pub'];
const RECLAIM_BLOCKS = parseInt(args['reclaim-blocks'] || '100');
const WALLET_PATH = args.wallet || path.join(__dirname, 'wallet.json');

if (!ASSERT_TXID || !RESOLVER_PUB) {
  console.log('Usage: node deny.cjs --txid <assert-txid> --resolver-pub <hex> [options]');
  console.log('  --reason <text>         Reason for denial');
  console.log('  --stake <sats>          Stake amount (default: 1000)');
  console.log('  --reclaim-blocks <n>    Blocks until reclaim (default: 100)');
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
  const reclaimBlock = chainInfo.blocks + RECLAIM_BLOCKS;

  console.log('👎 DENY1 — Challenging Assertion (covenant-staked)');
  console.log(`   Assert:   ${ASSERT_TXID.slice(0, 16)}...`);
  console.log(`   Reason:   ${REASON || '(none)'}`);
  console.log(`   Stake:    ${STAKE_AMT} sats`);
  console.log(`   Denier:   ${address.toString()}`);
  console.log();

  const stakerPkh = toByteString(bsv.Address.fromString(address.toString()).hashBuffer.toString('hex'));
  const stake = new Stake(
    PubKey(toByteString(pubKey.toHex())),
    PubKeyHash(stakerPkh),
    PubKey(toByteString(RESOLVER_PUB)),
    false, // isBacking = false (denier)
    BigInt(reclaimBlock)
  );

  const provider = new DefaultProvider({ network: bsv.Networks.mainnet });
  const signer = new TestWallet(privKey, provider);
  await stake.connect(signer);

  const deployTx = await stake.deploy(STAKE_AMT);
  const txid = deployTx.id;

  if (!fs.existsSync(STAKES_DIR)) fs.mkdirSync(STAKES_DIR);
  const state = {
    txid,
    type: 'DENY1',
    assertTxid: ASSERT_TXID,
    reason: REASON,
    stake: STAKE_AMT,
    isBacking: false,
    stakerAddress: address.toString(),
    stakerPub: pubKey.toHex(),
    resolverPub: RESOLVER_PUB,
    reclaimBlock,
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(STAKES_DIR, `${txid.slice(0, 16)}.json`), JSON.stringify(state, null, 2));

  console.log('═══════════════════════════════════════════════');
  console.log('   👎 Denial published!');
  console.log(`   Stake TX: ${txid}`);
  console.log(`   Denying:  ${ASSERT_TXID.slice(0, 16)}...`);
  console.log(`   Reason:   ${REASON || '(none)'}`);
  console.log(`   Stake:    ${STAKE_AMT} sats (covenant-locked)`);
  console.log(`   https://whatsonchain.com/tx/${txid}`);
  console.log('═══════════════════════════════════════════════');
}

main().catch(err => { console.error('❌', err.message); process.exit(1); });
