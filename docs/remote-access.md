# Remote Access

`egirl api` listens on `127.0.0.1:3000` by default. Only the same machine can reach it there.
This page covers reaching an instance from other machines: a phone, a laptop, another egirl, or
a browser app such as Rundel that is served from its own origin and talks to several instances.

The recommended route is HTTPS over [Tailscale](https://tailscale.com): the API stays bound to
localhost, Tailscale terminates TLS with a real certificate, and only devices on your tailnet
can connect.

## Why HTTPS

A browser app served over `https://` can't call an `http://` API. Browsers block that as
[mixed content](https://developer.mozilla.org/en-US/docs/Web/Security/Mixed_content), and the
request fails before it reaches egirl. Some browsers exempt `http://localhost`, but no browser
exempts another machine's address. A PWA on `https://rundel.example.org` therefore needs every
instance it calls at an `https://` URL. Installing a PWA, Web Push and the service worker also
need a secure origin.

Scripts and other egirl instances don't care about mixed content, but TLS still keeps the
bearer token off the wire in cleartext.

## HTTPS via Tailscale

Tailscale Serve proxies `https://<machine>.<tailnet>.ts.net` to a local HTTP server, with a
certificate it provisions itself. References:
[Tailscale Serve](https://tailscale.com/kb/1312/serve),
[the `tailscale serve` command](https://tailscale.com/kb/1242/tailscale-serve),
[enabling HTTPS](https://tailscale.com/kb/1153/enabling-https).

### 1. Enable HTTPS on the tailnet (once)

In the admin console's [DNS page](https://console.tailscale.com/admin/dns), enable MagicDNS, then
**Enable HTTPS** under HTTPS Certificates. Machine names are published in the public
Certificate Transparency logs once certificates are issued for them. If HTTPS is off, the first
`tailscale serve` prints a link to turn it on.

### 2. Configure the instance

Keep the API on localhost. Serve proxies to `127.0.0.1`, and nothing but Serve needs to reach
the port:

```toml
[channels.api]
host = "127.0.0.1"
port = 3000
# The browser app's origin, exactly as its address bar shows it: scheme, host, port.
cors_origins = ["https://rundel.example.org"]
```

`cors_origins` matters only for a browser app on another origin. The web console the instance
serves itself is same-origin and needs nothing here. Leave the key out if no such app calls
this instance. See [api.md](api.md#cors) for the headers it adds, and
[configuration.md](configuration.md#channelsapi) for what counts as a valid origin.

Set a token in `.env` (next section), then start the API:

```bash
egirl api
```

### 3. Serve it

```bash
tailscale serve --bg 3000
tailscale serve status
```

`--bg` keeps Serve running after the shell exits and across reboots until you turn it off. Run
it without `--bg` to try it in the foreground (Ctrl+C stops it). The instance is now at
`https://<machine>.<tailnet>.ts.net`, the URL `tailscale serve status` prints, from any device
on the tailnet. Check it from one:

```bash
curl -s https://sabre.example-tailnet.ts.net/info \
  -H "authorization: Bearer $EGIRL_API_TOKEN" | jq .api
```

A second instance on the same machine needs its own port and its own HTTPS port:

```toml
[channels.api]
host = "127.0.0.1"
port = 3001
cors_origins = ["https://rundel.example.org"]
```

```bash
tailscale serve --bg --https=8443 3001
```

That one is at `https://<machine>.<tailnet>.ts.net:8443`.

To stop serving:

```bash
tailscale serve --https=443 off   # one server (use the --https port it was started with)
tailscale serve reset             # everything
```

### 4. Point the client at it

Give the client the `https://…ts.net` URL and the instance's token. For Rundel, add each
instance that way. The device running the browser has to be on the tailnet too.

An instance's console origin (`https://sabre.example-tailnet.ts.net`) is not the PWA's origin.
`cors_origins` lists the origin of the page making the request, not the instance's own.

## The token

Set `EGIRL_API_TOKEN` in the instance's `.env` before the API is reachable from anywhere but
localhost:

```bash
EGIRL_API_TOKEN=$(openssl rand -hex 32)
```

Every request then needs `Authorization: Bearer <token>` except the console page, its manifest
and its service worker ([api.md](api.md#auth)). Tailscale decides which devices can connect;
the token decides which clients may act. Use both: a tailnet with other people or shared
devices on it reaches the API too.

The token is the whole credential. A browser app keeps it in its own storage, and anyone who
reads it can drive the instance: chat, tasks, memory, peer messages. That is why
`cors_origins` names origins exactly and refuses `*`: a wildcard would let any page the user
opens send requests with a token their browser holds. Give each instance its own token, and
rotate one by changing `.env` and restarting `egirl api`. A peer holding the old token
(`EGIRL_PEER_<NAME>_TOKEN`, [configuration.md](configuration.md)) needs the new one.

## Not on the open internet

Don't bind the API to `0.0.0.0` on a machine with a public address, or forward a router port
to it. `egirl api` speaks plain HTTP: the token and every message would cross the internet in
cleartext. It has no rate limiting and no protection against guessing the token, and its routes
can run tools on the machine.

If an instance must be reachable from outside a tailnet, put it behind a reverse proxy that
terminates TLS (Caddy, nginx), keep egirl bound to `127.0.0.1`, set a long token, and set
`cors_origins` to the exact origins that need it. An instance meant for the public, with
visitors who aren't its principal, is a different setup: see
[public-instance.md](public-instance.md).
