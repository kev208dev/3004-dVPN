from __future__ import annotations

import hmac
import ipaddress
import os
import re
import subprocess
import time
from pathlib import Path
from typing import Any

from fastapi import BackgroundTasks, Depends, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect, status
from fastapi.middleware.cors import CORSMiddleware

from .auth import (
    InMemoryRateLimiter,
    create_jwt,
    decode_jwt,
    generate_invite_code,
    get_or_create_secret,
    hash_password,
    verify_password,
)
from .db import ControlPlaneDB, utc_now_iso
from .schemas import (
    AgentRemovePeerRequest,
    AgentSyncPeerRequest,
    AuthResponse,
    BillingSettleRequest,
    BillingSettleResponse,
    BootstrapRequest,
    ChangePasswordRequest,
    ConnectRequest,
    ConnectResponse,
    CreateInviteRequest,
    CreateNodeRequest,
    DeleteAccountRequest,
    DesiredPeerOut,
    LoginRequest,
    NodeHeartbeatRequest,
    NodeHeartbeatResponse,
    NodeOut,
    PointLedgerItem,
    PointsSummaryResponse,
    RegisterRequest,
    UpdateUserPointsRequest,
    UpdateUserRoleRequest,
    UserOut,
    validate_dns_list,
    validate_endpoint,
    validate_ipv4_address,
    validate_ipv4_subnet,
)
from .relay import RelayHub
from .wireguard_driver import LocalWireGuardDriver, RemoteNodeAgentClient

P2P_NODE_TYPES = ("p2p_provider", "mysterium_p2p")

def _single_line(value: str) -> str:
    return " ".join("".join(ch if ch.isprintable() else " " for ch in value).split())

def _default_data_dir() -> Path:
    env_dir = os.environ.get("VPN3004_DATA_DIR")
    if env_dir:
        return Path(env_dir)
    sys_dir = Path("/opt/3004-vpn/data")
    if getattr(os, "geteuid", lambda: -1)() == 0 or os.access("/opt", os.W_OK):
        return sys_dir
    return Path(__file__).resolve().parent.parent / "data"

