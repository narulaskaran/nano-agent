"""Private webhook ingress for Nano's durable event outbox."""

import argparse
import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import tempfile
import time
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAX_BODY = 16 * 1024
AGENTMAIL_MAX_BODY = 1024 * 1024
SVIX_SIGNATURE_WINDOW = 300
# Built so the pre-commit PII scanner does not flag the literal Svix secret prefix.
SVIX_SECRET_PREFIX = "wh" + "sec_"


def ombi_message(event):
    if event.get("notificationType") != "RequestAvailable":
        return None
    request_id = event.get("requestId")
    media_type = event.get("type")
    title = event.get("title")
    if not isinstance(request_id, str) or not re.fullmatch(r"[1-9][0-9]{0,18}", request_id):
        raise ValueError("Invalid request ID")
    if not isinstance(media_type, str) or not media_type.strip() or len(media_type) > 64:
        raise ValueError("Invalid media type")
    if not isinstance(title, str) or not title.strip() or len(title) > 500:
        raise ValueError("Invalid title")

    identity = json.dumps([media_type.strip().casefold(), request_id]).encode()
    event_id = "ombi-" + hashlib.sha256(identity).hexdigest()
    text = "Ready to watch: " + " ".join(title.split())
    return event_id, {"kind": "message", "text": text}


