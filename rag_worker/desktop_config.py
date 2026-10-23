"""Private desktop configuration. Public projections deliberately omit credentials."""
import contextlib
from contextvars import ContextVar
import threading
import ipaddress
import json
import os
import re
import socket
import tempfile
import time
from urllib.parse import urlsplit

import httpx

from .storage import DATA


class DesktopError(Exception):
    """Only fixed, recovery-oriented messages belong in this exception."""


DEFAULTS = {"inference_mode": "local", "remote_url": "", "remote_token": "", "remote_consent": False}
PROCESSING_ERROR = "Processing failed. Check models, inference settings and source availability, then retry."
RECORDING_ERRORS = frozenset({
    PROCESSING_ERROR,
    "Source is missing. Select the recording again in Add recordings.",
    "Source changed since import. Add the changed recording again before processing.",
    "Recording could not be fully indexed. Check the source and retry processing.",
    "Download the required model in Models, then retry.",
    "Worker models are incompatible. Install the matching worker and pinned models.",
    "Worker returned invalid embeddings. Test its connection and retry.",
    "Worker returned invalid timestamps. Test its connection and retry.",
})


def public_recording_error(value, status):
    if value in RECORDING_ERRORS:
        return value
    if value == "FrameExtractionIncomplete":
        return "Some video frames could not be extracted. Check the recording and retry processing."
    return PROCESSING_ERROR if value or status == "error" else None


