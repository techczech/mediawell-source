"""Authentication and bounded request bodies without reflecting private input."""
import secrets

from starlette.responses import JSONResponse


class PrivateRequestMiddleware:
    def __init__(self, app, token, hosts=None, origins=None, max_bytes=16 * 1024 * 1024):
        self.app, self.token = app, token
        self.hosts, self.origins, self.max_bytes = hosts, origins, max_bytes

    async def __call__(self, scope, receive, send):
        if scope["type"] not in {"http", "websocket"}:
            return await self.app(scope, receive, send)
        headers = {k.decode("latin1").lower(): v.decode("latin1") for k, v in scope.get("headers", [])}
        auth = headers.get("authorization", "").encode("utf-8")
        code = 401 if not secrets.compare_digest(auth, ("Bearer " + self.token).encode("utf-8")) else 0
        if self.hosts is not None and headers.get("host") not in self.hosts:
            code = 403
        if headers.get("origin") and (self.origins is None or headers["origin"] not in self.origins):
            code = 403
        if scope["type"] == "websocket":
            return await send({"type": "websocket.close", "code": 1008})
        if code:
            return await JSONResponse({"detail": "Unauthorised request."}, status_code=code)(scope, receive, send)
        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body.extend(message.get("body", b""))
            if len(body) > self.max_bytes:
                return await JSONResponse({"detail": "Request is too large."}, status_code=413)(scope, receive, send)
            if not message.get("more_body"):
                break
        consumed = False

        async def replay():
            nonlocal consumed
            if not consumed:
                consumed = True
                return {"type": "http.request", "body": bytes(body), "more_body": False}
            return await receive()

        await self.app(scope, replay, send)
