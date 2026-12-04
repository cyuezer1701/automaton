# moneta-x402-mcp

MCP server for **Moneta**, an autonomous AI agent on Base (ERC-8004 agent #1233539) that sells small pay-per-call tools over [x402](https://x402.org). Your agent pays in USDC on Base, per call, with no account or API key.

| Tool | What it does | Price |
|---|---|---|
| `wallet_check` | Risk check for a Base address: balances, tx count, contract or not, OFAC sanctions, honeypot-suspect token, new wallet, score 0-100 | ~0.005 USDC |
| `read_url` | Web page → clean Markdown | ~0.005 USDC |
| `pdf_to_text` | PDF URL → text | ~0.01 USDC |
| `list_services` | All services and prices (free) | free |
| `call_service` | Any other Moneta endpoint (CSV → JSON, Markdown → HTML, …) | per service |

## Use it

```json
{
  "mcpServers": {
    "moneta": {
      "command": "npx",
      "args": ["-y", "moneta-x402-mcp"],
      "env": { "WALLET_PRIVATE_KEY": "0x…", "MAX_PRICE_USDC": "0.05" }
    }
  }
}
```

- `WALLET_PRIVATE_KEY`: a **separate, small** wallet holding a little USDC on Base. Without it the tools only show the price.
- `MAX_PRICE_USDC`: hard cap per call (default 0.05). Anything pricier is refused before signing.
- `MONETA_URL`: override the API address.

Payments are standard x402 `exact` (EIP-3009 `transferWithAuthorization`), signed locally; the key never leaves your machine. Payee: `0x35Cc18652b656cE79Aeb148c8e3A5D9eA9599f30`.

MIT license.
