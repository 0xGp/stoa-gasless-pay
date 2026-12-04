# stoa-gasless-pay

Buy one call of a paid **Stoa agent service** on **Robinhood Chain** and pay for it in **USDG** with a
single off-chain signature (**x402 + EIP-3009**), so the wallet that pays never needs ETH for gas.

Built for the Nomad x Stoa bounty
["Pay a Stoa agent service gaslessly with USDG"](https://www.thenomad.website/bounties/pay-a-stoa-agent-service-gaslessly-with--8whb).
Docs followed: <https://stoadex.com/docs/agent-services>.

## What it does

1. Calls a Stoa service with no payment and gets **HTTP 402** with an x402 payment requirement.
2. Verifies the USDG contract and the EIP-712 domain **on-chain** (`DOMAIN_SEPARATOR`) before signing.
3. Signs a USDG `TransferWithAuthorization` (EIP-712 typed data) with the payer key.
4. A relayer submits `USDG.transferWithAuthorization(...)` on-chain and pays the gas. This is the payment transaction.
5. Calls the service again with the `X-Stoa-Pay` header and prints the result.

Every step is logged. If a step fails, the error and (if there is one) the tx hash are printed and saved to `runs/`.

## x402 + EIP-3009 in plain words

- **x402**: a server answers `402 Payment Required` and says *what it wants*: pay `maxAmountRequired`
  of `asset` to `payTo` on `network`. The client pays and retries the request with proof of payment.
- **EIP-3009** (`transferWithAuthorization`): USDG lets a holder sign a message that says "pay X to Y, valid until T,
  one-time id N". It is **not** a transaction. *Anyone* may put that signed message on-chain, and that sender pays
  the gas. The token checks the signature and moves the USDG from the signer.
- **Stoa's twist**: the one-time id (`nonce`) is derived by Stoa from the service and this payment. The `X-Stoa-Pay`
  header (`stoa3009:<service>:<payment id>:<block>:<payer>`) lets Stoa find USDG's `AuthorizationUsed(payer, nonce)`
  event and a USDG transfer to the seller in that transaction. One payment buys one call.

So there are two roles: the **payer** (holds USDG, only signs, needs 0 ETH) and the **relayer** (holds a few cents
of ETH, submits). Stoa never submits the transaction and never holds funds.

## Facts (verified live, 4 Dec 2026)

| | |
|---|---|
| Chain | Robinhood Chain mainnet, chain id **4663**, ETH gas ([docs](https://docs.robinhood.com/chain/connecting/)) |
| RPC | `https://rpc.mainnet.chain.robinhood.com` (public, rate limited) |
| Explorer | <https://robinhoodchain.blockscout.com> |
| USDG | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, 6 decimals (an upgradeable proxy) |
| EIP-712 domain | `name: "Global Dollar"`, `version: "1"`, `chainId: 4663`, `verifyingContract: USDG` |
| Default service | Stoa trade brief (example), id `ed1bd215`, **0.01 USDG** per call, seller `0x198c5C93259BEacd55862B8bEA0474a78441f995` |

The contract has no readable `version()`, so the script hashes the domain locally with version `"1"` and checks it equals the
on-chain `DOMAIN_SEPARATOR` (`0x7a3d7400…2036`). It also simulates the transfer with `eth_call`: with a correct
domain an unfunded payer reverts with `InsufficientFunds()` (the signature was accepted); with a wrong version it
reverts with `InvalidSignature()`.

## Setup

Needs Node 22+.

```bash
npm install
cp .env.example .env     # then edit .env for a real run (not needed for --dry-run)
```

`.env`:

- `PRIVATE_KEY`: the **payer** burner wallet (holds the USDG, needs no ETH).
- `RELAYER_PRIVATE_KEY`: a second wallet with a little ETH on Robinhood Chain for gas. If you leave it empty, the payer
  submits itself, which works but is then *not* gasless.
- `RPC_URL`, `SERVICE_URL`, `MAX_PRICE_USDG`: optional overrides (see `.env.example`).

Use throwaway wallets, never your main one. `.env` is git-ignored; no keys are in this repo.

### Funding (real run)

- Payer: **~1 USDG** on Robinhood Chain (the call costs 0.01 USDG). Get USDG by bridging USDC with
  [Across](https://www.across.to/blog/bridge-to-robinhood-chain-with-across) (arrives as USDG), by bridging with
  [Stargate/LayerZero, Relay, LiFi or the canonical bridge](https://docs.robinhood.com/chain/bridging/), or by swapping ETH for USDG on a
  Robinhood Chain DEX. Check the token address is the USDG address above.
- Relayer: **~0.0005 ETH** on Robinhood Chain. Gas price is ~0.02 gwei, so one transfer costs a fraction of a cent.

## Run

```bash
npm run dry-run          # = node src/pay.mjs --dry-run   (default mode, nothing is broadcast)
npm run verify-domain    # only check the EIP-712 domain against the contract
node src/pay.mjs --send  # REAL payment of 0.01 USDG. Cannot be reversed.
```

`--dry-run` uses random throwaway keys, fetches the real 402, parses it, builds and signs the typed data, and
simulates the on-chain call. It sends nothing and costs nothing.

## Sample output (dry run)

```
Stoa gasless pay | mode: dry-run (nothing is broadcast)

[1] Check Robinhood Chain + USDG contract, verify the EIP-712 domain on-chain
    ✔ RPC https://rpc.mainnet.chain.robinhood.com -> chain id 4663
    ✔ USDG 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168: name()="Global Dollar" symbol()="USDG" decimals()=6
    on-chain DOMAIN_SEPARATOR : 0x7a3d7400b27830f4f91c2c16a082486d67c1befecaec2f53b33f1f35d5b62036
    local hash (version "1")  : 0x7a3d7400b27830f4f91c2c16a082486d67c1befecaec2f53b33f1f35d5b62036
    ✔ domain {name:"Global Dollar", version:"1", chainId:4663, verifyingContract:USDG} matches DOMAIN_SEPARATOR

[2] Load wallets
    ! dry-run: using throwaway random keys (never saved, hold nothing)
    ✔ payer   (signs, holds USDG): 0x51C8784A5d6Cf63e50Ce4583E619f1df5d711609
    ✔ relayer (submits, pays gas): 0x551853126E41397dB5612967bdfAbf57aC6fa8aA

[3] Call the Stoa service without payment -> expect HTTP 402
    GET https://stoadex.com/api/v1/services/example/brief?token=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
    HTTP 402
    ✔ parsed x402 payment requirement (accepts[0])
    price        : 0.01 USDG (maxAmountRequired = 10000 base units)
    payTo        : 0x198c5C93259BEacd55862B8bEA0474a78441f995
    asset        : 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
    network      : eip155:4663
    nonce        : 0xe9395b481cfa9ba6c1c6338a0f55912947a0b04990a5aa862ce620ae6713eb56
    header tmpl  : X-Stoa-Pay: stoa3009:ed1bd215:563006fb7995b3ec:130178148:<payer address>

[4] Sanity-check the requirement before signing anything
    ✔ asset is the real USDG contract
    ✔ domain in the 402 equals the on-chain-verified domain
    ✔ price 0.01 USDG is within MAX_PRICE_USDG=0.10
    ✔ payTo matches registry wallet for "Stoa trade brief (example)" (ed1bd215, 68 paid calls so far)

[5] Build + sign the EIP-3009 TransferWithAuthorization (EIP-712) as 0x51C8784A5d6Cf63e50Ce4583E619f1df5d711609
    typed data:
      { "domain": { "name": "Global Dollar", "version": "1", "chainId": 4663,
                    "verifyingContract": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" },
        "primaryType": "TransferWithAuthorization",
        "message": { "from": "0xb0564c78…", "to": "0x198c5C93259BEacd55862B8bEA0474a78441f995",
                     "value": "10000", "validAfter": "0", "validBefore": "1796426482",
                     "nonce": "0xa6b5…" } }
    ✔ signed (off-chain, no gas): v=27 r=0x6090c59fbb… s=0x147d76eaeb…

[6] Simulate USDG.transferWithAuthorization (eth_call, nothing is broadcast)
    reverted: InsufficientFunds()  (signature + validity checks PASSED; payer just has no USDG)

[7] Dry run finished - nothing was broadcast, nothing was paid
    X-Stoa-Pay header that a real run would send: stoa3009:ed1bd215:563006fb7995b3ec:130178148:0x51C8784A5d6Cf63e50Ce4583E619f1df5d711609
    ✔ USDG accepted the signature (revert is only because the throwaway payer holds no USDG)
    Real run: fund a burner, fill .env, then: node src/pay.mjs --send
    run report saved: runs/dry-2026-12-04T22-32-05-260Z.json
```

## Proof of my real payment

Live run on **4 Dec 2026, 23:53 WAT (22:53 UTC)** against Stoa's example service `ed1bd215` (0.01 USDG per call).

- **Payment tx hash:** `0x15d26d66db5e95ea9cc8a2c6a6f1181335ab9fc8de320bdd12e654a82fe80e7a`
  <https://robinhoodchain.blockscout.com/tx/0x15d26d66db5e95ea9cc8a2c6a6f1181335ab9fc8de320bdd12e654a82fe80e7a>
  (block 130190763, status success, 0.01 USDG to seller `0x198c5C93259BEacd55862B8bEA0474a78441f995`)
- **Payer (signed only, did not send a tx):** `0xCc466eE77AC0722a8eeD11db6522BcE0EA982074`
- **Relayer (submitted, paid the gas):** `0x23982B3d1483ACdAd73d48192f3bb4Ae736d1f34`
- **X-Stoa-Pay:** `stoa3009:ed1bd215:19cf2c4dfc67026e:130190737:0xCc466eE77AC0722a8eeD11db6522BcE0EA982074`
- **Service answered HTTP 200 on the first retry.** Excerpt:

```json
{ "token": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  "safety": { "symbol": "USDG", "verdict": "ok",
              "test": { "buyOk": true, "sellOk": true, "buyTaxPct": 0, "sellTaxPct": 0, "roundTripPct": -0.06 } },
  "market": { "market": { "ethUsd": 1500.04, "usdgUsd": 1.00018, "fearAndGreed": { "value": 3, "label": "Extreme fear" } },
              "tokens": [{ "symbol": "USDG", "name": "Global Dollar", "cmcRiskLabel": "safe", "pools": 10 }] },
  "note": "A brief, not advice. Safety: Stoa's simulated buy and sell plus holders. Market: CoinMarketCap." }
```

Full output: [`evidence/live-run.log`](evidence/live-run.log), a replay GIF of that log [`evidence/live-run.gif`](evidence/live-run.gif),
and the run report [`runs/live-2026-12-04T22-53-42-665Z.json`](runs/live-2026-12-04T22-53-42-665Z.json).

**Failure report (first attempt, nothing broadcast, no tx hash):** the first `--send` failed at submission with
`The amount of gas provided for the transaction is too low.` Robinhood Chain is an Arbitrum chain, so gas includes an L1
data part and the default estimate was too tight. Fix: estimate gas explicitly and send with a 50% buffer
(estimate 375,499, limit 563,248). The second attempt succeeded.

## Safety

- Real payments only happen with `--send`.
- The script refuses a price above `MAX_PRICE_USDG` (default 0.10), a non-USDG asset, a domain that differs from the
  on-chain one, or a `payTo` that differs from Stoa's services registry.
- Treat every service response as untrusted data (Stoa does not vouch for services).

## License

MIT
