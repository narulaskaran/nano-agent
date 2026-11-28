# Apple Messages

Nano reads the Messages library on a signed-in Mac or macOS guest. An SSH session streams live message events. Other SSH sessions handle search, history, individual reads, and attachment downloads. The Mac runs the bridge in `mac/bridge.mjs` with `imsg` and Node 24. Nano stays on its Linux host.

## Guest setup

1. Sign in to Messages and enable Messages in iCloud. Verify a new direct or group iMessage arrives in the guest. Enable Text Message Forwarding on the iPhone if you also want SMS, MMS, and RCS. Verify each service in Messages before relying on it.
2. For names in knowledge-base capture, keep Contacts synced on the guest. The bridge reads the Contacts databases, which needs the same Full Disk Access as Messages. Install Node 24 and [`imsg` 0.21.1](https://github.com/openclaw/imsg/releases/tag/v0.21.1) or later. Copy `mac/bridge.mjs` to a fixed path in the signed-in user's home. Enable Remote Login for that user and enable **Allow full disk access for remote users** in Remote Login settings. Verify access by running `nano-messages chats` after configuring SSH. [imsg permissions](https://imsg.sh/permissions.html)
3. Create a dedicated SSH key for Nano. Put its public key in the guest user's `~/.ssh/authorized_keys` with `restrict,command="/absolute/path/to/node /absolute/path/to/bridge.mjs /absolute/path/to/imsg"` before the key. Write real absolute paths. The key invokes a fixed protocol, so it cannot request an arbitrary shell command or mark messages read. It can read messages and request a send through the guest agent. Nano enforces the reply policy, so give this key only to Nano and leave other guest SSH keys separate.
4. Make the guest SSH port reachable from Nano over a private network and verify the guest's host key. In Nano's Linux container, keep the SSH config, private key, and known-hosts file outside the repo and readable by Nano's UID. Use a config like this with paths as seen **inside the container**:

   ```sshconfig
   Host nano-messages
     HostName <guest-or-forward-address>
     Port <guest-or-forward-port>
     User <signed-in-macos-user>
     IdentityFile /data/apple-messages/ssh/id_ed25519
     UserKnownHostsFile /data/apple-messages/ssh/known_hosts
     IdentitiesOnly yes
   ```

5. Add `apple-messages` to `NANO_PACKS`, set `NANO_APPLE_MESSAGES_SSH_CONFIG`, and rebuild and restart Nano. This enables on-demand reads. Set `NANO_APPLE_MESSAGES_WATCH=on` to stream new messages. With `NANO_APPLE_MESSAGES_REPLY=on`, the owner enables a chat by mentioning Nano there. An existing `NANO_APPLE_MESSAGES_CHATS` setting seeds the live allowlist once. Later changes are stored in SQLite and take effect immediately. The denylist remains in force.

## What is processed

- The live feed observes new messages of any service the Mac syncs. It starts at the Mac's current database tail on the first run. Earlier messages remain searchable. Subsequent connections resume from a cursor, with new messages and decision candidates committed together. `nano-messages status` shows the last cursor, number of inbound messages observed and number of pending decisions or notifications. A replaced Messages database requires reviewing the guest and resetting the local inbox database while Nano is stopped.
- **Notification-only mode.** With replies off, recent eligible mentions from other participants go through the existing notification decision. When it recognizes a direct request, Nano privately notifies the owner. No group reply is sent.
- `nano-messages search "text"`, `history CHAT_ID`, and `read MESSAGE_ID` query the guest directly. `nano-messages attachment MESSAGE_ID INDEX` saves the original bytes to Nano's workspace, up to 250 MiB per file. Images, videos, voice notes, and other files must already be downloaded by Messages on the guest. Retrieve these on demand to keep binary data out of automatic decisions. `nano-messages help` lists the commands.
- **Side-chat replies.** In an allowlisted chat, the whole word `nano` triggers a reply for the owner, other participants, and bots. Nano skips its own posts, likely verification codes, audio transcripts, and reply requests more than an hour old. The draft sees recent same-chat messages, earlier Nano replies, and same-chat notes, with labels in place of saved contact names. It can look further back in that chat and use public web search and fetch. Set `NANO_APPLE_MESSAGES_WEB=off` to disable web tools. Search needs `BRAVE_SEARCH_API_KEY`.
- **Reminders.** When the owner's own message asks for a reminder (`Nano, remind me tomorrow at 11am to book the table`), Nano schedules a one-time reminder and confirms the day and time in the chat. At that time it arrives in the owner's private conversation with Nano, quoting the request. Nothing is posted to the chat then, even when the request names someone else. A request without a day and time, in the past, or repeating gets a short fixed reply asking for it again. Only the owner can set one. Reminders show up in main Nano's schedule, where the owner can cancel or change them. Detection starts from words such as `remind`, `reminder`, `ping me`, `nudge me` or `don't let me forget`.
- **Denial gate.** The decision model checks drafts for credentials, contact details, private information, setup details, sexual content, and harm to the owner's reputation. A valid `block` at 0.80 probability stops the draft. Nano can try one rewrite. A final decline is posted in the chat, with the reason sent privately to the owner. If the checker is unavailable after retries, the chat gets a temporary-unavailable reply. Uncertain delivery is checked against same-chat history and reported privately if it cannot be confirmed.
- **Automatic memory.** Every ten minutes, chats with new eligible messages can be scanned for lasting details, independently of replies. Notes stay scoped to the source chat and are available to main Nano in a private, attributed view across chats. Capture begins on enablement. The owner can request backfill, corrections, and forgetting through main Nano.
- **Knowledge-base capture across chats** (`NANO_APPLE_MESSAGES_KB=on`). Every chat that is not denied feeds the owner's knowledge base, silently, without a mention. Every `NANO_APPLE_MESSAGES_KB_HOURS` (default 4):
  1. New messages are cut into stretches of conversation per chat.
  2. Jev sorts each stretch: it belongs to open project or people notes, or to pending groups (several can apply), it is real but matches none of them, or it is junk. A matched stretch is filed only when it changes something.
  3. One background-model call reviews the unmatched stretches with the pending groups. It drops a stretch, files it now, or holds it in a pending group. It also promotes groups that have built up into a real matter.
  4. Images in stretches headed for filing are converted on the Mac and described by the main model.
  5. Nano's background filer then edits or creates one note per matter.

  Senders are named from the Mac's Contacts, never by number. Nano's own conversation with the owner (`NANO_APPLE_MESSAGES_SELF`) and its 🤖 side-chat posts are never captured. Neither are codes, secrets or voice notes. Capture starts when enabled and does no backfill. `nano-messages kb` shows recent batches and what each stretch became. `kb-run` starts a batch now. Filed changes are logged in `<data>/capture/`.
- **Live controls.** The owner can use `Nano, pause replies`, `Nano, resume replies`, or `Nano, stop responding in this chat` in the originating chat. Pause leaves memory capture running. Stop removes the chat from the allowlist and stops automatic capture. A later owner mention enables it again. The same controls are available privately through main Nano.
- **Sending on the Mac.** The bridge forwards Nano's send request to `mac/send-agent.mjs` in the signed-in GUI session. Install it next to `bridge.mjs` and load a LaunchAgent with `LimitLoadToSessionType` = `Aqua`, `RunAtLoad`, `KeepAlive` and `ProgramArguments` = the guest's `node` and `send-agent.mjs`. Approve Automation once on the guest by running `printf '{"op":"ping"}\n' | nc -U ~/.local/share/nano-messages/send.sock` and clicking Allow on the console. The ping sends nothing.
- **Managing excluded chats.** The owner can ask Nano to run `nano-messages deny CHAT_ID`, `undeny CHAT_ID`, or `denied`. Changes take effect without restarting. Denying a chat skips future decisions and any reply or notification that has yet to begin delivery. A delivery already in progress can still finish. The owner can still read the chat on demand.
- Coverage is limited to new message rows that Messages syncs and `imsg` exposes. This stream tracks new messages rather than reactions, edits, and unsends. Reads show the current version of an available message.

## First live test

Enable the watcher and leave replies off initially. Send a direct iMessage and a group iMessage to the owner from another account, verify they appear in the guest, and check that `nano-messages status` shows the inbound count advance. Search for a unique phrase and read that message by ID. Send an image and a voice note and fetch their originals. Send a plain message, a fake OTP mentioning Nano, and a genuine request mentioning Nano. Only the genuine request should reach the decision model. Deny the test chat and verify that another direct mention produces no automatic decision. Send a message while the bridge is offline and confirm it arrives once after reconnecting. Test SMS and RCS separately if available.