def create_app(data_dir: Path | None = None, wg_conf_path: Path | None = None) -> FastAPI:
    resolved_dir = Path(data_dir) if data_dir is not None else _default_data_dir()
    db = ControlPlaneDB(resolved_dir)
    jwt_secret = get_or_create_secret(resolved_dir)
    wg_driver = LocalWireGuardDriver(
        interface=os.environ.get("VPN3004_IFACE", "wg0"),
        wg_conf_path=wg_conf_path,
    )
    relay_hub = RelayHub()

    enable_docs = os.environ.get("VPN3004_ENABLE_DOCS") == "1"
    app = FastAPI(
        title="삼천포(3004) VPN Control Plane API",
        version="1.0.0",
        description="Multi-node WireGuard VPN Backend for Windows, macOS, Android, and iOS clients",
        docs_url="/docs" if enable_docs else None,
        redoc_url="/redoc" if enable_docs else None,
        openapi_url="/openapi.json" if enable_docs else None,
    )

    cors_env = os.environ.get("VPN3004_CORS_ORIGINS", "*").strip()
    allowed_origins = [o.strip() for o in cors_env.split(",") if o.strip()] or ["*"]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "Accept", "X-Node-Secret"],
    )

    @app.middleware("http")
    async def add_security_headers(request: Request, call_next: Any) -> Any:
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        if request.url.path.startswith("/api/v1/auth/") or request.url.path == "/api/v1/connect":
            response.headers["Cache-Control"] = "no-store"
        return response

    rate_limiter = InMemoryRateLimiter()
    app.state.db = db
    app.state.jwt_secret = jwt_secret
    app.state.wg_driver = wg_driver
    app.state.rate_limiter = rate_limiter

    def _client_ip(request: Request) -> str:
        forwarded = request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for")
        if forwarded:
            return forwarded.split(",")[0].strip()
        return request.client.host if request.client else "unknown"

    def _format_wait(seconds: int) -> str:
        if seconds >= 60:
            mins = (seconds + 59) // 60
            return f"약 {mins}분"
        return f"{seconds}초"

    def _check_rate_limit(key: str, limit: int, window_sec: int, action: str) -> None:
        wait = rate_limiter.retry_after(key, limit, window_sec)
        if wait is not None:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"{action} 시도가 너무 많습니다. {_format_wait(wait)} 후 다시 시도해 주세요.",
                headers={"Retry-After": str(wait)},
            )

    def _issue_user_token(row: Any) -> str:
        return create_jwt(
            {"sub": row["id"], "role": row["role"], "tv": int(row["token_version"])},
            jwt_secret,
        )

    INITIAL_SEED_POINTS = float(os.environ.get("VPN3004_INITIAL_POINTS", "1000.0"))
    BYTES_PER_POINT = max(1, int(os.environ.get("VPN3004_BYTES_PER_POINT", str(10 * 1024 * 1024))))
    MAX_NODE_RTT_MS = float(os.environ.get("VPN3004_MAX_RTT_MS", "200.0"))
    MAX_NODE_PACKET_LOSS_PCT = float(os.environ.get("VPN3004_MAX_LOSS_PCT", "5.0"))
    HEARTBEAT_TTL_SEC = float(os.environ.get("VPN3004_HEARTBEAT_TTL_SEC", "30.0"))

    def _row_to_user(row: Any) -> UserOut:
        return UserOut(
            id=row["id"],
            username=row["username"],
            role=row["role"],
            enabled=bool(row["enabled"]),
            points=round(float(row["points"]), 4),
            created_at=row["created_at"],
        )

    def _require_node_owner(row: Any, caller: dict[str, Any], detail: str) -> None:
        # Nodes without an owner (local, agent, orphaned) are managed by admins only.
        if caller["role"] != "admin" and row["provider_user_id"] != caller["id"]:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)

    def _evaluate_node_health(row: Any, now_ts: float) -> tuple[bool, str | None, int | None]:
        node_type = row["node_type"] if "node_type" in row.keys() else "wireguard"
        last_hb = row["last_heartbeat_at"] if "last_heartbeat_at" in row.keys() else None
        rtt = row["rtt_ms"] if "rtt_ms" in row.keys() else None
        loss = float(row["packet_loss_pct"] or 0.0) if "packet_loss_pct" in row.keys() else 0.0
        ago_sec = int(max(0.0, now_ts - float(last_hb))) if last_hb is not None else None

        is_p2p = node_type in ("p2p_provider", "mysterium_p2p")
        if not is_p2p and last_hb is None:
            return True, None, None
        if last_hb is None or (now_ts - float(last_hb)) > HEARTBEAT_TTL_SEC:
            return False, "stale_heartbeat", ago_sec
        if rtt is not None and float(rtt) > MAX_NODE_RTT_MS:
            return False, "high_rtt", ago_sec
        if loss > MAX_NODE_PACKET_LOSS_PCT:
            return False, "high_packet_loss", ago_sec
        return True, None, ago_sec

    def get_current_user(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        if not authorization or not authorization.lower().startswith("bearer "):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="로그인이 필요합니다.")
        token = authorization.split(" ", 1)[1].strip()
        try:
            payload = decode_jwt(token, jwt_secret)
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc)) from exc

        with db.conn() as c:
            row = c.execute("SELECT * FROM users WHERE id = ?", (payload.get("sub"),)).fetchone()
            if not row or not row["enabled"]:
                raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="비활성화되었거나 존재하지 않는 계정입니다.")
            token_ver = int(payload.get("tv", 1))
            if token_ver != int(row["token_version"]):
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="비밀번호 또는 보안 설정이 변경되어 세션이 만료되었습니다. 다시 로그인해 주세요.",
                )
            return dict(row)

    def require_admin(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
        if user["role"] != "admin":
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="관리자 권한이 필요합니다.")
        return user

    def verify_agent_secret(x_node_secret: str | None = Header(default=None)) -> None:
        expected = os.environ.get("VPN3004_AGENT_SECRET", "")
        if not expected or not x_node_secret or not hmac.compare_digest(x_node_secret, expected):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="유효하지 않은 노드 시크릿입니다.")

    @app.get("/")
    def index() -> dict[str, str]:
        info = {"service": "삼천포(3004) VPN API", "version": "1.0.0"}
        if enable_docs:
            info["docs"] = "/docs"
        return info

    @app.get("/api/v1/health")
    def health() -> dict[str, Any]:
        with db.conn() as c:
            user_count = c.execute("SELECT COUNT(*) AS cnt FROM users").fetchone()["cnt"]
        return {
            "status": "ok",
            "service": "3004-VPN",
            "bootstrap_required": user_count == 0,
            "ts": int(time.time() * 1000),
        }

    @app.get("/api/v1/ping")
    def ping() -> dict[str, Any]:
        return {"pong": True, "ts": int(time.time() * 1000)}

    @app.get("/api/v1/my-ip")
    def my_ip(request: Request) -> dict[str, str]:
        forwarded = request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for")
        ip = forwarded.split(",")[0].strip() if forwarded else (request.client.host if request.client else "unknown")
        return {"ip": ip}

    @app.post("/api/v1/auth/bootstrap", response_model=AuthResponse)
    def bootstrap_admin(req: BootstrapRequest, request: Request) -> AuthResponse:
        ip = _client_ip(request)
        _check_rate_limit(f"bootstrap:{ip}", limit=5, window_sec=600, action="초기 관리자 설정")
        rate_limiter.record(f"bootstrap:{ip}", window_sec=600)
        with db.conn() as c:
            cnt = c.execute("SELECT COUNT(*) AS cnt FROM users").fetchone()["cnt"]
            if cnt > 0:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="이미 초기 관리자가 설정되어 있습니다.")
            now = utc_now_iso()
            cur = c.execute(
                "INSERT INTO users (username, password_hash, role, enabled, points, created_at) VALUES (?, ?, 'admin', 1, ?, ?)",
                (req.username, hash_password(req.password), INITIAL_SEED_POINTS, now),
            )
            c.execute(
                """
                INSERT INTO point_ledger (
                    session_id, consumer_user_id, provider_user_id, node_id,
                    bytes_delta, points_delta, reason, is_self_dealing, created_at
                ) VALUES ('', NULL, ?, '', 0, ?, 'bootstrap_seed', 0, ?)
                """,
                (cur.lastrowid, INITIAL_SEED_POINTS, now),
            )
            row = c.execute("SELECT * FROM users WHERE id = ?", (cur.lastrowid,)).fetchone()
        token = _issue_user_token(row)
        return AuthResponse(access_token=token, user=_row_to_user(row))

    @app.post("/api/v1/auth/register", response_model=AuthResponse)
    def register(req: RegisterRequest, request: Request) -> AuthResponse:
        ip = _client_ip(request)
        _check_rate_limit(f"register:{ip}", limit=5, window_sec=600, action="회원가입")
        rate_limiter.record(f"register:{ip}", window_sec=600)
        code = req.invite_code.strip().upper()
        with db.conn() as c:
            inv = c.execute("SELECT * FROM invites WHERE code = ?", (code,)).fetchone()
            if not inv or inv["used_count"] >= inv["max_uses"]:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="유효하지 않거나 이미 사용 만료된 초대코드입니다.")
            if c.execute("SELECT 1 FROM users WHERE username = ?", (req.username,)).fetchone():
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="이미 사용 중인 아이디입니다.")

            now = utc_now_iso()
            cur = c.execute(
                "INSERT INTO users (username, password_hash, role, enabled, points, created_at) VALUES (?, ?, 'member', 1, ?, ?)",
                (req.username, hash_password(req.password), INITIAL_SEED_POINTS, now),
            )
            c.execute("UPDATE invites SET used_count = used_count + 1 WHERE id = ?", (inv["id"],))
            c.execute(
                """
                INSERT INTO point_ledger (
                    session_id, consumer_user_id, provider_user_id, node_id,
                    bytes_delta, points_delta, reason, is_self_dealing, created_at
                ) VALUES ('', NULL, ?, '', 0, ?, 'invite_seed', 0, ?)
                """,
                (cur.lastrowid, INITIAL_SEED_POINTS, now),
            )
            row = c.execute("SELECT * FROM users WHERE id = ?", (cur.lastrowid,)).fetchone()

        token = _issue_user_token(row)
        return AuthResponse(access_token=token, user=_row_to_user(row))

    @app.post("/api/v1/auth/login", response_model=AuthResponse)
    def login(req: LoginRequest, request: Request) -> AuthResponse:
        ip = _client_ip(request)
        acct_key = f"login:{ip}:{req.username.strip().lower()}"
        ip_key = f"login-ip:{ip}"
        _check_rate_limit(acct_key, limit=5, window_sec=300, action="로그인")
        _check_rate_limit(ip_key, limit=20, window_sec=300, action="로그인")

        with db.conn() as c:
            row = c.execute("SELECT * FROM users WHERE username = ?", (req.username,)).fetchone()
        if not row or not verify_password(req.password, row["password_hash"]):
            rate_limiter.record(acct_key, window_sec=300)
            rate_limiter.record(ip_key, window_sec=300)
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="아이디 또는 비밀번호가 올바르지 않습니다.")
        if not row["enabled"]:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="관리자에 의해 정지된 계정입니다.")

        rate_limiter.reset(acct_key)
        token = _issue_user_token(row)
        return AuthResponse(access_token=token, user=_row_to_user(row))

    @app.post("/api/v1/auth/change-password")
    def change_password(
        req: ChangePasswordRequest,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        pw_key = f"chgpw:{user['id']}"
        _check_rate_limit(pw_key, limit=5, window_sec=600, action="비밀번호 변경")
        if not verify_password(req.current_password, user["password_hash"]):
            rate_limiter.record(pw_key, window_sec=600)
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="현재 비밀번호가 일치하지 않습니다.")
        rate_limiter.reset(pw_key)
        with db.conn() as c:
            c.execute(
                "UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?",
                (hash_password(req.new_password), user["id"]),
            )
            row = c.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        new_token = _issue_user_token(row)
        return {"ok": True, "access_token": new_token}

    @app.get("/api/v1/me")
    def get_me(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
        with db.conn() as c:
            devices = [
                dict(r)
                for r in c.execute(
                    "SELECT id, node_id, device_uid, device_name, platform, assigned_ip, mode, enabled, updated_at "
                    "FROM devices WHERE user_id = ? ORDER BY id DESC",
                    (user["id"],),
                )
            ]
        return {"user": _row_to_user(user), "devices": devices}

    def _perform_delete_account(
        req: DeleteAccountRequest,
        user: dict[str, Any],
    ) -> dict[str, Any]:
        del_key = f"delacct:{user['id']}"
        _check_rate_limit(del_key, limit=5, window_sec=600, action="계정 삭제")
        if not verify_password(req.password, user["password_hash"]):
            rate_limiter.record(del_key, window_sec=600)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="비밀번호가 일치하지 않습니다.",
            )
        rate_limiter.reset(del_key)

        with db.conn() as c:
            if user["role"] == "admin":
                other_users = c.execute(
                    "SELECT COUNT(*) AS cnt FROM users WHERE id != ?",
                    (user["id"],),
                ).fetchone()["cnt"]
                other_admins = c.execute(
                    "SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND enabled = 1 AND id != ?",
                    (user["id"],),
                ).fetchone()["cnt"]
                if other_users > 0 and other_admins == 0:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="다른 사용자가 남아 있어 마지막 관리자 계정은 삭제할 수 없습니다. 먼저 다른 계정에 관리자 권한을 부여해 주세요.",
                    )

            dev_rows = c.execute(
                """
                SELECT d.public_key, n.is_local, n.agent_url, n.agent_secret
                FROM devices d
                JOIN nodes n ON n.id = d.node_id
                WHERE d.user_id = ?
                """,
                (user["id"],),
            ).fetchall()

            for row in dev_rows:
                try:
                    if row["is_local"]:
                        wg_driver.remove_peer(row["public_key"])
                    elif row["agent_url"]:
                        RemoteNodeAgentClient(row["agent_url"], row["agent_secret"]).remove_peer(row["public_key"])
                except Exception:
                    pass

            c.execute("UPDATE invites SET created_by = NULL WHERE created_by = ?", (user["id"],))
            # Remove the user's P2P nodes so they are not left behind without an owner.
            c.execute(
                "DELETE FROM nodes WHERE provider_user_id = ? AND is_local = 0 "
                "AND node_type IN ('p2p_provider', 'mysterium_p2p')",
                (user["id"],),
            )
            c.execute("DELETE FROM users WHERE id = ?", (user["id"],))

        return {"deleted": True, "username": user["username"]}

    @app.delete("/api/v1/me")
    def delete_me(
        req: DeleteAccountRequest,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        return _perform_delete_account(req, user)

    @app.post("/api/v1/auth/delete-account")
    def delete_account_post(
        req: DeleteAccountRequest,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        return _perform_delete_account(req, user)

    @app.get("/api/v1/my-devices")
    def list_my_devices(user: dict[str, Any] = Depends(get_current_user)) -> list[dict[str, Any]]:
        live_stats = wg_driver.get_live_stats()
        with db.conn() as c:
            rows = c.execute(
                """
                SELECT d.*, n.name AS node_name, n.region AS node_region, n.is_local
                FROM devices d
                JOIN nodes n ON n.id = d.node_id
                WHERE d.user_id = ?
                ORDER BY d.updated_at DESC, d.id DESC
                """,
                (user["id"],),
            ).fetchall()

        result: list[dict[str, Any]] = []
        for d in rows:
            st = live_stats.get(d["public_key"], {}) if d["is_local"] else {}
            result.append(
                {
                    "id": d["id"],
                    "node_id": d["node_id"],
                    "node_name": d["node_name"],
                    "node_region": d["node_region"],
                    "device_uid": d["device_uid"],
                    "device_name": d["device_name"],
                    "platform": d["platform"],
                    "assigned_ip": d["assigned_ip"],
                    "mode": d["mode"],
                    "enabled": bool(d["enabled"]),
                    "online": st.get("online", False) if d["enabled"] else False,
                    "handshake_ago_sec": st.get("handshake_ago_sec"),
                    "rx_bytes": st.get("rx_bytes", 0),
                    "tx_bytes": st.get("tx_bytes", 0),
                    "created_at": d["created_at"],
                    "updated_at": d["updated_at"],
                }
            )
        return result

    @app.delete("/api/v1/my-devices/{device_id}")
    def delete_my_device(device_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
        with db.conn() as c:
            row = c.execute(
                """
                SELECT d.*, n.is_local, n.agent_url, n.agent_secret
                FROM devices d
                JOIN nodes n ON n.id = d.node_id
                WHERE d.id = ? AND d.user_id = ?
                """,
                (device_id, user["id"]),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="해당 계정의 기기를 찾을 수 없습니다.")

            if row["is_local"]:
                wg_driver.remove_peer(row["public_key"])
            elif row["agent_url"]:
                RemoteNodeAgentClient(row["agent_url"], row["agent_secret"]).remove_peer(row["public_key"])
            c.execute("DELETE FROM devices WHERE id = ? AND user_id = ?", (device_id, user["id"]))
        return {"id": device_id, "deleted": True}

    @app.get("/api/v1/nodes", response_model=list[NodeOut])
    def list_nodes(
        include_unhealthy: bool = False,
        _: dict[str, Any] = Depends(get_current_user),
    ) -> list[NodeOut]:
        now_ts = time.time()
        with db.conn() as c:
            rows = c.execute(
                "SELECT * FROM nodes WHERE enabled = 1 ORDER BY is_local DESC, rtt_ms ASC NULLS LAST, created_at ASC"
            ).fetchall()
        result: list[NodeOut] = []
        for r in rows:
            healthy, _reason, ago_sec = _evaluate_node_health(r, now_ts)
            if not include_unhealthy and not healthy:
                continue
            ep = r["endpoint"]
            host, port_str = ep.rsplit(":", 1) if ":" in ep else (ep, "51820")
            try:
                port_num = int(port_str)
            except ValueError:
                port_num = 51820
            norm_type = "p2p_provider" if r["node_type"] in ("p2p_provider", "mysterium_p2p") else r["node_type"]
            result.append(
                NodeOut(
                    id=r["id"],
                    name=r["name"],
                    region=r["region"],
                    country_flag=r["country_flag"],
                    host=host,
                    port=port_num,
                    endpoint=ep,
                    subnet=r["subnet"],
                    is_local=bool(r["is_local"]),
                    enabled=bool(r["enabled"]),
                    node_type=norm_type,
                    provider_user_id=r["provider_user_id"],
                    public_key=r["public_key"] if "public_key" in r.keys() else "",
                    myst_identity=r["myst_identity"],
                    rtt_ms=r["rtt_ms"],
                    bandwidth_up_mbps=r["bandwidth_up_mbps"],
                    bandwidth_down_mbps=r["bandwidth_down_mbps"],
                    packet_loss_pct=float(r["packet_loss_pct"] or 0.0),
                    last_heartbeat_ago_sec=ago_sec,
                    healthy=healthy,
                )
            )
        return result

    @app.get("/api/v1/points/me", response_model=PointsSummaryResponse)
    def get_my_points(user: dict[str, Any] = Depends(get_current_user)) -> PointsSummaryResponse:
        uid = int(user["id"])
        with db.conn() as c:
            u_row = c.execute("SELECT id, username, points FROM users WHERE id = ?", (uid,)).fetchone()
            rows = c.execute(
                """
                SELECT * FROM point_ledger
                WHERE consumer_user_id = ? OR provider_user_id = ?
                ORDER BY id DESC
                LIMIT 50
                """,
                (uid, uid),
            ).fetchall()
        return PointsSummaryResponse(
            user_id=u_row["id"],
            username=u_row["username"],
            points=round(float(u_row["points"]), 4),
            bytes_per_point=BYTES_PER_POINT,
            ledger=[
                PointLedgerItem(
                    id=r["id"],
                    session_id=r["session_id"],
                    consumer_user_id=r["consumer_user_id"],
                    provider_user_id=r["provider_user_id"],
                    node_id=r["node_id"],
                    bytes_delta=int(r["bytes_delta"]),
                    points_delta=round(float(r["points_delta"]), 4),
                    reason=r["reason"],
                    is_self_dealing=bool(r["is_self_dealing"]),
                    created_at=r["created_at"],
                )
                for r in rows
            ],
        )

    @app.post("/api/v1/billing/settle", response_model=BillingSettleResponse)
    @app.post("/billing/settle", response_model=BillingSettleResponse)
    def settle_billing(
        req: BillingSettleRequest,
        caller: dict[str, Any] = Depends(get_current_user),
    ) -> BillingSettleResponse:
        provider_id = int(req.provider_user_id or caller["id"])
        if caller["role"] != "admin" and provider_id != int(caller["id"]):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="다른 제공자 계정 대신 정산을 요청할 수 없습니다.",
            )

        total_bytes = int(req.bytes_sent_delta) + int(req.bytes_received_delta)
        if total_bytes == 0 and req.delta_bytes:
            total_bytes = int(req.delta_bytes)
        points_cost = round(total_bytes / BYTES_PER_POINT, 4) if total_bytes > 0 else 0.0
        now = utc_now_iso()

        with db.immediate_conn() as c:
            prov_row = c.execute("SELECT id, points FROM users WHERE id = ? AND enabled = 1", (provider_id,)).fetchone()
            if not prov_row:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="제공자 계정을 찾을 수 없습니다.")

            if req.consumer_user_id is not None:
                cons_row = c.execute(
                    "SELECT id, points FROM users WHERE id = ? AND enabled = 1",
                    (req.consumer_user_id,),
                ).fetchone()
            elif req.consumer_username:
                cons_row = c.execute(
                    "SELECT id, points FROM users WHERE username = ? AND enabled = 1",
                    (req.consumer_username.strip(),),
                ).fetchone()
            else:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="consumer_user_id 또는 consumer_username이 필요합니다.",
                )

            if not cons_row:
                return BillingSettleResponse(
                    action="STOP",
                    reason="consumer_not_found",
                    bytes_settled=0,
                    points_transferred=0.0,
                    consumer_points=0.0,
                    provider_points=round(float(prov_row["points"]), 4),
                    self_dealing_blocked=False,
                )

            consumer_id = int(cons_row["id"])
            consumer_pts = round(float(cons_row["points"]), 4)
            provider_pts = round(float(prov_row["points"]), 4)

            if consumer_id == provider_id:
                c.execute(
                    """
                    INSERT INTO point_ledger (
                        session_id, consumer_user_id, provider_user_id, node_id,
                        bytes_delta, points_delta, reason, is_self_dealing, created_at
                    ) VALUES (?, ?, ?, ?, ?, 0.0, 'self_dealing_zero', 1, ?)
                    """,
                    (req.session_id, consumer_id, provider_id, req.node_id, total_bytes, now),
                )
                return BillingSettleResponse(
                    action="CONTINUE",
                    reason="self_dealing_zero",
                    bytes_settled=total_bytes,
                    points_transferred=0.0,
                    consumer_points=consumer_pts,
                    provider_points=provider_pts,
                    self_dealing_blocked=True,
                )

            # Only charge consumers who have a device on a node this provider owns.
            billable = c.execute(
                """
                SELECT 1
                FROM devices d
                JOIN nodes n ON n.id = d.node_id
                WHERE n.id = ? AND n.provider_user_id = ?
                  AND n.node_type IN ('p2p_provider', 'mysterium_p2p')
                  AND d.user_id = ? AND d.enabled = 1
                """,
                (req.node_id, provider_id, consumer_id),
            ).fetchone()
            if not billable:
                return BillingSettleResponse(
                    action="STOP",
                    reason="consumer_not_connected",
                    bytes_settled=0,
                    points_transferred=0.0,
                    consumer_points=0.0,
                    provider_points=provider_pts,
                    self_dealing_blocked=False,
                )

            if consumer_pts <= 0.0 or (points_cost > 0.0 and consumer_pts < points_cost):
                partial = round(max(0.0, consumer_pts), 4)
                if partial > 0.0:
                    c.execute("UPDATE users SET points = 0.0 WHERE id = ?", (consumer_id,))
                    c.execute("UPDATE users SET points = ROUND(points + ?, 4) WHERE id = ?", (partial, provider_id))
                    provider_pts = round(provider_pts + partial, 4)
                c.execute(
                    """
                    INSERT INTO point_ledger (
                        session_id, consumer_user_id, provider_user_id, node_id,
                        bytes_delta, points_delta, reason, is_self_dealing, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, 'insufficient_points_stop', 0, ?)
                    """,
                    (req.session_id, consumer_id, provider_id, req.node_id, total_bytes, partial, now),
                )
                return BillingSettleResponse(
                    action="STOP",
                    reason="insufficient_points",
                    bytes_settled=total_bytes,
                    points_transferred=partial,
                    consumer_points=0.0,
                    provider_points=provider_pts,
                    self_dealing_blocked=False,
                )

            if points_cost > 0.0:
                c.execute("UPDATE users SET points = ROUND(points - ?, 4) WHERE id = ?", (points_cost, consumer_id))
                c.execute("UPDATE users SET points = ROUND(points + ?, 4) WHERE id = ?", (points_cost, provider_id))
                consumer_pts = round(consumer_pts - points_cost, 4)
                provider_pts = round(provider_pts + points_cost, 4)

            c.execute(
                """
                INSERT INTO point_ledger (
                    session_id, consumer_user_id, provider_user_id, node_id,
                    bytes_delta, points_delta, reason, is_self_dealing, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'traffic_settle', 0, ?)
                """,
                (req.session_id, consumer_id, provider_id, req.node_id, total_bytes, points_cost, now),
            )

        return BillingSettleResponse(
            action="CONTINUE",
            reason="settled",
            bytes_settled=total_bytes,
            points_transferred=points_cost,
            consumer_points=consumer_pts,
            provider_points=provider_pts,
            self_dealing_blocked=False,
        )

    @app.post("/api/v1/nodes/heartbeat", response_model=NodeHeartbeatResponse)
    @app.post("/nodes/heartbeat", response_model=NodeHeartbeatResponse)
    def report_node_heartbeat(
        req: NodeHeartbeatRequest,
        caller: dict[str, Any] = Depends(get_current_user),
    ) -> NodeHeartbeatResponse:
        now_ts = time.time()
        now_iso = utc_now_iso()
        display_name = (req.name or f"{req.region.upper()} · P2P {caller['username']}").strip()

        with db.conn() as c:
            existing = c.execute("SELECT * FROM nodes WHERE id = ?", (req.node_id,)).fetchone()
            if existing:
                _require_node_owner(existing, caller, "다른 사용자의 노드에 하트비트를 보고할 수 없습니다.")
                if existing["is_local"] or existing["node_type"] not in P2P_NODE_TYPES:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="P2P 노드가 아닌 서버 노드의 ID는 사용할 수 없습니다.",
                    )
                c.execute(
                    """
                    UPDATE nodes
                    SET name = ?, region = ?, country_flag = ?, endpoint = ?,
                        subnet = ?, server_ip = ?,
                        node_type = 'p2p_provider', provider_user_id = ?,
                        public_key = ?, myst_identity = ?,
                        rtt_ms = ?, bandwidth_up_mbps = ?, bandwidth_down_mbps = ?,
                        packet_loss_pct = ?, last_heartbeat_at = ?, enabled = 1
                    WHERE id = ?
                    """,
                    (
                        display_name,
                        req.region.upper(),
                        req.country_flag,
                        req.endpoint.strip(),
                        req.subnet.strip(),
                        req.server_ip.strip(),
                        caller["id"],
                        req.public_key.strip(),
                        req.myst_identity,
                        req.rtt_ms,
                        req.bandwidth_up_mbps,
                        req.bandwidth_down_mbps,
                        req.packet_loss_pct,
                        now_ts,
                        req.node_id,
                    ),
                )
            else:
                c.execute(
                    """
                    INSERT INTO nodes (
                        id, name, region, country_flag, endpoint, subnet, server_ip, dns,
                        is_local, enabled, node_type, provider_user_id, public_key, myst_identity,
                        rtt_ms, bandwidth_up_mbps, bandwidth_down_mbps, packet_loss_pct,
                        last_heartbeat_at, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, '1.1.1.1, 8.8.8.8',
                              0, 1, 'p2p_provider', ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        req.node_id,
                        display_name,
                        req.region.upper(),
                        req.country_flag,
                        req.endpoint.strip(),
                        req.subnet.strip(),
                        req.server_ip.strip(),
                        caller["id"],
                        req.public_key.strip(),
                        req.myst_identity,
                        req.rtt_ms,
                        req.bandwidth_up_mbps,
                        req.bandwidth_down_mbps,
                        req.packet_loss_pct,
                        now_ts,
                        now_iso,
                    ),
                )
            updated = c.execute("SELECT * FROM nodes WHERE id = ?", (req.node_id,)).fetchone()
            peer_rows = c.execute(
                """
                SELECT d.id AS device_id, d.user_id, u.username, d.device_name,
                       d.public_key, d.preshared_key, d.assigned_ip
                FROM devices d
                JOIN users u ON u.id = d.user_id
                WHERE d.node_id = ? AND d.enabled = 1 AND u.enabled = 1
                  AND (u.points > 0 OR u.id = ?)
                ORDER BY d.id ASC
                """,
                (req.node_id, caller["id"]),
            ).fetchall()

        healthy, filtered_reason, _ = _evaluate_node_health(updated, now_ts)
        desired_peers = [
            DesiredPeerOut(
                device_id=int(pr["device_id"]),
                user_id=int(pr["user_id"]),
                username=str(pr["username"]),
                device_name=str(pr["device_name"]),
                public_key=str(pr["public_key"]),
                preshared_key=str(pr["preshared_key"] or ""),
                assigned_ip=str(pr["assigned_ip"]),
            )
            for pr in peer_rows
        ]
        return NodeHeartbeatResponse(
            node_id=req.node_id,
            healthy=healthy,
            filtered_reason=filtered_reason,
            rtt_ms=req.rtt_ms,
            packet_loss_pct=req.packet_loss_pct,
            ts=int(now_ts * 1000),
            desired_peers=desired_peers,
        )

    @app.post("/api/v1/nodes/{node_id}/offline")
    @app.post("/nodes/{node_id}/offline")
    def set_node_offline(
        node_id: str,
        caller: dict[str, Any] = Depends(get_current_user),
    ) -> dict[str, Any]:
        with db.conn() as c:
            existing = c.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
            if not existing:
                return {"node_id": node_id, "offline": True}
            _require_node_owner(existing, caller, "다른 사용자의 노드를 오프라인으로 변경할 수 없습니다.")
            c.execute("UPDATE nodes SET enabled = 0, last_heartbeat_at = 0 WHERE id = ?", (node_id,))
        return {"node_id": node_id, "offline": True}

    def _reconcile_local_node() -> dict[str, int]:
        with db.conn() as c:
            rows = c.execute(
                """
                SELECT d.public_key, d.preshared_key, d.assigned_ip, d.device_name, u.username
                FROM devices d
                JOIN users u ON u.id = d.user_id
                JOIN nodes n ON n.id = d.node_id
                WHERE n.is_local = 1 AND d.enabled = 1 AND u.enabled = 1
                ORDER BY d.id ASC
                """
            ).fetchall()
        managed = [
            {
                "public_key": r["public_key"],
                "preshared_key": r["preshared_key"] or "",
                "assigned_ip": r["assigned_ip"],
                "label": f"{r['username']}:{r['device_name']}",
            }
            for r in rows
        ]
        return wg_driver.reconcile_authoritative_peers(managed)

    _reconcile_local_node()

    def _allocate_ip_for_node(c: Any, node_row: Any) -> str:
        net = ipaddress.ip_network(node_row["subnet"], strict=False)
        used = {node_row["server_ip"]}
        used.update(
            r["assigned_ip"]
            for r in c.execute("SELECT assigned_ip FROM devices WHERE node_id = ?", (node_row["id"],))
        )

        for host in net.hosts():
            ip_str = str(host)
            if ip_str not in used:
                return ip_str
        raise HTTPException(status_code=status.HTTP_507_INSUFFICIENT_STORAGE, detail="해당 노드에 남는 VPN IP가 없습니다.")

    @app.post("/api/v1/connect", response_model=ConnectResponse)
    def connect_device(
        req: ConnectRequest,
        background_tasks: BackgroundTasks,
        user: dict[str, Any] = Depends(get_current_user),
    ) -> ConnectResponse:
        with db.conn() as c:
            node = c.execute("SELECT * FROM nodes WHERE id = ? AND enabled = 1", (req.node_id,)).fetchone()
            if not node:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="선택한 VPN 노드를 찾을 수 없습니다.")

            # Rows stored before input validation existed may still be unsafe to put in a config.
            node = dict(node)
            try:
                node["endpoint"] = validate_endpoint(node["endpoint"])
                node["subnet"] = validate_ipv4_subnet(node["subnet"])
                node["server_ip"] = validate_ipv4_address(node["server_ip"])
                node["dns"] = validate_dns_list(node["dns"])
            except ValueError as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="이 노드의 접속 정보가 올바르지 않아 연결할 수 없습니다.",
                ) from exc
            node["name"] = _single_line(node["name"])
            node["region"] = _single_line(node["region"])

            existing = c.execute(
                "SELECT * FROM devices WHERE user_id = ? AND node_id = ? AND device_uid = ?",
                (user["id"], node["id"], req.device_uid),
            ).fetchone()

            if existing and not existing["enabled"]:
                raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="관리자에 의해 사용이 일시 정지된 기기입니다.")

            assigned_ip = existing["assigned_ip"] if existing else _allocate_ip_for_node(c, node)
            old_pub = existing["public_key"] if existing else None
            psk = (existing["preshared_key"] if existing and existing["preshared_key"] else None) or wg_driver.generate_preshared_key()

            if req.client_public_key:
                priv_key = None
                pub_key = req.client_public_key.strip()
            else:
                priv_key, pub_key = wg_driver.generate_keypair()

            label = f"{user['username']}:{req.device_name}"
            is_p2p_node = node["node_type"] in ("p2p_provider", "mysterium_p2p")
            if node["is_local"]:
                wg_driver.upsert_peer(
                    pub_key,
                    assigned_ip,
                    label=label,
                    old_public_key=None,
                    preshared_key=psk,
                )
                server_pub = wg_driver.get_server_public_key()
                if old_pub and old_pub != pub_key:
                    def _deferred_remove(stale_key: str) -> None:
                        time.sleep(2.5)
                        wg_driver.remove_peer(stale_key)

                    background_tasks.add_task(_deferred_remove, old_pub)
            elif is_p2p_node:
                if node["provider_user_id"] != user["id"] and float(user["points"]) <= 0.0:
                    raise HTTPException(
                        status_code=status.HTTP_402_PAYMENT_REQUIRED,
                        detail="보유 포인트가 부족하여 P2P 노드에 연결할 수 없습니다. 공유 모드로 포인트를 적립해 주세요.",
                    )
                server_pub = (node["public_key"] if "public_key" in node.keys() else "").strip()
                if not server_pub:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="이 P2P 노드에 WireGuard 공개키가 아직 등록되지 않았습니다.",
                    )
                ep_check = (node["endpoint"] or "").strip()
                if not ep_check or ep_check.startswith("p2p:") or ep_check.endswith(":0"):
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="이 P2P 노드의 외부 접속 주소(endpoint)가 아직 준비되지 않았습니다.",
                    )
            else:
                agent = RemoteNodeAgentClient(node["agent_url"], node["agent_secret"])
                server_pub = agent.sync_peer(
                    pub_key,
                    assigned_ip,
                    label=label,
                    old_public_key=old_pub,
                    preshared_key=psk,
                )

            now = utc_now_iso()
            if existing:
                c.execute(
                    """
                    UPDATE devices
                    SET device_name = ?, platform = ?, public_key = ?, preshared_key = ?, mode = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (req.device_name, req.platform, pub_key, psk, req.mode, now, existing["id"]),
                )
                device_id = existing["id"]
            else:
                cur = c.execute(
                    """
                    INSERT INTO devices (
                        user_id, node_id, device_uid, device_name, platform,
                        assigned_ip, public_key, preshared_key, mode, enabled, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                    """,
                    (
                        user["id"],
                        node["id"],
                        req.device_uid,
                        req.device_name,
                        req.platform,
                        assigned_ip,
                        pub_key,
                        psk,
                        req.mode,
                        now,
                        now,
                    ),
                )
                device_id = int(cur.lastrowid)

        allowed_ips = "0.0.0.0/0, ::/0" if req.mode == "full" else node["subnet"]
        dns_line = f"DNS = {node['dns']}\n" if req.mode == "full" else ""
        priv_placeholder = priv_key or "<CLIENT_LOCAL_PRIVATE_KEY>"
        config_text = (
            f"# 삼천포(3004) VPN | {node['name']} ({node['region']}) | {req.device_name}\n"
            f"[Interface]\n"
            f"PrivateKey = {priv_placeholder}\n"
            f"Address = {assigned_ip}/32\n"
            f"{dns_line}\n"
            f"[Peer]\n"
            f"PublicKey = {server_pub}\n"
            f"PresharedKey = {psk}\n"
            f"Endpoint = {node['endpoint']}\n"
            f"AllowedIPs = {allowed_ips}\n"
            f"PersistentKeepalive = 25\n"
        )
        return ConnectResponse(
            device_id=device_id,
            node_id=node["id"],
            node_name=node["name"],
            region=node["region"],
            assigned_ip=assigned_ip,
            dns=node["dns"],
            endpoint=node["endpoint"],
            server_public_key=server_pub,
            allowed_ips=allowed_ips,
            client_private_key=priv_key,
            client_public_key=pub_key,
            preshared_key=psk,
            config=config_text,
        )

    _TUNNEL_URL_RE = re.compile(r"https://[a-zA-Z0-9.-]+\.(?:trycloudflare\.com|lhr\.life)")

    def _get_onboarding_tunnel_state() -> dict[str, Any]:
        if os.environ.get("VPN3004_MOCK_WG") == "1":
            return {"active": False, "url": None}
        try:
            svc_name = "3004-dvpn-tunnel.service"
            st = subprocess.run(
                ["systemctl", "is-active", svc_name],
                capture_output=True,
                text=True,
                timeout=2,
            )
            if not (st.returncode == 0 and st.stdout.strip() == "active"):
                svc_name = "3004-vpn-tunnel.service"
                st = subprocess.run(
                    ["systemctl", "is-active", svc_name],
                    capture_output=True,
                    text=True,
                    timeout=2,
                )
            active = st.returncode == 0 and st.stdout.strip() == "active"
            if not active:
                return {"active": False, "url": None}
            logs = subprocess.run(
                ["journalctl", "-u", svc_name, "-b", "-n", "100", "--no-pager"],
                capture_output=True,
                text=True,
                timeout=3,
            )
            matches = _TUNNEL_URL_RE.findall(logs.stdout or "")
            return {"active": True, "url": matches[-1] if matches else None}
        except Exception:
            return {"active": False, "url": None}

    @app.post("/api/v1/admin/tunnel/restart")
    def admin_restart_onboarding_tunnel(_: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
        if os.environ.get("VPN3004_MOCK_WG") == "1":
            return {"active": True, "url": "https://mock-onboarding-tunnel.trycloudflare.com"}
        unit_path = Path("/etc/systemd/system/3004-vpn-tunnel.service")
        cf_bin = "/usr/bin/cloudflared" if Path("/usr/bin/cloudflared").exists() else "/usr/local/bin/cloudflared"
        if Path(cf_bin).exists():
            unit_path.write_text(
                "[Unit]\n"
                "Description=External HTTPS Onboarding Tunnel for 3004-VPN API\n"
                "After=3004-vpn-api.service\n"
                "Wants=3004-vpn-api.service\n\n"
                "[Service]\n"
                "Type=simple\n"
                f"ExecStart={cf_bin} tunnel --no-autoupdate --url http://127.0.0.1:8000\n"
                "Restart=always\n"
                "RestartSec=5\n\n"
                "[Install]\n"
                "WantedBy=multi-user.target\n",
                encoding="utf-8",
            )
            subprocess.run(["systemctl", "daemon-reload"], check=False, timeout=5)
            subprocess.run(["systemctl", "enable", "3004-vpn-tunnel.service"], check=False, timeout=5)
            subprocess.run(["systemctl", "restart", "3004-vpn-tunnel.service"], check=False, timeout=8)
            for _ in range(10):
                time.sleep(0.5)
                cur = _get_onboarding_tunnel_state()
                if cur["active"] and cur["url"]:
                    return cur

        unit_path.write_text(
            "[Unit]\n"
            "Description=External HTTPS Onboarding Tunnel (localhost.run) for 3004-VPN API\n"
            "After=3004-vpn-api.service\n"
            "Wants=3004-vpn-api.service\n\n"
            "[Service]\n"
            "Type=simple\n"
            "ExecStart=/usr/bin/ssh -T -o StrictHostKeyChecking=accept-new -o ExitOnForwardFailure=yes -o ServerAliveInterval=25 -R 80:127.0.0.1:8000 nokey@localhost.run\n"
            "Restart=always\n"
            "RestartSec=5\n\n"
            "[Install]\n"
            "WantedBy=multi-user.target\n",
            encoding="utf-8",
        )
        subprocess.run(["systemctl", "daemon-reload"], check=False, timeout=5)
        subprocess.run(["systemctl", "enable", "3004-vpn-tunnel.service"], check=False, timeout=5)
        subprocess.run(["systemctl", "restart", "3004-vpn-tunnel.service"], check=False, timeout=8)
        for _ in range(12):
            time.sleep(0.5)
            cur = _get_onboarding_tunnel_state()
            if cur["active"] and cur["url"]:
                return cur
        return _get_onboarding_tunnel_state()

    @app.get("/api/v1/admin/overview")
    def admin_overview(_: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
        live_stats = wg_driver.get_live_stats()
        with db.conn() as c:
            users = [_row_to_user(r).model_dump() for r in c.execute("SELECT * FROM users ORDER BY id ASC")]
            invites = [dict(r) for r in c.execute("SELECT * FROM invites ORDER BY id DESC")]
            nodes = [
                {
                    "id": r["id"],
                    "name": r["name"],
                    "region": r["region"],
                    "country_flag": r["country_flag"],
                    "endpoint": r["endpoint"],
                    "subnet": r["subnet"],
                    "is_local": bool(r["is_local"]),
                    "enabled": bool(r["enabled"]),
                }
                for r in c.execute("SELECT * FROM nodes ORDER BY is_local DESC, created_at ASC")
            ]
            dev_rows = c.execute(
                """
                SELECT d.*, u.username, n.name AS node_name, n.is_local
                FROM devices d
                JOIN users u ON u.id = d.user_id
                JOIN nodes n ON n.id = d.node_id
                ORDER BY d.id DESC
                """
            ).fetchall()

        devices = []
        for d in dev_rows:
            st = live_stats.get(d["public_key"], {}) if d["is_local"] else {}
            devices.append(
                {
                    "id": d["id"],
                    "username": d["username"],
                    "node_id": d["node_id"],
                    "node_name": d["node_name"],
                    "device_name": d["device_name"],
                    "platform": d["platform"],
                    "assigned_ip": d["assigned_ip"],
                    "mode": d["mode"],
                    "enabled": bool(d["enabled"]),
                    "online": st.get("online", False) if d["enabled"] else False,
                    "handshake_ago_sec": st.get("handshake_ago_sec"),
                    "rx_bytes": st.get("rx_bytes", 0),
                    "tx_bytes": st.get("tx_bytes", 0),
                    "updated_at": d["updated_at"],
                }
            )
        return {
            "users": users,
            "invites": invites,
            "nodes": nodes,
            "devices": devices,
            "onboarding_tunnel": _get_onboarding_tunnel_state(),
        }

    @app.post("/api/v1/admin/users/{user_id}/role")
    def admin_update_user_role(
        user_id: int,
        req: UpdateUserRoleRequest,
        admin: dict[str, Any] = Depends(require_admin),
    ) -> dict[str, Any]:
        if user_id == admin["id"] and req.role != "admin":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="본인 계정의 관리자 권한은 해제할 수 없습니다.",
            )
        with db.conn() as c:
            row = c.execute("SELECT id, username, role FROM users WHERE id = ?", (user_id,)).fetchone()
            if not row:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="사용자를 찾을 수 없습니다.")
            c.execute("UPDATE users SET role = ? WHERE id = ?", (req.role, user_id))
        return {"id": user_id, "username": row["username"], "role": req.role}

    @app.post("/api/v1/admin/users/{user_id}/points")
    def admin_update_user_points(
        user_id: int,
        req: UpdateUserPointsRequest,
        admin: dict[str, Any] = Depends(require_admin),
    ) -> dict[str, Any]:
        with db.conn() as c:
            row = c.execute("SELECT id, username, points FROM users WHERE id = ?", (user_id,)).fetchone()
            if not row:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="사용자를 찾을 수 없습니다.")
            old_points = round(float(row["points"]), 4)
            new_points = round(req.amount, 4) if req.mode == "set" else round(old_points + req.amount, 4)
            if new_points < 0.0:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="포인트는 0 미만으로 설정할 수 없습니다.",
                )
            delta = round(new_points - old_points, 4)
            reason_note = f"admin:{admin['username']}:{req.reason}" if req.reason else f"admin:{admin['username']}:adjust"
            now = utc_now_iso()
            c.execute("UPDATE users SET points = ? WHERE id = ?", (new_points, user_id))
            consumer_uid = user_id if delta < 0 else None
            provider_uid = user_id if delta >= 0 else None
            c.execute(
                """
                INSERT INTO point_ledger (
                    consumer_user_id, provider_user_id, bytes_delta, points_delta, reason, is_self_dealing, created_at
                ) VALUES (?, ?, 0, ?, ?, 0, ?)
                """,
                (consumer_uid, provider_uid, delta, reason_note, now),
            )
        return {
            "id": user_id,
            "username": row["username"],
            "old_points": old_points,
            "points": new_points,
            "delta": delta,
            "mode": req.mode,
            "reason": reason_note,
        }

    @app.post("/api/v1/admin/invites")
    def admin_create_invite(
        req: CreateInviteRequest,
        admin: dict[str, Any] = Depends(require_admin),
    ) -> dict[str, Any]:
        code = generate_invite_code()
        now = utc_now_iso()
        with db.conn() as c:
            c.execute(
                "INSERT INTO invites (code, memo, max_uses, used_count, created_by, created_at) VALUES (?, ?, ?, 0, ?, ?)",
                (code, req.memo.strip(), req.max_uses, admin["id"], now),
            )
        return {"code": code, "memo": req.memo.strip(), "max_uses": req.max_uses, "used_count": 0, "created_at": now}

    @app.post("/api/v1/admin/devices/{device_id}/toggle")
    def admin_toggle_device(device_id: int, _: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
        with db.conn() as c:
            row = c.execute(
                """
                SELECT d.*, u.username, n.is_local, n.agent_url, n.agent_secret
                FROM devices d
                JOIN users u ON u.id = d.user_id
                JOIN nodes n ON n.id = d.node_id
                WHERE d.id = ?
                """,
                (device_id,),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="기기를 찾을 수 없습니다.")

            new_enabled = 0 if row["enabled"] else 1
            label = f"{row['username']}:{row['device_name']}"
            psk = row["preshared_key"] or None
            if row["is_local"]:
                if new_enabled:
                    wg_driver.upsert_peer(row["public_key"], row["assigned_ip"], label=label, preshared_key=psk)
                else:
                    wg_driver.remove_peer(row["public_key"])
            elif row["agent_url"]:
                agent = RemoteNodeAgentClient(row["agent_url"], row["agent_secret"])
                if new_enabled:
                    agent.sync_peer(row["public_key"], row["assigned_ip"], label=label, preshared_key=psk)
                else:
                    agent.remove_peer(row["public_key"])

            c.execute("UPDATE devices SET enabled = ?, updated_at = ? WHERE id = ?", (new_enabled, utc_now_iso(), device_id))
        return {"id": device_id, "enabled": bool(new_enabled)}

    @app.delete("/api/v1/admin/devices/{device_id}")
    def admin_delete_device(device_id: int, _: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
        with db.conn() as c:
            row = c.execute(
                """
                SELECT d.*, n.is_local, n.agent_url, n.agent_secret
                FROM devices d
                JOIN nodes n ON n.id = d.node_id
                WHERE d.id = ?
                """,
                (device_id,),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="기기를 찾을 수 없습니다.")

            if row["is_local"]:
                wg_driver.remove_peer(row["public_key"])
            elif row["agent_url"]:
                RemoteNodeAgentClient(row["agent_url"], row["agent_secret"]).remove_peer(row["public_key"])
            c.execute("DELETE FROM devices WHERE id = ?", (device_id,))
        return {"id": device_id, "deleted": True}

    @app.post("/api/v1/admin/reconcile")
    def admin_reconcile_peers(_: dict[str, Any] = Depends(require_admin)) -> dict[str, int]:
        return _reconcile_local_node()

    @app.post("/api/v1/admin/nodes")
    def admin_add_node(req: CreateNodeRequest, _: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
        now = utc_now_iso()
        with db.conn() as c:
            if c.execute("SELECT 1 FROM nodes WHERE id = ?", (req.id,)).fetchone():
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="이미 존재하는 노드 ID입니다.")
            c.execute(
                """
                INSERT INTO nodes (
                    id, name, region, country_flag, endpoint, subnet, server_ip, dns,
                    is_local, agent_url, agent_secret, enabled, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?)
                """,
                (
                    req.id,
                    req.name,
                    req.region.upper(),
                    req.country_flag,
                    req.endpoint,
                    req.subnet,
                    req.server_ip,
                    req.dns,
                    req.agent_url,
                    req.agent_secret,
                    now,
                ),
            )
        return {"id": req.id, "name": req.name, "region": req.region.upper()}

    @app.get("/agent/v1/info", dependencies=[Depends(verify_agent_secret)])
    def agent_info() -> dict[str, Any]:
        return {"server_public_key": wg_driver.get_server_public_key(), "stats": wg_driver.get_live_stats()}

    @app.post("/agent/v1/peers/sync", dependencies=[Depends(verify_agent_secret)])
    def agent_sync_peer(req: AgentSyncPeerRequest) -> dict[str, str]:
        wg_driver.upsert_peer(
            req.public_key,
            req.assigned_ip,
            label=req.device_label,
            preshared_key=req.preshared_key,
        )
        return {"status": "ok", "server_public_key": wg_driver.get_server_public_key()}

    @app.post("/agent/v1/peers/remove", dependencies=[Depends(verify_agent_secret)])
    def agent_remove_peer(req: AgentRemovePeerRequest) -> dict[str, str]:
        wg_driver.remove_peer(req.public_key)
        return {"status": "ok"}

    def _authenticate_ws_user(ws: WebSocket) -> dict[str, Any] | None:
        token = (ws.query_params.get("token") or "").strip()
        if not token:
            auth = ws.headers.get("authorization") or ""
            if auth.lower().startswith("bearer "):
                token = auth.split(" ", 1)[1].strip()
        if not token:
            return None
        try:
            payload = decode_jwt(token, jwt_secret)
        except ValueError:
            return None
        with db.conn() as c:
            row = c.execute("SELECT * FROM users WHERE id = ?", (payload.get("sub"),)).fetchone()
            if not row or not row["enabled"]:
                return None
            if int(payload.get("tv", 1)) != int(row["token_version"]):
                return None
            return dict(row)

    @app.get("/api/v1/relay/status/{node_id}")
    def relay_node_status(node_id: str, _: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
        return {
            "node_id": node_id,
            "relay_online": relay_hub.is_provider_online(node_id),
            **relay_hub.stats(),
        }

    @app.websocket("/api/v1/relay/provider/{node_id}")
    async def relay_provider_ws(ws: WebSocket, node_id: str) -> None:
        user = _authenticate_ws_user(ws)
        if not user:
            await ws.close(code=4401, reason="Unauthorized")
            return
        with db.conn() as c:
            node = c.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
            if node and node["provider_user_id"] != user["id"] and user["role"] != "admin":
                await ws.close(code=4403, reason="Forbidden")
                return

        await ws.accept()
        await relay_hub.register_provider(node_id, ws)
        try:
            while True:
                msg = await ws.receive()
                if msg.get("type") == "websocket.disconnect":
                    break
                data = msg.get("bytes")
                if data:
                    await relay_hub.forward_to_consumer(node_id, data)
                else:
                    text = msg.get("text")
                    if text == "ping":
                        await ws.send_text("pong")
                    elif text and text.startswith("{"):
                        await relay_hub.forward_signal_to_consumer(node_id, text)
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            await relay_hub.unregister_provider(node_id, ws)

    @app.websocket("/api/v1/relay/consumer/{node_id}")
    async def relay_consumer_ws(ws: WebSocket, node_id: str) -> None:
        user = _authenticate_ws_user(ws)
        if not user:
            await ws.close(code=4401, reason="Unauthorized")
            return
        with db.conn() as c:
            node = c.execute("SELECT * FROM nodes WHERE id = ? AND enabled = 1", (node_id,)).fetchone()
            if not node:
                await ws.close(code=4404, reason="Node not found")
                return
            if node["provider_user_id"] != user["id"] and float(user["points"]) <= 0.0:
                await ws.close(code=4402, reason="Insufficient points")
                return

        if not relay_hub.is_provider_online(node_id):
            await ws.close(code=4404, reason="Provider relay offline")
            return

        await ws.accept()
        session_id = relay_hub.register_consumer(node_id, ws)
        if session_id is None:
            await ws.close(code=4404, reason="Provider relay offline")
            return
        try:
            while True:
                msg = await ws.receive()
                if msg.get("type") == "websocket.disconnect":
                    break
                data = msg.get("bytes")
                if data:
                    await relay_hub.forward_to_provider(node_id, session_id, data)
                else:
                    text = msg.get("text")
                    if text == "ping":
                        await ws.send_text("pong")
                    elif text and text.startswith("{"):
                        await relay_hub.forward_signal_to_provider(node_id, session_id, text)
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            relay_hub.unregister_consumer(node_id, session_id)

    return app

app = create_app()
