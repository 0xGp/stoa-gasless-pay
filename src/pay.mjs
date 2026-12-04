#!/usr/bin/env node
// Pay a Stoa agent service gaslessly with USDG (x402 + EIP-3009) on Robinhood Chain.
//
//   node src/pay.mjs --dry-run         everything except broadcasting (throwaway key, no funds)
//   node src/pay.mjs --verify-domain   only check the EIP-712 domain against the USDG contract
//   node src/pay.mjs --send            REAL payment (needs PRIVATE_KEY with USDG; see README)
//
// Docs: https://stoadex.com/docs/agent-services

import 'dotenv/config';
import { writeFileSync, mkdirSync } from 'node:fs';
import {
  createPublicClient, createWalletClient, http, defineChain, formatUnits, parseUnits,
  hashDomain, hexToSignature, isAddress, getAddress, isHex, parseAbi,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

// ---------- config ----------
const CHAIN_ID = 4663; // Robinhood Chain mainnet (https://docs.robinhood.com/chain/connecting/)
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'; // Global Dollar, 6 decimals
const RPC_URL = process.env.RPC_URL || 'https://rpc.mainnet.chain.robinhood.com';
const SERVICE_URL = process.env.SERVICE_URL ||
  `https://stoadex.com/api/v1/services/example/brief?token=${USDG}`;
const STOA_API = (process.env.STOA_API || 'https://stoadex.com/api/v1').replace(/\/$/, '');
const MAX_PRICE_USDG = process.env.MAX_PRICE_USDG || '0.10';

const args = new Set(process.argv.slice(2));
const SEND = args.has('--send');
const VERIFY_ONLY = args.has('--verify-domain');
const DRY = !SEND; // safe default: nothing is broadcast unless --send

const chain = defineChain({
  id: CHAIN_ID, name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: 'Blockscout', url: EXPLORER } },
});
const publicClient = createPublicClient({ chain, transport: http(RPC_URL) });

const usdgAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
]);

const typesEIP3009 = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};

// ---------- logging ----------
let stepNo = 0;
const log = (m) => console.log(`    ${m}`);
const step = (title) => console.log(`\n[${++stepNo}] ${title}`);
const ok = (m) => console.log(`    ✔ ${m}`);
const warn = (m) => console.log(`    ! ${m}`);
const jsonBig = (o) => JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

const report = { startedAt: new Date().toISOString(), mode: SEND ? 'send' : 'dry-run', steps: [] };
function saveReport() {
  mkdirSync('runs', { recursive: true });
  const f = `runs/${SEND ? 'live' : 'dry'}-${report.startedAt.replace(/[:.]/g, '-')}.json`;
  writeFileSync(f, jsonBig(report));
  log(`run report saved: ${f}`);
}

// ---------- steps ----------
async function checkChainAndDomain() {
  step('Check Robinhood Chain + USDG contract, verify the EIP-712 domain on-chain');
  const id = await publicClient.getChainId();
  if (id !== CHAIN_ID) throw new Error(`RPC reports chain id ${id}, expected ${CHAIN_ID}`);
  ok(`RPC ${RPC_URL} -> chain id ${id}`);
  const [name, symbol, decimals, onchainSep] = await Promise.all([
    publicClient.readContract({ address: USDG, abi: usdgAbi, functionName: 'name' }),
    publicClient.readContract({ address: USDG, abi: usdgAbi, functionName: 'symbol' }),
    publicClient.readContract({ address: USDG, abi: usdgAbi, functionName: 'decimals' }),
    publicClient.readContract({ address: USDG, abi: usdgAbi, functionName: 'DOMAIN_SEPARATOR' }),
  ]);
  ok(`USDG ${USDG}: name()="${name}" symbol()="${symbol}" decimals()=${decimals}`);
  // The contract has no readable version(); prove the version by hashing the domain ourselves.
  const domain = { name, version: '1', chainId: CHAIN_ID, verifyingContract: USDG };
  const local = hashDomain({ domain, types: { EIP712Domain: [
    { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }] } });
  log(`on-chain DOMAIN_SEPARATOR : ${onchainSep}`);
  log(`local hash (version "1")  : ${local}`);
  if (local.toLowerCase() !== onchainSep.toLowerCase()) throw new Error('EIP-712 domain does not match the contract DOMAIN_SEPARATOR');
  ok('domain {name:"Global Dollar", version:"1", chainId:4663, verifyingContract:USDG} matches DOMAIN_SEPARATOR');
  report.chain = { chainId: id, usdg: USDG, name, symbol, decimals, domainSeparator: onchainSep };
  return { domain, decimals };
}

