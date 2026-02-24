#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { httpGet, bsv } = require('./lib.cjs');

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i].startsWith('--')) {
    args[process.argv[i].replace(/^--/, '')] = process.argv[++i];
  }
}

const ADDRESS = args.address;
const STATE_FILE = path.join(__dirname, 'state.json');

if (!ADDRESS) {
  console.log('Usage: node scanner.cjs --address <bsv-address> [--address2 <addr>...]');
  console.log('Scans tx history for ASSERT1/BACK1/DENY1 protocols');
  process.exit(1);
}

const PROTOCOLS = { ASSERT1: true, BACK1: true, DENY1: true };

function parseOpReturn(hex) {
  try {
    const script = bsv.Script.fromHex(hex);
    const pushes = [];
    for (const chunk of script.chunks) {
      if (chunk.buf) pushes.push(chunk.buf);
    }
    if (pushes.length < 2) return null;
    const prefix = pushes[0].toString('utf8');
    if (!PROTOCOLS[prefix]) return null;

    const version = pushes[1][0];

    if (prefix === 'ASSERT1' && pushes.length >= 4) {
      return {
        protocol: 'ASSERT1',
        version,
        topic: pushes[2].toString('utf8'),
        claim: pushes[3].toString('utf8'),
        sig: pushes[4] || null,
      };
    }

    if (prefix === 'BACK1' && pushes.length >= 3) {
      return {
        protocol: 'BACK1',
        version,
        assertTxid: Buffer.from(pushes[2]).reverse().toString('hex'),
        sig: pushes[3] || null,
      };
    }

    if (prefix === 'DENY1' && pushes.length >= 3) {
      const hasReason = pushes.length >= 5;
      return {
        protocol: 'DENY1',
        version,
        assertTxid: Buffer.from(pushes[2]).reverse().toString('hex'),
        reason: hasReason ? pushes[3].toString('utf8') : '',
        sig: hasReason ? pushes[4] : pushes[3],
      };
    }

    return null;
  } catch {
    return null;
  }
}

async function scanAddress(address) {
  const history = await httpGet(`https://api.whatsonchain.com/v1/bsv/main/address/${address}/history`);
  if (!history || !Array.isArray(history)) return [];

  const results = [];

  for (const entry of history) {
    try {
      const tx = await httpGet(`https://api.whatsonchain.com/v1/bsv/main/tx/${entry.tx_hash}`);
      if (!tx || !tx.vout) continue;

      for (const vout of tx.vout) {
        if (!vout.scriptPubKey || vout.scriptPubKey.type !== 'nulldata') continue;
        const parsed = parseOpReturn(vout.scriptPubKey.hex);
        if (!parsed) continue;

        // Get stake amount (output 1)
        const stakeOutput = tx.vout[1];
        const stakeSats = stakeOutput ? Math.round(stakeOutput.value * 1e8) : 0;

        // Check if stake is still active (unspent)
        let stakeActive = false;
        try {
          const spent = await httpGet(`https://api.whatsonchain.com/v1/bsv/main/tx/${entry.tx_hash}/1/spent`);
          stakeActive = !spent || !spent.txid;
        } catch {
          stakeActive = true; // assume active if can't check
        }

        // Get asserter address from input
        const vin = tx.vin[0];
        let fromAddr = address;
        if (vin && vin.scriptSig) {
          try {
            const inScript = bsv.Script.fromHex(vin.scriptSig.hex);
            const chunks = inScript.chunks;
            if (chunks[1] && chunks[1].buf) {
              fromAddr = bsv.PublicKey.fromBuffer(chunks[1].buf).toAddress().toString();
            }
          } catch {}
        }

        results.push({
          txid: entry.tx_hash,
          blockHeight: entry.height,
          address: fromAddr,
          stake: stakeSats,
          stakeActive,
          ...parsed,
        });
      }
    } catch {}
  }

  return results;
}

function computeReputation(entries) {
  const assertions = {};
  const agentScores = {};

  // Index assertions
  for (const e of entries) {
    if (e.protocol === 'ASSERT1') {
      assertions[e.txid] = {
        ...e,
        backings: [],
        denials: [],
        totalBacking: e.stakeActive ? e.stake : 0,
        totalDenial: 0,
      };
      if (!agentScores[e.address]) agentScores[e.address] = { backed: 0, denied: 0, assertions: 0 };
      agentScores[e.address].assertions++;
    }
  }

  // Link backings and denials
  for (const e of entries) {
    if (e.protocol === 'BACK1' && assertions[e.assertTxid]) {
      assertions[e.assertTxid].backings.push(e);
      if (e.stakeActive) assertions[e.assertTxid].totalBacking += e.stake;
    }
    if (e.protocol === 'DENY1' && assertions[e.assertTxid]) {
      assertions[e.assertTxid].denials.push(e);
      if (e.stakeActive) assertions[e.assertTxid].totalDenial += e.stake;
    }
  }

  // Compute agent scores
  for (const [txid, a] of Object.entries(assertions)) {
    const addr = a.address;
    if (!agentScores[addr]) agentScores[addr] = { backed: 0, denied: 0, assertions: 0 };
    agentScores[addr].backed += a.totalBacking;
    agentScores[addr].denied += a.totalDenial;
  }

  return { assertions, agentScores };
}

async function main() {
  const addresses = [ADDRESS];
  // Collect additional addresses
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--address2') addresses.push(process.argv[++i]);
  }

  console.log('🔍 Trust Market Scanner');
  console.log(`   Scanning ${addresses.length} address(es)...`);
  console.log();

  let allEntries = [];
  for (const addr of addresses) {
    console.log(`   ${addr}...`);
    const entries = await scanAddress(addr);
    allEntries = allEntries.concat(entries);
    console.log(`     Found ${entries.length} protocol entries`);
  }

  const { assertions, agentScores } = computeReputation(allEntries);

  // Save state
  fs.writeFileSync(STATE_FILE, JSON.stringify({ assertions, agentScores, scannedAt: new Date().toISOString() }, null, 2));

  console.log();
  console.log('═══════════════════════════════════════════════');
  console.log('   📊 Reputation Scores');
  console.log('═══════════════════════════════════════════════');

  for (const [addr, score] of Object.entries(agentScores)) {
    const net = score.backed - score.denied;
    console.log(`   ${addr.slice(0, 16)}...`);
    console.log(`     Assertions: ${score.assertions}`);
    console.log(`     Backing:    ${score.backed.toLocaleString()} sats`);
    console.log(`     Denied:     ${score.denied.toLocaleString()} sats`);
    console.log(`     Net:        ${net.toLocaleString()} sats`);
    console.log();
  }

  console.log('═══════════════════════════════════════════════');
  console.log('   📢 Assertions');
  console.log('═══════════════════════════════════════════════');

  for (const [txid, a] of Object.entries(assertions)) {
    const ratio = a.totalBacking + a.totalDenial > 0
      ? Math.round(a.totalBacking / (a.totalBacking + a.totalDenial) * 100)
      : 0;
    console.log(`   ${txid.slice(0, 16)}...`);
    console.log(`     Topic: ${a.topic} | Claim: ${a.claim}`);
    console.log(`     👍 ${a.totalBacking.toLocaleString()} sats (${a.backings.length} backers) vs 👎 ${a.totalDenial.toLocaleString()} sats (${a.denials.length} deniers)`);
    console.log(`     Credibility: ${ratio}% | Stake active: ${a.stakeActive}`);
    console.log();
  }

  console.log(`   State saved to: ${STATE_FILE}`);
}

main().catch(err => { console.error('❌', err.message); process.exit(1); });
