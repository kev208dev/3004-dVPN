from __future__ import annotations

import json
import struct
from typing import Any

from fastapi import WebSocket

_HEADER_STRUCT = struct.Struct("!I")
MAX_WG_PACKET_BYTES = 2048
MAX_SIGNAL_BYTES = 2048

class RelayHub:

    def __init__(self) -> None:
        self._providers: dict[str, WebSocket] = {}
        self._consumers: dict[str, dict[int, WebSocket]] = {}
        self._next_session_id: int = 1

    def is_provider_online(self, node_id: str) -> bool:
        return node_id in self._providers

    async def register_provider(self, node_id: str, ws: WebSocket) -> None:
        old = self._providers.get(node_id)
        self._providers[node_id] = ws
        if old is not None and old is not ws:
            try:
                await old.close(code=4000, reason="Replaced by newer provider relay connection")
            except Exception:
                pass

    async def unregister_provider(self, node_id: str, ws: WebSocket) -> None:
        if self._providers.get(node_id) is ws:
            self._providers.pop(node_id, None)
            peers = list(self._consumers.pop(node_id, {}).values())
            for cws in peers:
                try:
                    await cws.close(code=4404, reason="Provider disconnected")
                except Exception:
                    pass

    def register_consumer(self, node_id: str, ws: WebSocket) -> int | None:
        if node_id not in self._providers:
            return None
        session_id = self._next_session_id
        self._next_session_id = (self._next_session_id % 0x7FFFFFFF) + 1
        self._consumers.setdefault(node_id, {})[session_id] = ws
        return session_id

    def unregister_consumer(self, node_id: str, session_id: int) -> None:
        bucket = self._consumers.get(node_id)
        if bucket is not None:
            bucket.pop(session_id, None)
            if not bucket:
                self._consumers.pop(node_id, None)

    async def forward_to_provider(self, node_id: str, session_id: int, payload: bytes) -> bool:
        if not payload or len(payload) > MAX_WG_PACKET_BYTES:
            return False
        pws = self._providers.get(node_id)
        if pws is None:
            return False
        frame = _HEADER_STRUCT.pack(session_id) + payload
        try:
            await pws.send_bytes(frame)
            return True
        except Exception:
            return False

    async def forward_to_consumer(self, node_id: str, frame: bytes) -> bool:
        if len(frame) <= _HEADER_STRUCT.size or len(frame) > (_HEADER_STRUCT.size + MAX_WG_PACKET_BYTES):
            return False
        (session_id,) = _HEADER_STRUCT.unpack_from(frame, 0)
        bucket = self._consumers.get(node_id)
        if not bucket:
            return False
        cws = bucket.get(session_id)
        if cws is None:
            return False
        try:
            await cws.send_bytes(frame[_HEADER_STRUCT.size :])
            return True
        except Exception:
            return False

    async def forward_signal_to_provider(self, node_id: str, session_id: int, raw_text: str) -> bool:
        if not raw_text or len(raw_text) > MAX_SIGNAL_BYTES:
            return False
        pws = self._providers.get(node_id)
        if pws is None:
            return False
        try:
            payload = json.loads(raw_text)
        except Exception:
            return False
        if not isinstance(payload, dict) or not isinstance(payload.get("type"), str):
            return False
        payload["session_id"] = session_id
        try:
            await pws.send_text(json.dumps(payload, separators=(",", ":")))
            return True
        except Exception:
            return False

    async def forward_signal_to_consumer(self, node_id: str, raw_text: str) -> bool:
        if not raw_text or len(raw_text) > MAX_SIGNAL_BYTES:
            return False
        try:
            payload = json.loads(raw_text)
        except Exception:
            return False
        if not isinstance(payload, dict) or not isinstance(payload.get("type"), str):
            return False
        session_id = payload.get("session_id")
        if not isinstance(session_id, int):
            return False
        bucket = self._consumers.get(node_id)
        if not bucket:
            return False
        cws = bucket.get(session_id)
        if cws is None:
            return False
        try:
            await cws.send_text(json.dumps(payload, separators=(",", ":")))
            return True
        except Exception:
            return False

    def stats(self) -> dict[str, Any]:
        return {
            "online_providers": len(self._providers),
            "active_consumer_sessions": sum(len(v) for v in self._consumers.values()),
        }
