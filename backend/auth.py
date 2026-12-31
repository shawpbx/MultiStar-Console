"""
MultiStarConsole Server-Side Authentication & Session Manager (FastAPI)

Features:
- Per-user scrypt password hashing (N=16384, r=8, p=1, dklen=32) with random 16-byte salt
- Constant-time credential verification
- Environment override via MULTISTAR_ADMIN_PASSWORD / MULTISTAR_ADMIN_USER
- Atomic first-run admin setup/claim persisted with 0600 permissions when env password is unset
- Server-verified Bearer session tokens (only SHA-256 token digests stored in memory)
- Per-IP login rate limiting (10 failed attempts per 5 minutes)
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

USERNAME_RE = re.compile(r"^[a-zA-Z0-9._-]{3,32}$")
CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")

SCRYPT_N = 16384
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_DKLEN = 32

SESSION_TTL_SEC = 12 * 3600
SESSION_MAX_AGE_SEC = 24 * 3600
MAX_SESSIONS = 256
RATE_WINDOW_SEC = 300
RATE_MAX_FAILURES = 10


class AuthError(Exception):
    def __init__(self, detail: str, status_code: int = 400) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


def _hash_password(password: str, salt_hex: str | None = None) -> tuple[str, str]:
    salt = bytes.fromhex(salt_hex) if salt_hex else secrets.token_bytes(16)
    derived = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        dklen=SCRYPT_DKLEN,
    )
    return salt.hex(), derived.hex()


def _verify_password_hash(password: str, salt_hex: str, expected_hash_hex: str) -> bool:
    try:
        _, actual_hex = _hash_password(password, salt_hex)
        return hmac.compare_digest(actual_hex, expected_hash_hex)
    except Exception:
        return False


def _digest_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _validate_username(raw: Any) -> str:
    val = str(raw or "").strip()
    if not USERNAME_RE.match(val):
        raise AuthError("Username must be 3–32 characters (letters, numbers, ., _, -).", 400)
    return val


def _validate_password(raw: Any, label: str = "Password") -> str:
    val = str(raw or "")
    if len(val) < 8 or len(val) > 128 or CTRL_RE.search(val):
        raise AuthError(f"{label} must be 8–128 printable characters.", 400)
    return val


class AuthManager:
    def __init__(self, auth_file: Path) -> None:
        self.auth_file = auth_file
        self._lock = threading.Lock()
        self._sessions: dict[str, dict[str, Any]] = {}
        self._failures: dict[str, list[float]] = {}

    def _env_credentials(self) -> tuple[str, str] | None:
        pw = os.getenv("MULTISTAR_ADMIN_PASSWORD", "")
        if not pw:
            return None
        user = os.getenv("MULTISTAR_ADMIN_USER", "admin").strip() or "admin"
        return user, pw

    def _read_saved_record(self) -> dict[str, Any] | None:
        if not self.auth_file.is_file():
            return None
        try:
            raw = json.loads(self.auth_file.read_text(encoding="utf-8"))
            if (
                isinstance(raw, dict)
                and isinstance(raw.get("username"), str)
                and isinstance(raw.get("salt"), str)
                and isinstance(raw.get("hash"), str)
                and raw["username"]
                and raw["salt"]
                and raw["hash"]
            ):
                return raw
        except (OSError, json.JSONDecodeError):
            return None
        return None

    def _write_saved_record(self, username: str, salt_hex: str, hash_hex: str) -> None:
        self.auth_file.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "username": username,
            "algorithm": "scrypt",
            "salt": salt_hex,
            "hash": hash_hex,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        }
        tmp_path = self.auth_file.with_name(f".{self.auth_file.name}.{secrets.token_hex(6)}.tmp")
        fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, indent=2)
                fh.write("\n")
            os.chmod(str(tmp_path), 0o600)
            os.replace(str(tmp_path), str(self.auth_file))
        except Exception:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    def _prune_sessions_locked(self, now: float) -> None:
        expired = [k for k, v in self._sessions.items() if now >= v["expiresAt"]]
        for k in expired:
            self._sessions.pop(k, None)
        if len(self._sessions) > MAX_SESSIONS:
            oldest = sorted(self._sessions.items(), key=lambda item: item[1]["createdAt"])
            for k, _ in oldest[: len(self._sessions) - MAX_SESSIONS]:
                self._sessions.pop(k, None)

    def _create_session_locked(self, username: str) -> dict[str, Any]:
        now = time.time()
        self._prune_sessions_locked(now)
        token = secrets.token_urlsafe(32)
        digest = _digest_token(token)
        expires_at = now + SESSION_TTL_SEC
        self._sessions[digest] = {
            "username": username,
            "createdAt": now,
            "expiresAt": expires_at,
        }
        return {
            "token": token,
            "username": username,
            "expiresAt": datetime.fromtimestamp(expires_at, tz=timezone.utc).isoformat(),
        }

    def _check_rate_limit_locked(self, client_ip: str, now: float) -> None:
        bucket = [t for t in self._failures.get(client_ip, []) if now - t < RATE_WINDOW_SEC]
        if bucket:
            self._failures[client_ip] = bucket
        else:
            self._failures.pop(client_ip, None)
        if len(bucket) >= RATE_MAX_FAILURES:
            raise AuthError("Too many failed login attempts. Please wait 5 minutes and try again.", 429)

    def _record_failure_locked(self, client_ip: str, now: float) -> None:
        bucket = [t for t in self._failures.get(client_ip, []) if now - t < RATE_WINDOW_SEC]
        bucket.append(now)
        self._failures[client_ip] = bucket

    def verify_bearer(self, auth_header: str | None) -> dict[str, Any] | None:
        if not auth_header or not auth_header.startswith("Bearer "):
            return None
        token = auth_header[7:].strip()
        if not token or len(token) > 256:
            return None
        digest = _digest_token(token)
        now = time.time()
        with self._lock:
            sess = self._sessions.get(digest)
            if not sess:
                return None
            if now >= sess["expiresAt"]:
                self._sessions.pop(digest, None)
                return None
            # Sliding renewal capped at absolute max age
            max_exp = sess["createdAt"] + SESSION_MAX_AGE_SEC
            sess["expiresAt"] = min(max_exp, now + SESSION_TTL_SEC)
            return {
                "username": sess["username"],
                "expiresAt": datetime.fromtimestamp(sess["expiresAt"], tz=timezone.utc).isoformat(),
            }

    def get_status(self, auth_header: str | None, https_active: bool) -> dict[str, Any]:
        env_creds = self._env_credentials()
        saved = self._read_saved_record()
        session = self.verify_bearer(auth_header)
        env_configured = env_creds is not None
        needs_setup = (not env_configured) and (saved is None)
        default_user = env_creds[0] if env_creds else (saved["username"] if saved else os.getenv("MULTISTAR_ADMIN_USER", "admin").strip() or "admin")
        return {
            "authenticated": session is not None,
            "needsSetup": needs_setup,
            "envPasswordConfigured": env_configured,
            "httpsActive": https_active,
            "username": session["username"] if session else None,
            "defaultUsername": default_user,
            "expiresAt": session["expiresAt"] if session else None,
        }

    def setup_admin(self, username_raw: Any, password_raw: Any) -> dict[str, Any]:
        username = _validate_username(username_raw)
        password = _validate_password(password_raw)
        with self._lock:
            if self._env_credentials() is not None:
                raise AuthError("Admin credentials are already configured via environment variables.", 409)
            if self._read_saved_record() is not None:
                raise AuthError("Admin account has already been configured. Please sign in.", 409)
            salt_hex, hash_hex = _hash_password(password)
            self._write_saved_record(username, salt_hex, hash_hex)
            session = self._create_session_locked(username)
            return {
                "ok": True,
                "message": f"Admin account '{username}' created and signed in.",
                **session,
            }

    def login(self, username_raw: Any, password_raw: Any, client_ip: str) -> dict[str, Any]:
        username = str(username_raw or "").strip()
        password = str(password_raw or "")
        now = time.time()
        with self._lock:
            self._check_rate_limit_locked(client_ip, now)
            env_creds = self._env_credentials()
            saved = self._read_saved_record()
            if env_creds is None and saved is None:
                raise AuthError("Admin account is not set up yet. Complete first-run setup first.", 409)

            valid = False
            resolved_user = username
            if env_creds is not None:
                env_user, env_pw = env_creds
                user_ok = hmac.compare_digest(username.lower(), env_user.lower())
                pw_ok = hmac.compare_digest(password.encode("utf-8"), env_pw.encode("utf-8"))
                valid = user_ok and pw_ok
                resolved_user = env_user
            elif saved is not None:
                user_ok = hmac.compare_digest(username.lower(), str(saved["username"]).lower())
                pw_ok = _verify_password_hash(password, str(saved["salt"]), str(saved["hash"]))
                valid = user_ok and pw_ok
                resolved_user = str(saved["username"])

            if not valid:
                self._record_failure_locked(client_ip, now)
                raise AuthError("Invalid username or password.", 401)

            self._failures.pop(client_ip, None)
            session = self._create_session_locked(resolved_user)
            return {
                "ok": True,
                "message": f"Signed in as {resolved_user}.",
                **session,
            }

    def logout(self, auth_header: str | None) -> dict[str, Any]:
        if auth_header and auth_header.startswith("Bearer "):
            token = auth_header[7:].strip()
            if token:
                digest = _digest_token(token)
                with self._lock:
                    self._sessions.pop(digest, None)
        return {"ok": True, "message": "Signed out."}

    def change_password(
        self,
        auth_header: str | None,
        current_password_raw: Any,
        new_password_raw: Any,
        new_username_raw: Any = None,
    ) -> dict[str, Any]:
        session = self.verify_bearer(auth_header)
        if not session:
            raise AuthError("Authentication required.", 401)
        current_password = str(current_password_raw or "")
        new_password = _validate_password(new_password_raw, "New password")

        with self._lock:
            if self._env_credentials() is not None:
                raise AuthError(
                    "Password is controlled by the MULTISTAR_ADMIN_PASSWORD environment variable. Update it there to change the password.",
                    400,
                )
            saved = self._read_saved_record()
            if saved is None:
                raise AuthError("No saved admin account found.", 400)
            if not _verify_password_hash(current_password, str(saved["salt"]), str(saved["hash"])):
                raise AuthError("Current password is incorrect.", 401)

            next_user = (
                _validate_username(new_username_raw)
                if new_username_raw and str(new_username_raw).strip()
                else str(saved["username"])
            )
            salt_hex, hash_hex = _hash_password(new_password)
            self._write_saved_record(next_user, salt_hex, hash_hex)

            # Invalidate all existing sessions and issue a fresh token for the caller
            self._sessions.clear()
            fresh = self._create_session_locked(next_user)
            return {
                "ok": True,
                "message": "Credentials updated successfully.",
                **fresh,
            }


def _apply_auth_file_ownership(auth_file: Path) -> None:
    if os.geteuid() != 0:
        return
    try:
        import grp
        import pwd

        uid = pwd.getpwnam("multistarconsole").pw_uid
        gid = grp.getgrnam("mmdvm").gr_gid
        os.chown(str(auth_file), uid, gid)
    except (ImportError, KeyError, OSError):
        pass


def _cli_main() -> int:
    import argparse
    import getpass
    import sys

    parser = argparse.ArgumentParser(
        prog="python -m backend.auth",
        description="Manage MultiStarConsole administrator login credentials.",
    )
    parser.add_argument(
        "--auth-file",
        default=os.getenv("MULTISTAR_AUTH_FILE", "/etc/mmdvmhost/auth.json"),
        help="Path to auth.json (default: /etc/mmdvmhost/auth.json)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    set_cmd = sub.add_parser("set-password", help="Interactively set or change the admin password")
    set_cmd.add_argument("--user", "-u", default="", help="Admin username (defaults to existing username or 'admin')")

    sub.add_parser("reset", help="Remove saved credentials to re-enable first-run web setup")

    args = parser.parse_args()
    auth_path = Path(args.auth_file).resolve()
    mgr = AuthManager(auth_path)

    if args.command == "reset":
        if auth_path.exists():
            auth_path.unlink()
            print(f"Removed {auth_path}. Restart multistarconsole-web.service to re-enable first-run setup.")
        else:
            print(f"No saved credential file found at {auth_path}.")
        return 0

    existing = mgr._read_saved_record()
    default_user = args.user.strip() or (existing["username"] if existing else "admin")
    try:
        username = _validate_username(default_user)
        new_pw = getpass.getpass(f"New password for '{username}' (min 8 chars): ")
        _validate_password(new_pw, "New password")
        confirm_pw = getpass.getpass("Confirm new password: ")
        if not hmac.compare_digest(new_pw.encode("utf-8"), confirm_pw.encode("utf-8")):
            print("Error: Passwords do not match.", file=sys.stderr)
            return 1
        salt_hex, hash_hex = _hash_password(new_pw)
        mgr._write_saved_record(username, salt_hex, hash_hex)
        _apply_auth_file_ownership(auth_path)
        print(f"Updated administrator password for '{username}' in {auth_path}.")
        return 0
    except AuthError as exc:
        print(f"Error: {exc.detail}", file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        print("\nCancelled.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(_cli_main())