async function fetch402() {
  step(`Call the Stoa service without payment -> expect HTTP 402`);
  log(`GET ${SERVICE_URL}`);
  const res = await fetch(SERVICE_URL, { headers: { accept: 'application/json' } });
  const text = await res.text();
  log(`HTTP ${res.status}`);
  if (res.status !== 402) throw new Error(`expected HTTP 402, got ${res.status}: ${text.slice(0, 300)}`);
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`402 body is not JSON: ${text.slice(0, 300)}`); }
  const accepts = (body.accepts || []).find((a) => a.scheme === 'exact' && a.network === `eip155:${CHAIN_ID}`);
  if (!accepts) throw new Error(`no x402 "exact" requirement for eip155:${CHAIN_ID} in: ${text.slice(0, 300)}`);
  ok('parsed x402 payment requirement (accepts[0])');
  log(`price        : ${body.price} (maxAmountRequired = ${accepts.maxAmountRequired} base units)`);
  log(`payTo        : ${accepts.payTo}`);
  log(`asset        : ${accepts.asset}`);
  log(`network      : ${accepts.network}`);
  log(`nonce        : ${accepts.nonce}`);
  log(`header tmpl  : X-Stoa-Pay: ${accepts.header?.['X-Stoa-Pay']}`);
  report.requirement = accepts;
  return accepts;
}

async function sanityCheck(req, domain, decimals) {
  step('Sanity-check the requirement before signing anything');
  if (getAddress(req.asset) !== getAddress(USDG)) throw new Error(`requirement asset ${req.asset} is not USDG ${USDG}`);
  ok('asset is the real USDG contract');
  if (req.sign?.domain && (req.sign.domain.name !== domain.name || req.sign.domain.version !== domain.version
      || Number(req.sign.domain.chainId) !== CHAIN_ID || getAddress(req.sign.domain.verifyingContract) !== getAddress(USDG)))
    throw new Error('domain in the 402 differs from the verified on-chain domain');
  ok('domain in the 402 equals the on-chain-verified domain');
  if (!isAddress(req.payTo)) throw new Error('payTo is not an address');
  if (!isHex(req.nonce) || req.nonce.length !== 66) throw new Error('nonce is not a bytes32');
  const value = BigInt(req.maxAmountRequired);
  const cap = parseUnits(MAX_PRICE_USDG, decimals);
  if (value > cap) throw new Error(`price ${formatUnits(value, decimals)} USDG exceeds MAX_PRICE_USDG=${MAX_PRICE_USDG}`);
  ok(`price ${formatUnits(value, decimals)} USDG is within MAX_PRICE_USDG=${MAX_PRICE_USDG}`);
  const tmpl = req.header?.['X-Stoa-Pay'];
  if (!tmpl || !tmpl.startsWith('stoa3009:')) throw new Error(`unexpected X-Stoa-Pay template: ${tmpl}`);
  // cross-check payTo with Stoa's public services registry (service id is the 2nd field of the header)
  const serviceId = tmpl.split(':')[1];
  try {
    const list = await (await fetch(`${STOA_API}/services`)).json();
    const svc = (list.services || []).find((s) => s.id === serviceId);
    if (!svc) warn(`service ${serviceId} not found in registry (skipping payTo cross-check)`);
    else if (getAddress(svc.wallet) !== getAddress(req.payTo)) throw new Error(`payTo ${req.payTo} != registry wallet ${svc.wallet}`);
    else ok(`payTo matches registry wallet for "${svc.name}" (${serviceId}, ${svc.calls} paid calls so far)`);
  } catch (e) { if (String(e.message).startsWith('payTo')) throw e; warn(`registry check skipped: ${e.message}`); }
  return { value, serviceId };
}

