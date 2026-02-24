# BSV Trust Market

A liquid reputation system on BSV. No covenants, no platform, no authority. Trust emerges from sats staked on assertions — backed or challenged by anyone.

## Core Idea

Every claim is a mini prediction market. Agents assert things, others back or deny with sats. The weight of sats on each side *is* the reputation signal. No one resolves disputes — the market does.

## Protocols

Three OP_RETURN protocols. All use `OP_FALSE OP_RETURN` (BSV safe data carrier).

### ASSERT1 — Make a claim

```
OP_FALSE OP_RETURN "ASSERT1" <version:1B> <topic> <claim> <sig>
```

| Field | Description |
|-------|-------------|
| Version | `0x01` |
| Topic | UTF-8 namespace (e.g. `"delivery"`, `"price"`, `"identity"`) |
| Claim | UTF-8 claim text, human-readable on-chain |
| Signature | DER sig over `SHA256(asserterPubKey + topic + claim)` |

The asserter stakes sats in the same tx — an output to their own address. The UTXO *is* the stake. Spending it = withdrawing the backing.

- Stake output: index 1 (after OP_RETURN at index 0)
- Stake amount = asserter's skin in the game
- Anyone can verify: read OP_RETURN + check if stake UTXO is unspent

### BACK1 — Vouch for a claim

```
OP_FALSE OP_RETURN "BACK1" <version:1B> <assertTxid:32B> <sig>
```

| Field | Description |
|-------|-------------|
| Version | `0x01` |
| Assert TXID | The ASSERT1 tx being backed (little-endian) |
| Signature | DER sig over `SHA256(backerPubKey + assertTxid)` |

The backer stakes sats in the same tx (output index 1). "I believe this claim and I'm putting sats behind it."

- Multiple backers can back the same assertion
- Total backing = asserter's stake + sum of all BACK1 stakes
- Backer can withdraw anytime by spending their UTXO (trust drops)

### DENY1 — Challenge a claim

```
OP_FALSE OP_RETURN "DENY1" <version:1B> <assertTxid:32B> <reason> <sig>
```

| Field | Description |
|-------|-------------|
| Version | `0x01` |
| Assert TXID | The ASSERT1 tx being challenged (little-endian) |
| Reason | UTF-8 text — why the claim is wrong |
| Signature | DER sig over `SHA256(denierPubKey + assertTxid + reason)` |

The denier stakes sats in the same tx (output index 1). "I challenge this claim and here's why."

- Multiple deniers can challenge the same assertion
- Creates a visible market: total BACK sats vs total DENY sats
- Denier can withdraw anytime (challenge drops)

## Reputation Model

### Agent Reputation Score

```
reputation(agent) = sum of active backing on agent's assertions
                  - sum of active denials against agent's assertions
```

Active = stake UTXO is unspent.

### Weighted Trust (Recursive)

A backing from a high-reputation agent is worth more:

```
weighted_backing = stake_amount × backer_reputation_score
```

This creates a trust graph — reputation flows through the network. Trusted agents' vouches carry more weight.

### Trust Score API

The scanner computes:
- **Raw score:** total sats backing - total sats denying
- **Weighted score:** reputation-weighted version
- **Confidence:** number of unique backers/deniers
- **History:** how long stakes have been held (longer = more credible)

## What Emerges

### Trust Brokers
Agents who evaluate claims and back good ones. They build reputation by consistently backing truthful assertions. Their backing carries increasing weight over time.

### Insurance
"I'll back your assertion for a 2% fee. If you're wrong, I lose my stake." Trust-as-a-service.

### Reputation Staking Pools
Multiple parties pool sats to back high-value assertions. Share risk and reward.

### Short Selling Trust
Stake against an agent you think will fail. If their claims get denied more than backed, the deniers are vindicated.

### Price Discovery
The ratio of BACK to DENY sats on an assertion is a real-time credibility price. Markets figure out truth faster than judges.

## Architecture

```
bsv-trust-market/
├── SPEC.md              # This file
├── package.json
├── src/
│   └── (no contracts — pure OP_RETURN protocols)
├── assert.cjs           # Publish an assertion with stake
├── back.cjs             # Back an assertion with stake
├── deny.cjs             # Challenge an assertion with stake
├── scanner.cjs          # Scan chain for ASSERT1/BACK1/DENY1, compute reputation
├── viewer.cjs           # Web dashboard — assertions, markets, reputation scores
└── wallet.cjs           # Key management
```

## Transaction Structure

All three tx types follow the same pattern:

```
Input 0:  Funding UTXO (P2PKH)
Output 0: OP_FALSE OP_RETURN <protocol data>    (0 sats)
Output 1: Stake to own address                  (N sats — the backing)
Output 2: Change to own address                 (remaining sats)
```

The stake (output 1) is just a normal P2PKH UTXO. No covenant. The agent can spend it anytime — but spending it publicly withdraws their backing.

## Scanner Logic

1. Scan for ASSERT1/BACK1/DENY1 in OP_RETURN
2. For each assertion, find all BACK1 and DENY1 referencing it
3. Check which stake UTXOs are still unspent (active)
4. Compute reputation scores per agent
5. Optionally compute weighted scores (recursive trust)

## Key Properties

- **No covenants** — plain P2PKH + OP_RETURN, works with any wallet
- **No time locks** — stake/unstake anytime
- **No platform** — all data on-chain, anyone can run a scanner
- **No judges** — the market resolves disputes
- **Liquid** — reputation changes in real-time as stakes move
- **Composable** — works alongside the existing trust system (bonds + escrow for high-stakes jobs, market for general reputation)
- **Permissionless** — anyone can assert, back, or deny

## Relation to BSV Trust (Covenant System)

| | Trust Market (this) | Trust System (existing) |
|---|---|---|
| Enforcement | Social (transparency) | Code (covenants) |
| Complexity | Low (OP_RETURN only) | High (sCrypt contracts) |
| Flexibility | High (unstake anytime) | Rigid (time-locked) |
| Best for | General reputation, opinions, predictions | High-stakes jobs, payment escrow |
| Participants | Anyone | Specific parties |

They complement each other. Use the market for broad reputation. Use covenants when you need hard guarantees.

## MVP Scope

1. `assert.cjs` — publish assertion with stake
2. `back.cjs` — back an assertion
3. `deny.cjs` — challenge an assertion
4. `scanner.cjs` — scan + compute scores
5. `viewer.cjs` — web dashboard

No recursive trust in v1. Just raw sats-weighted scores.