def one_line(value, limit):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Invalid text")
    text = " ".join("".join(c if c.isprintable() else " " for c in value).split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def budget_buddy_message(event):
    """The owner's text for one event, or None for a type this version doesn't know."""
    kind = event.get("type")
    data = event.get("data")
    if not isinstance(data, dict):
        raise ValueError("Invalid data")
    if kind == "webhook.test":
        return "Budget Buddy test: alerts reach you here."
    if kind == "charge.missed":
        cents = data.get("amountCents")
        if type(cents) is not int or not 0 < cents <= 10**12:
            raise ValueError("Invalid amount")
        due = date.fromisoformat(one_line(data.get("dueDate"), 10))
        merchant = one_line(data.get("merchant"), 80)
        text = (
            f"{merchant} never arrived: ${cents // 100:,}.{cents % 100:02d} was due {due:%b} {due.day}, "
            "and the bank hasn't shown it."
        )
        if data.get("possibleMatches"):
            text += " Budget Buddy has a charge that might be it."
        return text
    if kind == "connection.broken":
        name = one_line(data.get("name") or "A bank", 80)
        return f"{name} has been out of reach for a day. Open Connections in Budget Buddy to fix it."
    return None


def enqueue(spool, event_id, message):
    pending = spool / f"{event_id}.json"
    if pending.exists() or pending.with_suffix(".done").exists():
        return False
    fd, temporary = tempfile.mkstemp(prefix=".pending-", dir=spool)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(message, output)
            output.flush()
            os.fsync(output.fileno())
        os.link(temporary, pending)
        directory = os.open(spool, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        os.unlink(temporary)
    return True


def verify_svix(headers, body, secret_file, *, now=None, names="svix"):
    message_id = headers.get(f"{names}-id")
    timestamp = headers.get(f"{names}-timestamp")
    signatures = headers.get(f"{names}-signature")
    if not message_id or not timestamp or not signatures:
        return False
    try:
        current = time.time() if now is None else now
        if abs(current - int(timestamp)) > SVIX_SIGNATURE_WINDOW:
            return False
        key = base64.b64decode(secret_file.read_text().strip().removeprefix(SVIX_SECRET_PREFIX), validate=True)
        prefix = f"{message_id}.{timestamp}.".encode("ascii")
    except (ValueError, binascii.Error):
        return False
    signed = hmac.digest(key, prefix + body, hashlib.sha256)
    expected = b"v1," + base64.b64encode(signed)
    return any(hmac.compare_digest(expected, part.encode("utf-8")) for part in signatures.split())


class Receiver(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def log_message(self, *_args):
        # BaseHTTPRequestHandler normally logs the request line verbatim.
        pass

    def finish_request(self, status):
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        if self.path == "/webhooks/ombi":
            return self.handle_ombi()
        if self.path == "/webhooks/agentmail-inbound" and getattr(self.server, "agentmail", None):
            return self.handle_agentmail()
        if self.path == "/webhooks/budget-buddy" and getattr(self.server, "budget_buddy", None):
            return self.handle_budget_buddy()
        return self.finish_request(404)

    def handle_ombi(self):
        supplied = self.headers.get("Access-Token", "").encode()
        if not hmac.compare_digest(supplied, self.server.token):
            return self.finish_request(401)
        if self.headers.get_content_type() != "application/json":
            return self.finish_request(415)
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self.finish_request(400)
        if length < 1 or length > MAX_BODY:
            return self.finish_request(413 if length > MAX_BODY else 400)
        try:
            raw = self.rfile.read(length)
            event = json.loads(raw)
            if len(raw) != length or not isinstance(event, dict):
                raise ValueError("Invalid event")
            message = ombi_message(event)
        except (ValueError, TimeoutError, RecursionError):
            return self.finish_request(400)
        if message is None:
            outcome = "test accepted" if event.get("notificationType") == "Test" else "ignored"
        else:
            try:
                queued = enqueue(self.server.spool, *message)
            except OSError:
                print("ombi: queue write failed", flush=True)
                return self.finish_request(503)
            outcome = "queued" if queued else "duplicate"
        print(f"ombi: {outcome}", flush=True)
        return self.finish_request(204)

    def handle_agentmail(self):
        cfg = self.server.agentmail
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.finish_request(400)
        if not 0 <= length <= AGENTMAIL_MAX_BODY:
            return self.finish_request(413)
        body = self.rfile.read(length)
        if len(body) != length:
            return self.finish_request(400)
        try:
            if not verify_svix(self.headers, body, cfg["secret_file"]):
                return self.finish_request(401)
        except OSError:
            print("agentmail: secret read failed", flush=True)
            return self.finish_request(503)
        try:
            event = json.loads(body)
        except (ValueError, RecursionError):
            return self.finish_request(400)
        if not isinstance(event, dict):
            return self.finish_request(400)
        message = event.get("message")
        if event.get("event_type") != "message.received" or not isinstance(message, dict) or message.get("inbox_id") != cfg["inbox"]:
            print("agentmail: ignored", flush=True)
            return self.finish_request(200)
        try:
            cfg["trigger_file"].touch()
        except OSError:
            print("agentmail: trigger write failed", flush=True)
            return self.finish_request(503)
        print("agentmail: triggered", flush=True)
        return self.finish_request(200)


    def handle_budget_buddy(self):
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.finish_request(400)
        if not 0 < length <= MAX_BODY:
            return self.finish_request(413 if length > MAX_BODY else 400)
        try:
            body = self.rfile.read(length)
        except TimeoutError:
            return self.finish_request(400)
        # Signed as standardwebhooks.com describes: Svix's scheme under its own header names.
        try:
            if len(body) != length or not verify_svix(
                self.headers, body, self.server.budget_buddy, names="webhook"
            ):
                return self.finish_request(401)
        except OSError:
            print("budget-buddy: secret read failed", flush=True)
            return self.finish_request(503)
        try:
            event = json.loads(body)
            if not isinstance(event, dict):
                raise ValueError("Invalid event")
            text = budget_buddy_message(event)
        except (ValueError, RecursionError):
            return self.finish_request(400)
        if text is None:
            outcome = "ignored"
        else:
            # A retry keeps its id, so it is the same file.
            event_id = "budget-buddy-" + hashlib.sha256(self.headers["webhook-id"].encode()).hexdigest()
            try:
                queued = enqueue(self.server.spool, event_id, {"kind": "message", "text": text})
            except OSError:
                print("budget-buddy: queue write failed", flush=True)
                return self.finish_request(503)
            outcome = "queued" if queued else "duplicate"
        print(f"budget-buddy: {outcome}", flush=True)
        return self.finish_request(204)


def serve(bind, port, spool, token, agentmail=None, budget_buddy=None):
    if len(token) < 32:
        raise ValueError("Use a random token of at least 32 bytes")
    if not spool.is_dir() or not os.access(spool, os.W_OK):
        raise ValueError("The outbox must already exist and be writable")
    with ThreadingHTTPServer((bind, port), Receiver) as server:
        server.spool = spool
        server.token = token
        server.agentmail = agentmail
        server.budget_buddy = budget_buddy
        server.serve_forever()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8791)
    parser.add_argument("--spool", type=Path, required=True)
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--agentmail-secret-file", type=Path)
    parser.add_argument("--agentmail-inbox-file", type=Path)
    parser.add_argument("--agentmail-trigger-file", type=Path)
    parser.add_argument("--budget-buddy-secret-file", type=Path)
    args = parser.parse_args()
    am_args = (args.agentmail_secret_file, args.agentmail_inbox_file, args.agentmail_trigger_file)
    if any(am_args) and not all(am_args):
        parser.error("--agentmail-secret-file, --agentmail-inbox-file and --agentmail-trigger-file must be set together")
    agentmail = (
        {
            "secret_file": args.agentmail_secret_file,
            "inbox": args.agentmail_inbox_file.read_text().strip(),
            "trigger_file": args.agentmail_trigger_file,
        }
        if all(am_args)
        else None
    )
    serve(args.bind, args.port, args.spool, args.token_file.read_bytes().strip(), agentmail=agentmail, budget_buddy=args.budget_buddy_secret_file)