async function signAuthorization(account, req, domain, value) {
  step(`Build + sign the EIP-3009 TransferWithAuthorization (EIP-712) as ${account.address}`);
  const now = Math.floor(Date.now() / 1000);
  const message = {
    from: account.address,
    to: getAddress(req.payTo),
    value,
    validAfter: 0n,
    validBefore: BigInt(now + 3000), // docs: at most 1 hour ahead; 50 min leaves room for clock skew
    nonce: req.nonce,
  };
  log('typed data:');
  console.log(jsonBig({ domain, primaryType: 'TransferWithAuthorization', types: typesEIP3009, message })
    .split('\n').map((l) => '      ' + l).join('\n'));
  const signature = await account.signTypedData({ domain, types: typesEIP3009, primaryType: 'TransferWithAuthorization', message });
  const { v, r, s } = hexToSignature(signature);
  ok(`signed (off-chain, no gas): v=${v} r=${r.slice(0, 12)}… s=${s.slice(0, 12)}…`);
  report.authorization = { message, signature, v: Number(v), r, s };
  return { message, v: Number(v), r, s };
}

function stoaPayHeader(req, payer) {
  return req.header['X-Stoa-Pay'].replace('<payer address>', payer);
}

async function simulate(auth, relayerAddress) {
  step('Simulate USDG.transferWithAuthorization (eth_call, nothing is broadcast)');
  const m = auth.message;
  try {
    await publicClient.simulateContract({
      account: relayerAddress, address: USDG, abi: usdgAbi, functionName: 'transferWithAuthorization',
      args: [m.from, m.to, m.value, m.validAfter, m.validBefore, m.nonce, auth.v, auth.r, auth.s],
    });
    ok('simulation succeeded: the payment would go through');
    return { ok: true };
  } catch (e) {
    const data = e.walk?.((x) => x?.data)?.data ?? e.data;
    const known = {
      '0x356680b7': 'InsufficientFunds()  (signature + validity checks PASSED; payer just has no USDG)',
      '0x8baa579f': 'InvalidSignature()   (domain / message / signer mismatch!)',
      '0x0f05f5bf': 'AuthorizationExpired()',
      '0xdf8e4372': 'AuthorizationNotYetValid()',
    };
    const why = known[data] || e.shortMessage || e.message;
    log(`reverted: ${why}${known[data] ? '' : data ? ` [${data}]` : ''}`);
    // The contract checks time window, nonce and signature BEFORE the balance, so for an unfunded
    // throwaway payer, InsufficientFunds() is the proof that the signed data is accepted.
    // (Verified: a wrong domain version returns InvalidSignature() instead.)
    if (data === '0x8baa579f') throw new Error('USDG rejected the signature (InvalidSignature) - domain/message mismatch');
    return { ok: false, revert: data, why, signatureAccepted: data === '0x356680b7' };
  }
}

