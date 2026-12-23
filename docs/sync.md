# Sync with another instance

A self-hosted Daidal can keep a workspace in step with a workspace on another Daidal instance: the hosted one, or
another self-hosted one. It talks to the other instance through its ordinary REST API with an access token made
there, so the other instance needs nothing new (issue #105, `worker/src/sync.ts`).

## Turn it on

Sync is off until the instance has a key, which also seals the other instance's tokens at rest:

```sh
# .env, next to compose.yaml: at least 32 random characters, for example from `openssl rand -base64 32`
DAIDAL_SYNC_KEY=<random>
```

Keep the key with your other secrets. Changing it makes the stored tokens unreadable: each remote then has to be
added again. The hosted site doesn't set it, so it has no sync routes.

A remote must be `https://`. For two instances on one private network, `DAIDAL_SYNC_ALLOW_HTTP=true` allows
`http://` too.

## What you need from the other instance

An access token: on the other instance, open your initial → **AI access** and make one with **Read and write**
(or **Read** if this instance only pulls). It can be limited to the workspaces you'll sync. The other instance must
take the token on its own, with nothing in front asking for a sign-in: **the hosted site is behind Cloudflare Access,
which stops a request that carries only a token, so it can't be a remote today.** Another self-hosted instance can.

## Use it

Everything is under `/api/sync/remotes`, for the person signed in to the app (an access token can't manage sync).

1. **Add the remote.** The token is checked against the other instance first, so a wrong one is never kept:
   ```http
   POST /api/sync/remotes
   {"name": "Team", "url": "https://daidal.team.example", "token": "skt_…"}
   ```
   The answer, and `GET /api/sync/remotes` later, show the remote with its links and the token's last four
   characters, never the token.
2. **Link two workspaces**, one here and one there, and say which way changes go: `push` (here to there), `pull`
   (there to here) or `both`:
   ```http
   POST /api/sync/remotes/<remote>/links
   {"workspace": "<workspace here>", "remoteWorkspace": "<workspace there>", "direction": "both"}
   ```
3. **Sync** whenever you want:
   ```http
   POST /api/sync/remotes/<remote>/links/<link>/run
   ```
   The answer has counts and one result per diagram:
   ```json
   {"counts": {"synced": 2, "skipped": 1, "conflict": 1, "failed": 0},
    "results": [{"name": "Checkout", "result": "synced", "action": "pushed"}, …]}
   ```
4. To stop, `DELETE` the link or the remote. Revoking the token on the other instance stops it too: the next sync
   fails with the other instance's answer.

## What a sync does

| Result | When |
| --- | --- |
| **synced**, `pushed` or `pulled` | The diagram changed on one side since the last sync, and the link takes changes from that side. |
| **synced**, `created there` or `created here` | The diagram is on one side only, and the link takes changes from that side. |
| **skipped** | Nothing changed, or it changed only on the side the link doesn't take changes from, or it's gone from one side, or only its owner can save it here. |
| **conflict** | It changed on both sides since the last sync, or someone saved it while the sync ran. Neither side changes. |
| **failed** | The other instance refused or didn't answer; the reason says which. |

Each diagram is remembered with the revision each side had when they last matched, so a side whose revision moved
has changed. Every save, here and there, goes through the same revision check as the editor (a 409 when the diagram
moved on), so a sync never overwrites a save it didn't see. A conflict is left for you: open both, keep the one you
want, and save it on the other side by hand (or copy it across with export and import); the next sync then takes it
from there.

Deleting a diagram on one side doesn't delete it on the other: the sync reports it as skipped, gone from that side.
Snapshots, groups, follows and members stay on their own instance; a sync carries each diagram's name and document.

## Security

- The token is sealed with AES-GCM under a key derived from `DAIDAL_SYNC_KEY`, kept only to call the other instance,
  never sent back by the API and never logged.
- Calls to the other instance don't follow redirects, so the token can't be sent anywhere but the address you gave.
- Only the person who added a remote sees or uses it; deleting the account deletes their remotes.
