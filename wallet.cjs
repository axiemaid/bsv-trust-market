#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { bsv } = require('scrypt-ts');

const cmd = process.argv[2];
const WALLET_PATH = process.env.WALLET_PATH || path.join(__dirname, 'wallet.json');

if (cmd === 'create') {
  if (fs.existsSync(WALLET_PATH)) {
    console.log('Wallet already exists:', WALLET_PATH);
    process.exit(1);
  }
  const key = new bsv.PrivateKey();
  const wallet = {
    wif: key.toWIF(),
    address: key.toAddress().toString(),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(WALLET_PATH, JSON.stringify(wallet, null, 2));
  console.log('Wallet created:', wallet.address);
} else if (cmd === 'info') {
  const wallet = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8'));
  console.log('Address:', wallet.address);
  console.log('WIF:', wallet.wif);
} else if (cmd === 'address') {
  const wallet = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8'));
  console.log(wallet.address);
} else {
  console.log('Usage: node wallet.cjs <create|info|address>');
}
