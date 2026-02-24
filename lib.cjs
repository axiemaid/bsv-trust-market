#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const https = require('https');
const { bsv } = require('scrypt-ts');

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

function parseArgs() {
  const args = {};
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i].startsWith('--')) {
      const key = process.argv[i].replace(/^--/, '');
      args[key] = process.argv[++i];
    }
  }
  return args;
}

function signMessage(privKey, ...buffers) {
  const msgBuf = Buffer.concat(buffers);
  const msgHash = crypto.createHash('sha256').update(msgBuf).digest();
  const ecSig = bsv.crypto.ECDSA.sign(msgHash, privKey);
  return ecSig.toDER();
}

function verifyMessage(pubKey, sigDER, ...buffers) {
  const msgBuf = Buffer.concat(buffers);
  const msgHash = crypto.createHash('sha256').update(msgBuf).digest();
  const ecSig = bsv.crypto.Signature.fromDER(sigDER);
  const ecdsa = new bsv.crypto.ECDSA();
  ecdsa.hashbuf = msgHash;
  ecdsa.sig = ecSig;
  ecdsa.pubkey = pubKey;
  ecdsa.verify();
  return ecdsa.verified;
}

function buildStakeTx(privKey, opReturnScript, stakeSats) {
  const pubKey = privKey.toPublicKey();
  const address = privKey.toAddress();

  return httpGet(`https://api.whatsonchain.com/v1/bsv/main/address/${address.toString()}/unspent`)
    .then(utxos => {
      if (!utxos || utxos.length === 0) throw new Error(`No UTXOs at ${address}`);

      const tx = new bsv.Transaction();
      let totalIn = 0;

      for (const utxo of utxos) {
        tx.addInput(new bsv.Transaction.Input.PublicKeyHash({
          output: new bsv.Transaction.Output({
            script: bsv.Script.buildPublicKeyHashOut(address),
            satoshis: utxo.value,
          }),
          prevTxId: utxo.tx_hash,
          outputIndex: utxo.tx_pos,
          script: bsv.Script.empty(),
        }));
        totalIn += utxo.value;
        if (totalIn >= stakeSats + 1000) break;
      }

      if (totalIn < stakeSats + 500) throw new Error(`Insufficient funds: have ${totalIn}, need ${stakeSats + 500}`);

      // Output 0: OP_RETURN
      tx.addOutput(new bsv.Transaction.Output({ script: opReturnScript, satoshis: 0 }));

      // Output 1: Stake (to own address)
      tx.addOutput(new bsv.Transaction.Output({
        script: bsv.Script.buildPublicKeyHashOut(address),
        satoshis: stakeSats,
      }));

      // Output 2: Change
      const fee = 500;
      const change = totalIn - stakeSats - fee;
      if (change > 0) {
        tx.addOutput(new bsv.Transaction.Output({
          script: bsv.Script.buildPublicKeyHashOut(address),
          satoshis: change,
        }));
      }

      // Sign
      const sighashType = bsv.crypto.Signature.SIGHASH_ALL | bsv.crypto.Signature.SIGHASH_FORKID;
      for (let i = 0; i < tx.inputs.length; i++) {
        const sig = bsv.Transaction.Sighash.sign(
          tx, privKey, sighashType,
          i, tx.inputs[i].output.script, new bsv.crypto.BN(tx.inputs[i].output.satoshis)
        );
        const scriptSig = new bsv.Script();
        scriptSig.add(Buffer.concat([sig.toDER(), Buffer.from([sighashType & 0xff])]));
        scriptSig.add(pubKey.toBuffer());
        tx.inputs[i].setScript(scriptSig);
      }

      return tx;
    });
}

function buildOpReturn(parts) {
  const script = new bsv.Script();
  script.add(bsv.Opcode.OP_FALSE);
  script.add(bsv.Opcode.OP_RETURN);
  for (const part of parts) {
    script.add(Buffer.isBuffer(part) ? part : Buffer.from(part, 'utf8'));
  }
  return script;
}

module.exports = { httpGet, wocBroadcast, parseArgs, signMessage, verifyMessage, buildStakeTx, buildOpReturn, bsv };
