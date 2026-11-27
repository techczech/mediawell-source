"""Synchronous HTTP exchange for model adapters."""
import json
import socket
import threading
import time

import httpx

MAX_ANSWER_BYTES = 8 * 1024 * 1024


class NoAnswer(Exception):
    """Nothing usable came back. Its text is never shown."""


def exchange(base, method, path, *, headers=None, payload=None, seconds=600, check=None, transport=None, raw_limit=None):
    """Send one request to a caller-validated origin and relative route.

    Return the status and parsed JSON (or bytes if raw_limit is set). With a
    guard, return 4xx statuses without reading their bodies. The guard runs on
    the caller thread and its exceptions propagate. The caller owns request
    authority, headers and status interpretation.

    Bound the whole exchange, including headers and a trickling body. The
    worker's socket is shut at the deadline or when the guard raises. A
    transport failure raises NoAnswer without server or transport details.
    """
    answers, sockets, late = [], [], threading.Event()

    def trace(name, info):
        """httpcore names each connection as it is made, so it can be shut before a response starts."""
        if name in ('connection.connect_tcp.complete', 'connection.start_tls.complete') and info.get('return_value') is not None:
            sockets.append(info['return_value'].get_extra_info('socket'))
            if late.is_set():
                _shut(sockets)

    def perform():
        try:
            answers.append(_fetch(base, method, path, headers, payload, seconds, time.monotonic() + seconds, trace,
                                  strict=check is not None, transport=transport, raw_limit=raw_limit))
        except Exception:  # noqa: BLE001 - its text may carry anything the server or the transport held
            pass
    if check:
        check()
    worker = threading.Thread(target=perform, daemon=True)
    end = time.monotonic() + seconds
    worker.start()
    try:
        while worker.is_alive() and time.monotonic() < end:
            worker.join(min(0.1 if check else seconds, max(0, end - time.monotonic())))
            if check:
                check()
    finally:
        if worker.is_alive():
            late.set()
            _shut(sockets)
            worker.join(1)
    if not answers:
        raise NoAnswer
    return answers[0]


def _shut(sockets):
    for sock in list(sockets):
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def _fetch(base, method, path, headers, payload, seconds, end, trace, *, strict=False, transport=None, raw_limit=None):
    with httpx.Client(base_url=base, timeout=httpx.Timeout(seconds, connect=min(seconds, 10)), trust_env=False,
                      follow_redirects=False, transport=transport) as client:
        with client.stream(method, path, headers=headers, extensions={'trace': trace}, **({} if payload is None else {'json': payload})) as response:
            if strict and 400 <= response.status_code < 500:
                return response.status_code, None
            if (strict or raw_limit is not None) and (300 <= response.status_code < 400 or 'location' in response.headers
                           or response.headers.get('content-encoding', 'identity') != 'identity'):
                raise NoAnswer
            raw, total = [], 0
            for chunk in response.iter_bytes():
                total += len(chunk)
                if total > (MAX_ANSWER_BYTES if raw_limit is None else raw_limit) or time.monotonic() > end:
                    raise NoAnswer
                raw.append(chunk)
            status = response.status_code
    if raw_limit is not None:
        return status, b''.join(raw)
    try:
        return status, json.loads(b''.join(raw))
    except ValueError:
        return status, None