def private_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, name = tempfile.mkstemp(prefix=".archive-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def read_json(path, default):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def managed_settings():
    """Main-process broker: a separate launch credential, no proxy or redirects."""
    import urllib.request
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    origin = os.environ.get("SESSION_SEARCH_SETTINGS_ORIGIN", "")
    token = os.environ.get("SESSION_SEARCH_SETTINGS_TOKEN", "")
    try:
        parts = urlsplit(origin)
        if parts.scheme != "http" or parts.hostname != "127.0.0.1" or not parts.port or parts.path or not token:
            raise ValueError()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        request = urllib.request.Request(origin + "/settings", headers={"Authorization": "Bearer " + token})
        with opener.open(request, timeout=5) as response:
            raw = response.read(16385)
        if len(raw) > 16384:
            raise ValueError()
        value = json.loads(raw)
        if set(value) != set(DEFAULTS) or value["inference_mode"] not in {"local", "remote"} or not isinstance(value["remote_consent"], bool) or not isinstance(value["remote_url"], str) or not isinstance(value["remote_token"], str):
            raise ValueError()
        value["remote_url"] = normalise_worker_address(value["remote_url"])
        return value
    except Exception:
        raise DesktopError("Shared Settings are unavailable. Reopen MediaWell before using inference.") from None


_inference_snapshot = ContextVar("mediawell_inference_settings", default=None)


def config():
    snapshot = _inference_snapshot.get()
    if snapshot is not None:
        return dict(snapshot)
    if os.environ.get("SESSION_SEARCH_SETTINGS_ORIGIN"):
        return managed_settings()
    return DEFAULTS | read_json(DATA / "private-desktop-config.json", {})


def public_settings(value=None):
    value = config() if value is None else value
    return {k: value[k] for k in ("inference_mode", "remote_consent")} | {
        "remote_url": normalise_worker_address(value["remote_url"]),
        "remote_token_set": bool(value["remote_token"])}


def normalise_worker_address(value):
    """Canonical endpoint identity without DNS or a connection attempt."""
    if value == "":
        return ""
    try:
        if len(value) > 2048 or not re.fullmatch(r"https?://[^/?#\s]+/?", value, flags=re.IGNORECASE):
            raise ValueError()
        parts = urlsplit(value)
        if (not parts.hostname or parts.username is not None or parts.password is not None
                or parts.query or parts.fragment or parts.path not in {"", "/"}):
            raise ValueError()
        # Match the HTTP client's modern IDNA handling; builtin IDNA2003
        # aliases faß to fass and can send an existing bearer to another host.
        host = httpx.URL(value).raw_host.decode("ascii").lower()
        try:
            host = ipaddress.ip_address(host).compressed
        except ValueError:
            pass
        if ":" in host:
            host = "[" + host + "]"
        port = parts.port
        suffix = "" if port is None or port == (443 if parts.scheme == "https" else 80) else ":" + str(port)
        return parts.scheme + "://" + host + suffix
    except (ValueError, UnicodeError, httpx.InvalidURL):
        raise DesktopError("Enter an HTTPS address, or a private HTTP worker address, without credentials or paths.") from None


def remote_url(value):
    """Permit HTTP only to private/loopback/operator-controlled LAN destinations."""
    value = normalise_worker_address(value)
    try:
        parts = urlsplit(value)
        if not parts.hostname or parts.scheme not in {"http", "https"}:
            raise ValueError()
        port = parts.port if parts.port is not None else (443 if parts.scheme == "https" else 80)
        addresses = [ipaddress.ip_address(row[4][0]) for row in
                     socket.getaddrinfo(parts.hostname, port, type=socket.SOCK_STREAM)]
        if not addresses:
            raise ValueError()
        # CGNAT includes Tailscale's private 100.64/10 addresses.
        private = lambda ip: ip.is_private or ip.is_loopback or ip in ipaddress.ip_network("100.64.0.0/10")
        if parts.scheme == "http" and not all(private(ip) for ip in addresses):
            raise ValueError()
        if any(ip.is_unspecified or ip.is_multicast for ip in addresses):
            raise ValueError()
        return value
    except (ValueError, OSError):
        raise DesktopError("Enter an HTTPS address, or a private HTTP worker address, without credentials or paths.") from None


def candidate_settings(payload):
    value = config()
    value["remote_url"] = normalise_worker_address(value["remote_url"])
    payload = dict(payload)
    if payload.get("remote_url") is not None:
        payload["remote_url"] = normalise_worker_address(payload["remote_url"])
        if payload["remote_url"] != value["remote_url"]:
            if payload.get("remote_token") is None:
                value["remote_token"] = ""
            if payload.get("remote_consent") is None:
                value["remote_consent"] = False
    value.update({k: v for k, v in payload.items() if v is not None and k in DEFAULTS})
    if value["inference_mode"] not in {"local", "remote"}:
        raise DesktopError("Choose local inference or another machine.")
    if value["remote_url"]:
        value["remote_url"] = remote_url(value["remote_url"])
    if len(value["remote_token"]) > 4096 or any(c in value["remote_token"] for c in "\r\n"):
        raise DesktopError("Enter a valid worker credential.")
    if value["inference_mode"] == "remote" and (not value["remote_consent"] or not value["remote_url"] or not value["remote_token"]):
        raise DesktopError("Provide the worker address and credential, and consent to the disclosed transfers.")
    return value


def save_settings(value):
    if os.environ.get("SESSION_SEARCH_SETTINGS_ORIGIN"):
        raise DesktopError("Change inference in MediaWell Settings. Credentials are kept in secure storage.")
    value = value | {"remote_url": normalise_worker_address(value["remote_url"])}
    private_json(DATA / "private-desktop-config.json", value)
    history = read_json(DATA / "desktop-settings-history.json", [])
    history.append({"time": time.time(), "action": "inference-settings", **public_settings(value)})
    private_json(DATA / "desktop-settings-history.json", history[-100:])
    return public_settings(value)


_activity_lock = threading.RLock()
_activity_count = 0


@contextlib.contextmanager
def inference_settings():
    """Keep one credential and destination throughout a request or processing job."""
    if not os.environ.get("SESSION_SEARCH_SETTINGS_ORIGIN") or _inference_snapshot.get() is not None:
        yield
        return
    token = _inference_snapshot.set(dict(managed_settings()))
    try:
        yield
    finally:
        _inference_snapshot.reset(token)


@contextlib.contextmanager
def inference_activity():
    """Settings changes wait for outstanding searches and answers."""
    global _activity_count
    managed = bool(os.environ.get("SESSION_SEARCH_SETTINGS_ORIGIN"))
    with inference_settings():
        if managed:
            with _activity_lock:
                private_json(DATA / "desktop-inference-active.json", {"pid": os.getpid(), "count": _activity_count + 1})
                _activity_count += 1
        try:
            yield
        finally:
            if managed:
                with _activity_lock:
                    _activity_count -= 1
                    private_json(DATA / "desktop-inference-active.json", {"pid": os.getpid(), "count": _activity_count})
