# Remote access from a phone

This branch adds an optional SSH reverse tunnel, mobile file previews and links to trusted web apps on the host computer. It keeps the existing chat interface. [中文说明](private-access.zh.md)

## Prepare the server

1. Use a server you control. Point two independent HTTPS hostnames at it. The example uses `codex.example.com` for chat and `preview.example.com` for a trusted project. Each extra app needs its own hostname.
2. Set up an OpenSSH alias such as `my-relay` on your computer. Verify the server host key and confirm that SSH can connect in batch mode. The HTTPS server terminates TLS and can see traffic. Give administrative access only to trusted operators.
3. Prefer a dedicated account limited to remote forwarding. Keep `GatewayPorts no` and restrict `PermitListen` to the loopback listeners. Leave the debugger, web gateway, preview listeners and app ports off the public network.
4. [Build this branch](../README.md#development-and-builds). Upstream releases have a different feature set. Set a strong, unique, randomly generated gateway password before enabling remote access. Anyone who signs in can access the desktop account's files, conversations and terminal.

## Configure an instance

Open **Remote access and previews** in the instance editor. Set the web port and domain, the SSH alias, and one row per application with the app port, proxy port and preview domain. Use lowercase ASCII hostnames without a protocol or path.

Alternatively, stop the instance and merge these fields into the existing instance inside `$OPENCODEX_HOME/instances.json`. Keep the instance ID, password hash and other settings. The default data directory is `~/.opencodex`.

```json
{
  "webPort": 29448,
  "lan": false,
  "privateAccess": {
    "isolatedWindow": true,
    "sshHost": "my-relay",
    "domain": "codex.example.com",
    "previews": [
      { "target": 5173, "listen": 29449, "domain": "preview.example.com" }
    ]
  }
}
```

An instance accepts up to eight HTTP applications on `127.0.0.1`. The example needs both gateway ports available on the server. Leave the SSH alias empty to manage forwarding separately. For local testing only, leave all hostnames and the alias empty and log in at `http://127.0.0.1:29448/`. Previews will use `http://localhost:29449` for cookie isolation.

## Connect

Adapt the [Caddy example](private-access.caddy) to your domain names and ports. Even with wildcard DNS, use exact hostnames for chat and previews. Import the entire example, including the shared `oc_offline` snippet. Retain the Host and WebSocket handling and overwrite the client IP header at the trusted edge. Validate the complete configuration before a graceful reload.

If the tunnel is unavailable, the browser shows a connection notice and retries every 15 seconds on the home page, conversation links, the read-only history, the project picker and the preview home page. The notice only retries GET requests for these pages. It never resubmits a login, upload or message.

```sh
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl reload caddy
```

Start the instance in the launcher or run the following command from the repository root. Use one method at a time. Keep the computer awake, online and signed in. On macOS the default instance can open a separate desktop window with the existing account and chat history.

```sh
./src-tauri/target/release/opencodex --headless --instance default
```

On the server, check that `curl -fsS http://127.0.0.1:29448/oc/health` returns `{"ready":true}`. Verify with `ss -ltn` that both listeners bind only to `127.0.0.1`. Sign in to the web domain from your phone. The QR code in the launcher contains only the URL. Opening the preview domain before granting access from chat should return HTTP 403.

## Opening a conversation on a phone

After sign-in, the home page shows up to five recent chats. Selecting a title opens its saved text in the reader. Choose **Full chat** to send messages. On a phone, you have 2.4 seconds to pick a chat before the home page starts downloading large modules. Tap the draft field or **Open the full app now** to skip the delay. The same tab skips it once the current runtime has loaded. Direct links show up to three short excerpts. Tap **Earlier messages** to expand them and page back. Once you start reading, the preview stays in place until you choose **Open full chat**. The startup panel shows the current stage, elapsed time and options to reload or open the read-only history.

Drafts in the startup panel live only on the current page. Tap **Move to composer** when the chat is ready, review the text, then send it manually. Copy your draft before reloading or closing the page. Copy is also available if the chat changes, the composer is occupied or its destination cannot be verified. Disabling **Read-only history** turns off the preview and new startup drafts.

The authenticated document can carry up to 32 KiB of history JSON before HTML escaping. It expands contiguous messages locally first. Large responses or slow desktop reads fall back to excerpts or a separate request. Each new history request checks the current account and archive status. The document, chat data and dynamic bootstrap use `no-store`. Keeping the browser’s private cache of fingerprinted scripts and styles helps on repeat visits.

Bookmark `https://codex.example.com/oc/history` to search titles and read saved text without taking over an active chat. Tool results, reasoning and attachments are omitted. The reader marks text shortened at 48,000 UTF-16 code units. Choose **Full chat** to see the rest. The reader checks for updates near the end of the chat every 2 to 7 seconds while a task runs and every 3.5 to 15 seconds if another window holds the chat. Checks pause while reading earlier messages or when the tab is hidden.

The reader verifies account access on every request. It compares the current page against a short-lived, login-specific copy in memory. When the overlap matches, it sends only changes to the last two messages and new messages. A missing or expired copy, an older edit or a change in message order triggers a fresh page. The reader removes distant elements from the screen and limits the text held in memory. Use **Load newer messages** or **Latest** to return from a long scroll.

The full app and other Codex windows share local history. Only one process can write to a given chat at a time. A marked sidebar entry or direct link opens the reader when another process holds the chat. Finish the task and close that chat in its original window. On your phone, choose **Open when free** to enter the original chat when the writer releases it. The reader checks that chat’s status while visible for up to ten minutes. Choose **Cancel wait** to stay in the reader. Check the last message before sending anything again.

The separate Mac window tracks up to 64 recent local chats opened in the full web app. After the last full tab closes, the gateway waits at least 20 seconds before checking them one at a time. A disconnected tab gets up to five minutes to reconnect first. Opening a full tab pauses cleanup. Only idle chats still loaded in the original window for the current account qualify. The gateway defers cleanup for chats selected on the desktop or with queued messages, unfinished goals or background terminals.

To release a chat sooner, close full web tabs, switch away from that chat in the separate window and choose **Release idle chat** at the end of the reader. The desktop may take a little longer to release the writer after it acknowledges the request. This action never deletes lock files or interrupts running tasks.

## Optional local precompression

The gateway compresses on demand. With Python 3 and the `brotli` command installed, you can precompress large assets for the current desktop build. Open a complete chat, run this in the same site's browser console and save the resulting JSON array locally as `paths.json`. Only the paths are needed.

```js
JSON.stringify([...new Set(performance.getEntriesByType('resource')
  .map(entry => new URL(entry.name))
  .filter(url => url.origin === location.origin && !url.search && !url.hash)
  .map(url => url.pathname)
  .filter(path => /^(?:(?:\/oc\/modules\/[0-9a-f]{16})?\/assets\/(?:async\/)?[0-9]+\.[0-9a-f]{10}\.js|\/assets\/async\/[0-9a-f]{12}\.css)$/.test(path)))])
```

From the repository root, supply the actual local port and `OPENCODEX_HOME` and enter the web password when prompted.

```sh
python3 scripts/prepare-static.py paths.json --port 29448 --home ~/.opencodex
```

The script connects only to loopback, accepts fingerprinted immutable JS and CSS, skips files below 100,000 bytes and checks decompression before writing to the private `static-br-v1` directory. The maximum source size is 16 MiB. The gateway verifies the content again on first use. For assets already in the gateway’s memory cache, the next restart picks up the new files and requires a fresh sign-in. Repeat the process after a desktop update. Keep the cache, path list and desktop assets out of source control and public storage.

## Use and troubleshoot

- Bookmark `https://codex.example.com/oc/previews` for a lightweight project picker. It requires sign-in and opens only the configured project roots, without fetching the desktop app or chat history.
- Tap a linked local file in a mobile chat and choose **Preview** or **Download**. In a desktop browser, use the file menu. Common images, media with seeking, self-contained HTML, Markdown and source text are supported. If a five-minute file ticket expires, reopen the link from chat.
- Offline HTML runs in a sandbox with embedded resources. For a project that needs other files or APIs, run the trusted development server and tap a chat link such as `http://localhost:5173/`. The proxy preserves paths, query strings and fragments. Use relative URLs and the current host for WebSockets. Hardcoded loopback URLs inside the app still refer to the phone.
- Each preview uses a single-use, 30-second handoff. The development server receives no gateway password, cookies or Authorization header. Apps that require those headers or external redirects may not work. Signing out revokes previews for that device. Disabling **Local web previews** revokes all preview grants for the instance.
- If another app holds the conversation open for writing, finish the active task and close that conversation there before continuing from the independent window. Check message status before sending again after reconnecting.
- When the browser tab becomes visible again, the page checks that the gateway can still respond. It reconnects automatically if there is no reply within eight seconds. These checks pause while the tab is hidden.
- For an HTTP 502 on a preview, check the local project port. For an HTTP 502 on the chat domain, check the computer's power state, the SSH connection and the server's loopback listeners. Reconnection retries back off to 30 seconds. Gateway sessions last eight hours and end when the gateway restarts.
