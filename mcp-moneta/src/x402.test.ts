import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress } from "viem";
import { pickRequirement, buildPaymentHeader, fetchWithPayment, PaymentError } from "./x402.js";

const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const req = { scheme: "exact", network: "base", maxAmountRequired: "5000", payTo: "0x35Cc18652b656cE79Aeb148c8e3A5D9eA9599f30",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", extra: { name: "USD Coin", version: "2" }, maxTimeoutSeconds: 120 };

test("rejects prices above the cap", () => {
  assert.throws(() => pickRequirement({ accepts: [req] }, 1000n), PaymentError);
  assert.equal(pickRequirement({ accepts: [req] }, 5000n).maxAmountRequired, "5000");
});

test("signature recovers to the payer", async () => {
  const h = JSON.parse(Buffer.from(await buildPaymentHeader(account, req, 1_800_000_000), "base64").toString());
  const a = h.payload.authorization;
  const signer = await recoverTypedDataAddress({
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: req.asset as `0x${string}` },
    types: { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" } ] },
    primaryType: "TransferWithAuthorization",
    message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
    signature: h.payload.signature,
  });
  assert.equal(signer, account.address);
  assert.equal(a.to, req.payTo);
  assert.equal(h.x402Version, 1);
});

test("pays once on 402 and does not pay without a key", async () => {
  let calls = 0;
  const fake = (async (_u: string, init: RequestInit) => {
    calls++;
    const paid = new Headers(init.headers).get("X-PAYMENT");
    return paid ? new Response('{"ok":true}', { status: 200 }) : new Response(JSON.stringify({ x402Version: 1, accepts: [req] }), { status: 402 });
  }) as typeof fetch;
  const r = await fetchWithPayment("https://x/y", { method: "GET" }, { account, maxPriceAtomic: 10000n, fetchImpl: fake });
  assert.equal(r.paid, true); assert.equal(calls, 2);
  const n = await fetchWithPayment("https://x/y", { method: "GET" }, { maxPriceAtomic: 10000n, fetchImpl: fake });
  assert.equal(n.paid, false); assert.equal(n.status, 402);
});
