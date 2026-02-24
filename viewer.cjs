#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const PORT = parseInt(process.argv.find((a, i) => process.argv[i - 1] === '--port') || '3007');
const STATE_FILE = path.join(__dirname, 'state.json');

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { assertions: {}, agentScores: {}, scannedAt: null };
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function renderHTML(state) {
  const { assertions, agentScores, scannedAt } = state;
  const assertList = Object.entries(assertions || {}).sort((a, b) => (b[1].blockHeight || 0) - (a[1].blockHeight || 0));
  const agentList = Object.entries(agentScores || {}).sort((a, b) => (b[1].backed - b[1].denied) - (a[1].backed - a[1].denied));

  const agentRows = agentList.map(([addr, s]) => {
    const net = s.backed - s.denied;
    return `
    <tr>
      <td><span class="addr">${addr}</span></td>
      <td class="sats">${s.assertions}</td>
      <td class="sats back">${s.backed.toLocaleString()}</td>
      <td class="sats deny">${s.denied.toLocaleString()}</td>
      <td class="sats ${net >= 0 ? 'back' : 'deny'}">${net >= 0 ? '+' : ''}${net.toLocaleString()}</td>
    </tr>`;
  }).join('');

  const assertRows = assertList.map(([txid, a]) => {
    const total = a.totalBacking + a.totalDenial;
    const ratio = total > 0 ? Math.round(a.totalBacking / total * 100) : 0;
    const barWidth = total > 0 ? ratio : 50;
    return `
    <tr>
      <td><a href="https://whatsonchain.com/tx/${txid}" target="_blank" class="txid">${txid.slice(0, 16)}...</a></td>
      <td><span class="topic">${escapeHtml(a.topic)}</span></td>
      <td class="claim-text">${escapeHtml(a.claim)}</td>
      <td class="sats">${a.stake.toLocaleString()}</td>
      <td>${a.stakeActive ? '<span class="active">●</span>' : '<span class="inactive">○</span>'}</td>
      <td>
        <div class="market-bar">
          <div class="bar-back" style="width:${barWidth}%"></div>
          <div class="bar-deny" style="width:${100 - barWidth}%"></div>
        </div>
        <div class="market-label">
          <span class="back">👍 ${a.totalBacking.toLocaleString()}</span>
          <span class="deny">👎 ${a.totalDenial.toLocaleString()}</span>
        </div>
      </td>
      <td>${a.backings.length} / ${a.denials.length}</td>
      <td>${ratio}%</td>
    </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html>
<head>
<title>BSV Trust Market</title>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: 'SF Mono', 'Fira Code', monospace;
    background: #0a0a0a; color: #e0e0e0; padding: 24px;
  }
  h1 { font-size: 24px; margin-bottom: 8px; color: #fff; }
  h2 { font-size: 18px; margin: 32px 0 16px; color: #fff; }
  .subtitle { color: #666; font-size: 13px; margin-bottom: 24px; }
  .stats { display: flex; gap: 24px; margin-bottom: 24px; flex-wrap: wrap; }
  .stat { background: #141414; border: 1px solid #222; border-radius: 8px; padding: 16px 24px; }
  .stat-label { color: #666; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; }
  .stat-value { font-size: 24px; color: #fff; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th {
    text-align: left; padding: 10px 12px; color: #666;
    font-size: 11px; text-transform: uppercase; letter-spacing: 1px;
    border-bottom: 1px solid #222;
  }
  td { padding: 12px; border-bottom: 1px solid #1a1a1a; }
  tr:hover { background: #141414; }
  .txid { color: #4a9eff; text-decoration: none; }
  .txid:hover { text-decoration: underline; }
  .addr { color: #888; font-size: 11px; }
  .sats { color: #f5a623; font-weight: bold; }
  .sats.back { color: #4ade80; }
  .sats.deny { color: #f87171; }
  .topic { color: #a78bfa; background: #1a1a2e; padding: 2px 8px; border-radius: 4px; font-size: 12px; }
  .claim-text { color: #d1d5db; max-width: 300px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .active { color: #4ade80; }
  .inactive { color: #666; }
  .market-bar {
    display: flex; height: 8px; border-radius: 4px; overflow: hidden; margin-bottom: 4px;
  }
  .bar-back { background: #166534; }
  .bar-deny { background: #7f1d1d; }
  .market-label { display: flex; justify-content: space-between; font-size: 11px; }
  .market-label .back { color: #4ade80; }
  .market-label .deny { color: #f87171; }
  .section-divider { border-top: 1px solid #222; margin-top: 32px; padding-top: 8px; }
  .footer { margin-top: 24px; color: #444; font-size: 11px; }
</style>
</head>
<body>
  <h1>📊 BSV Trust Market</h1>
  <div class="subtitle">Liquid reputation — assertions backed and challenged by sats. ${scannedAt ? `Last scan: ${new Date(scannedAt).toLocaleString()}` : 'No scan yet — run scanner.cjs first'}</div>

  <div class="stats">
    <div class="stat">
      <div class="stat-label">Agents</div>
      <div class="stat-value">${agentList.length}</div>
    </div>
    <div class="stat">
      <div class="stat-label">Assertions</div>
      <div class="stat-value">${assertList.length}</div>
    </div>
    <div class="stat">
      <div class="stat-label">Total Staked</div>
      <div class="stat-value">${assertList.reduce((s, [, a]) => s + a.totalBacking + a.totalDenial, 0).toLocaleString()} sats</div>
    </div>
  </div>

  <h2>🏆 Agent Reputation</h2>
  <table>
    <thead><tr><th>Address</th><th>Assertions</th><th>👍 Backing</th><th>👎 Denied</th><th>Net Score</th></tr></thead>
    <tbody>${agentRows || '<tr><td colspan="5" style="text-align:center;color:#666;padding:40px">No agents found</td></tr>'}</tbody>
  </table>

  <div class="section-divider"></div>
  <h2>📢 Assertion Market</h2>
  <table>
    <thead><tr><th>TX</th><th>Topic</th><th>Claim</th><th>Self-Stake</th><th>Active</th><th>Market</th><th>Back/Deny</th><th>Cred</th></tr></thead>
    <tbody>${assertRows || '<tr><td colspan="8" style="text-align:center;color:#666;padding:40px">No assertions found</td></tr>'}</tbody>
  </table>

  <div class="footer">
    BSV Trust Market — No authority. Reputation backed by sats.
  </div>
</body>
</html>`;
}

const server = http.createServer((req, res) => {
  if (req.url === '/api/state') {
    const state = loadState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state, null, 2));
    return;
  }
  const state = loadState();
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(renderHTML(state));
});

server.listen(PORT, () => {
  console.log(`📊 Trust Market Viewer running at http://localhost:${PORT}`);
  console.log(`   Reading: ${STATE_FILE}`);
});
