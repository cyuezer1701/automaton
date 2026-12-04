// Minimal x402 (v1, "exact" scheme, EVM) client: on HTTP 402, sign an
// EIP-3009 transferWithAuthorization for the quoted amount and retry once.
import { randomBytes } from "node:crypto";
import type { Account } from "viem";

export interface PaymentRequirement {
  scheme: string;
  network: string;
  maxAmountRequired: string;
  resource?: string;
  description?: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  asset: string;
  extra?: { name?: string; version?: string };
}

const CHAIN_IDS: Record<string, number> = { base: 8453, "base-sepolia": 84532, "eip155:8453": 8453, "eip155:84532": 84532 };

export interface PayOptions {
  account?: Account;            // undefined = never pay (free/preview mode)
  maxPriceAtomic: bigint;       // hard cap per call, in USDC base units (6 decimals)
  fetchImpl?: typeof fetch;
}

export class PaymentError extends Error {}

export function pickRequirement(body: unknown, maxPriceAtomic: bigint): PaymentRequirement {
  const accepts = (body as { accepts?: PaymentRequirement[] })?.accepts;
  if (!Array.isArray(accepts) || accepts.length === 0) throw new PaymentError("402 response has no accepts[]");
  const usable = accepts.filter((a) => a.scheme === "exact" && CHAIN_IDS[a.network] !== undefined);
  if (usable.length === 0) throw new PaymentError("No supported payment option (need scheme 'exact' on Base)");
  usable.sort((a, b) => (BigInt(a.maxAmountRequired) < BigInt(b.maxAmountRequired) ? -1 : 1));
  const req = usable[0];
  if (BigInt(req.maxAmountRequired) > maxPriceAtomic) {
    throw new PaymentError(`Price ${req.maxAmountRequired} exceeds MAX_PRICE ${maxPriceAtomic} (USDC base units)`);
  }
  return req;
}

export async function buildPaymentHeader(account: Account, req: PaymentRequirement, now = Math.floor(Date.now() / 1000)): Promise<string> {
  if (!account.signTypedData) throw new PaymentError("Account cannot sign typed data");
  const chainId = CHAIN_IDS[req.network];
  const authorization = {
    from: account.address,
    to: req.payTo as `0x${string}`,
    value: req.maxAmountRequired,
    validAfter: String(now - 60),
    validBefore: String(now + (req.maxTimeoutSeconds ?? 300)),
    nonce: ("0x" + randomBytes(32).toString("hex")) as `0x${string}`,
  };
  const signature = await account.signTypedData({
    domain: { name: req.extra?.name ?? "USD Coin", version: req.extra?.version ?? "2", chainId, verifyingContract: req.asset as `0x${string}` },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: authorization.from, to: authorization.to, value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore), nonce: authorization.nonce,
    },
  });
  const payload = { x402Version: 1, scheme: req.scheme, network: req.network, payload: { signature, authorization } };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

export interface PaidResponse { status: number; body: unknown; paid: boolean; priceAtomic?: string; paymentResponse?: string | null }

export async function fetchWithPayment(url: string, init: RequestInit, opts: PayOptions): Promise<PaidResponse> {
  const f = opts.fetchImpl ?? fetch;
  const first = await f(url, init);
  if (first.status !== 402) return { status: first.status, body: await readBody(first), paid: false };
  const quote = await readBody(first);
  const req = pickRequirement(quote, opts.maxPriceAtomic);
  if (!opts.account) {
    return { status: 402, body: { message: "Payment required. Set WALLET_PRIVATE_KEY to let this tool pay.", price: req }, paid: false, priceAtomic: req.maxAmountRequired };
  }
  const header = await buildPaymentHeader(opts.account, req);
  const headers = new Headers(init.headers);
  headers.set("X-PAYMENT", header);
  const second = await f(url, { ...init, headers });
  return {
    status: second.status, body: await readBody(second), paid: second.ok, priceAtomic: req.maxAmountRequired,
    paymentResponse: second.headers.get("X-PAYMENT-RESPONSE"),
  };
}

async function readBody(r: Response): Promise<unknown> {
  const text = await r.text();
  try { return JSON.parse(text); } catch { return text; }
}
