"""Private desktop configuration. Public projections deliberately omit credentials."""
import copy
import contextlib
from contextvars import ContextVar
import threading
import ipaddress
import json
import math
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
        value = json.loads(path.read_text())
    except (OSError, ValueError):
        return default
    # Container defaults also describe the saved format expected by their callers.
    if isinstance(default, (dict, list)) and not isinstance(value, type(default)):
        return default
    return value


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
        from .inference_routes import ROLE_DEFAULTS
        if not set(DEFAULTS) <= set(value) or set(value) - (set(DEFAULTS) | set(ROLE_DEFAULTS)) or value["inference_mode"] not in {"local", "remote"} or not isinstance(value["remote_consent"], bool) or not isinstance(value["remote_url"], str) or not isinstance(value["remote_token"], str):
            raise ValueError()
        value["remote_url"] = normalise_worker_address(value["remote_url"])
        return validate_role_settings(value)
    except Exception:
        raise DesktopError("Shared Settings are unavailable. Reopen MultiWell before using inference.") from None


_inference_snapshot = ContextVar("mediawell_inference_settings", default=None)


def config():
    snapshot = _inference_snapshot.get()
    if snapshot is not None:
        return copy.deepcopy(snapshot)
    if os.environ.get("SESSION_SEARCH_SETTINGS_ORIGIN"):
        return managed_settings()
    from .inference_routes import ROLE_DEFAULTS
    return DEFAULTS | ROLE_DEFAULTS | read_json(DATA / "private-desktop-config.json", {})


def public_settings(value=None):
    value = config() if value is None else value
    from .inference_routes import public_routes
    return {k: value[k] for k in ("inference_mode", "remote_consent")} | {
        "remote_url": normalise_worker_address(value["remote_url"]),
        "remote_token_set": bool(value["remote_token"]),
        **{k: v for k, v in value.items() if (k.endswith("_route") or k.endswith("_consent") or k in {"ollama_url", "ollama_model", "ollama_digest"})},
        "ollama_token_set": bool(value.get("ollama_token")),
        "routes": public_routes(value)}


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


def validate_role_settings(value):
    from .inference_routes import ROLE_DEFAULTS, ROLES
    value = DEFAULTS | ROLE_DEFAULTS | value
    for role in ROLES:
        if value[role + '_route'] not in {'inherit', 'local', 'worker', 'ollama'} or type(value[role + '_consent']) is not bool:
            raise DesktopError('Choose valid role destinations and transfer consent in Settings.')
    value['ollama_url'] = normalise_worker_address(value['ollama_url'])
    if not isinstance(value['ollama_model'], str) or len(value['ollama_model']) > 256:
        raise DesktopError('Enter a valid Ollama model name.')
    if not isinstance(value['ollama_digest'], str) or value['ollama_digest'] and not re.fullmatch('[a-f0-9]{64}', value['ollama_digest']):
        raise DesktopError('Test the Ollama model to pin its SHA-256 identity.')
    for key in ('remote_token', 'ollama_token'):
        if not isinstance(value[key], str) or len(value[key]) > 4096 or any(c in value[key] for c in "\r\n\0"):
            raise DesktopError('Enter a valid server credential.')
    return value


def candidate_settings(payload, probe=False):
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
            for role in ('transcription', 'embedding', 'generation'):
                if value[role + '_route'] == 'worker':
                    value[role + '_consent'] = False
    from .inference_routes import ROLE_DEFAULTS, ROLES
    if payload.get('ollama_url') is not None:
        payload['ollama_url'] = normalise_worker_address(payload['ollama_url'])
    for role in ROLES:
        if payload.get(role + '_route', value[role + '_route']) != value[role + '_route']:
            value[role + '_consent'] = False
            if payload.get(role + '_route') == 'inherit':
                value['remote_consent'] = False
    if any(payload.get(k, value[k]) != value[k] for k in ('ollama_url', 'ollama_model', 'ollama_digest')):
        value['generation_consent'] = False
        if not (probe and payload.get('ollama_digest') == '' and not value['generation_consent'] and all(payload.get(k, value[k]) == value[k] for k in ('ollama_url', 'ollama_model'))):
            value['ollama_token'] = ''
    value.update({k: v for k, v in payload.items() if v is not None and k in (DEFAULTS | ROLE_DEFAULTS)})
    value = validate_role_settings(value)
    if value["inference_mode"] not in {"local", "remote"}:
        raise DesktopError("Choose local inference or another machine.")
    if value["remote_url"] and any(value[role + "_route"] == "worker" or value[role + "_route"] == "inherit" and value["inference_mode"] == "remote" for role in ROLES):
        value["remote_url"] = remote_url(value["remote_url"])
    if len(value["remote_token"]) > 4096 or any(c in value["remote_token"] for c in "\r\n"):
        raise DesktopError("Enter a valid worker credential.")
    if not probe and value["inference_mode"] == "remote" and any(value[role + "_route"] == "inherit" for role in ROLES) and (not value["remote_consent"] or not value["remote_url"] or not value["remote_token"]):
        raise DesktopError("Provide the worker address and credential, and consent to the disclosed transfers.")
    return value


SETTINGS_HISTORY = 'desktop-settings-history.json'


def settings_history(path, *, for_write=False):
    try:
        entries = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return []
    except (OSError, ValueError, RecursionError):
        entries = None
    if isinstance(entries, list):
        def readable(entry):
            if not isinstance(entry, dict):
                return False
            moment = entry.get('time', 0)
            return type(moment) is int or (type(moment) is float and math.isfinite(moment))

        usable = [entry for entry in entries if readable(entry)]
        if not for_write or len(usable) == len(entries):
            return usable
    if for_write:
        raise DesktopError(
            f'MultiWell could not read the settings history ({SETTINGS_HISTORY}). '
            'Restore this file from a backup, then try again.'
        )
    return []


def save_settings(value):
    if os.environ.get("SESSION_SEARCH_SETTINGS_ORIGIN"):
        raise DesktopError("Change inference in MultiWell Settings. Credentials are kept in secure storage.")
    value = value | {"remote_url": normalise_worker_address(value["remote_url"])}
    verified = validate_role_settings(value)
    history = settings_history(DATA / SETTINGS_HISTORY, for_write=True)
    history.append({"time": time.time(), "action": "inference-settings", **public_settings(value)})
    private_json(DATA / "private-desktop-config.json", verified)
    private_json(DATA / SETTINGS_HISTORY, history[-100:])
    return public_settings(value)


_activity_lock = threading.RLock()
_activity_count = 0


@contextlib.contextmanager
def inference_settings():
    """Keep one credential and destination throughout a request or processing job."""
    if _inference_snapshot.get() is not None:
        yield
        return
    token = _inference_snapshot.set(copy.deepcopy(config()))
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