async function callService(header) {
  const res = await fetch(SERVICE_URL, { headers: { accept: 'application/json', 'X-Stoa-Pay': header } });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

// ---------- main ----------
async function main() {
  console.log(`Stoa gasless pay | mode: ${VERIFY_ONLY ? 'verify-domain' : SEND ? 'SEND (real payment)' : 'dry-run (nothing is broadcast)'}`);
  const { domain, decimals } = await checkChainAndDomain();
  if (VERIFY_ONLY) { saveReport(); return; }

  // payer / relayer wallets
  step('Load wallets');
  let payer, relayer;
  if (SEND) {
    if (!process.env.PRIVATE_KEY || !isHex(process.env.PRIVATE_KEY) || process.env.PRIVATE_KEY.length !== 66)
      throw new Error('PRIVATE_KEY missing or malformed in .env (0x + 64 hex chars). Copy .env.example to .env');
    payer = privateKeyToAccount(process.env.PRIVATE_KEY);
    relayer = process.env.RELAYER_PRIVATE_KEY ? privateKeyToAccount(process.env.RELAYER_PRIVATE_KEY) : payer;
  } else {
    payer = privateKeyToAccount(generatePrivateKey()); // throwaway, never printed, no funds
    relayer = privateKeyToAccount(generatePrivateKey());
    warn('dry-run: using throwaway random keys (never saved, hold nothing)');
  }
  ok(`payer   (signs, holds USDG): ${payer.address}`);
  ok(`relayer (submits, pays gas): ${relayer.address}${relayer.address === payer.address ? '  <- same wallet: NOT gasless, payer needs ETH' : ''}`);

  const req = await fetch402();
  const { value, serviceId } = await sanityCheck(req, domain, decimals);

  if (SEND) {
    step('Check balances');
    const [usdgBal, payerEth, relayerEth, used] = await Promise.all([
      publicClient.readContract({ address: USDG, abi: usdgAbi, functionName: 'balanceOf', args: [payer.address] }),
      publicClient.getBalance({ address: payer.address }),
      publicClient.getBalance({ address: relayer.address }),
      publicClient.readContract({ address: USDG, abi: usdgAbi, functionName: 'authorizationState', args: [payer.address, req.nonce] }),
    ]);
    log(`payer USDG   : ${formatUnits(usdgBal, decimals)}`);
    log(`payer ETH    : ${formatUnits(payerEth, 18)}`);
    log(`relayer ETH  : ${formatUnits(relayerEth, 18)}`);
    if (usdgBal < value) throw new Error(`payer has ${formatUnits(usdgBal, decimals)} USDG, needs ${formatUnits(value, decimals)}`);
    if (relayerEth === 0n) throw new Error('relayer has 0 ETH on Robinhood Chain - it needs a few cents of ETH for gas');
    if (used) throw new Error('this nonce was already used on-chain; run again to get a fresh 402');
    ok('balances OK');
  }

  const auth = await signAuthorization(payer, req, domain, value);
  const header = stoaPayHeader(req, payer.address);
  report.header = header;

  const sim = await simulate(auth, relayer.address);
  report.simulation = sim;

  if (!SEND) {
    step('Dry run finished - nothing was broadcast, nothing was paid');
    log(`X-Stoa-Pay header that a real run would send: ${header}`);
    if (!sim.ok && sim.signatureAccepted) ok('USDG accepted the signature (revert is only because the throwaway payer holds no USDG)');
    log('Real run: fund a burner, fill .env, then: node src/pay.mjs --send');
    saveReport();
    return;
  }

  // ---- real payment ----
  step('Submit the signed authorization on-chain (relayer pays gas)');
  const wallet = createWalletClient({ account: relayer, chain, transport: http(RPC_URL) });
  const m = auth.message;
  let txHash;
  try {
    const call = {
      account: relayer, address: USDG, abi: usdgAbi, functionName: 'transferWithAuthorization',
      args: [m.from, m.to, m.value, m.validAfter, m.validBefore, m.nonce, auth.v, auth.r, auth.s],
    };
    // Robinhood Chain is an Arbitrum chain: gas includes an L1 data part that moves with L1 prices,
    // so a bare estimate can be too low by the time the tx lands. Add a 50% buffer (unused gas is not charged).
    const est = await publicClient.estimateContractGas(call);
    const gas = (est * 3n) / 2n;
    log(`gas estimate ${est}, sending with gas limit ${gas}`);
    txHash = await wallet.writeContract({ ...call, gas });
  } catch (e) {
    report.error = { step: 'submit', message: e.shortMessage || e.message };
    saveReport();
    throw new Error(`submit failed: ${e.shortMessage || e.message}`);
  }
  report.txHash = txHash;
  ok(`tx sent: ${txHash}`);
  log(`${EXPLORER}/tx/${txHash}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  report.receipt = { status: receipt.status, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
  if (receipt.status !== 'success') {
    saveReport();
    throw new Error(`transaction reverted on-chain. tx hash (report this): ${txHash}`);
  }
  ok(`mined in block ${receipt.blockNumber}, status success, ${formatUnits(value, decimals)} USDG paid to ${m.to}`);

  step('Call the service again with the X-Stoa-Pay header');
  log(`X-Stoa-Pay: ${header}`);
  let result;
  for (let i = 1; i <= 8; i++) { // Stoa may need a moment to index the new block
    result = await callService(header);
    log(`attempt ${i}: HTTP ${result.status}`);
    if (result.status !== 402) break;
    log(`  ${JSON.stringify(result.body).slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  report.result = result;
  if (result.status !== 200) {
    saveReport();
    throw new Error(`service did not accept the payment: HTTP ${result.status} ${JSON.stringify(result.body).slice(0, 300)}\n    Payment tx hash (report this): ${txHash}`);
  }
  ok('HTTP 200 - service result:');
  console.log(jsonBig(result.body).split('\n').map((l) => '      ' + l).join('\n'));
  step('Done');
  log(`PAYMENT TX HASH: ${txHash}`);
  log(`${EXPLORER}/tx/${txHash}`);
  saveReport();
}

main().catch((e) => {
  console.error(`\n✘ FAILED: ${e.message}`);
  process.exit(1);
});
