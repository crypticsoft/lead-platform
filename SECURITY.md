# Security

This is early software. It has not had an independent security review.

## Who the keys reach

| Key | Reaches | Give it to |
| --- | --- | --- |
| `server.adminKey` | **Every tenant.** Full contact data, message sending, decisions, export and erasure | Only the person who runs the server |
| `server.agentKey` | **Every tenant.** Redacted reads; approval-only and human-only calls are refused | An agent run by that same person |
| A source's key, HMAC secret or body key | Sending leads into that source's one tenant | The form or system that posts there |
| An outcome source's key or HMAC secret | Recording results for that source's one tenant | The CRM that posts there |

**Do not give the admin or agent key to a client.** Row-level security separates tenants inside the database, but both
keys can name any tenant. Hosting for several customers who need access of their own means running one deployment
per customer.

## Before anyone else can reach the server

- Set your own `adminKey`, `agentKey`, `hashSalt` and source keys (16 characters or more; use 32 random bytes). The
  quickstart defaults are public. Changing `hashSalt` later breaks matching against stored hashes, so set it once.
- `server.host` defaults to `0.0.0.0` (all interfaces) when the config does not set it. The quickstart sets `127.0.0.1`.
- The engine serves plain HTTP. Put it behind a proxy that adds TLS. Set `trustProxyHeader` only behind that proxy.
- Only lead intake is rate limited (per source and IP, in memory). Limit the other routes at the proxy.
- A key in a web page is public. For browser forms use a `turnstile` source, not `apiKey`.
- On a source that uses only Turnstile, `POST /v1/validate/:source` needs no token. It stores and sends nothing, but it
  runs any configured lookups, which may cost money. Block that path at the proxy if so.
- `corsOrigins` is empty by default; list only your own sites.

## Data

- Lead contact data is stored in the database. The engine does not encrypt it itself: protect the database, its disk
  and its backups.
- Erasure and retention do not reach backups, destination logs or provider logs. See [docs/reference.md](docs/reference.md).
- The SMS agent sends lead messages, with phone numbers and emails masked, to the model provider you configure.
- Plugins are code that runs inside the engine with full access. Load only ones you have read.
- You are responsible for consent and messaging law where your leads are.

## Dependencies

Updates are held to the checks in [docs/dependency-review.md](docs/dependency-review.md).

## Reporting a problem

Please do not open a public issue. Use GitHub's private vulnerability reporting (the repository's **Security** tab).
