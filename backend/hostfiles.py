"""Zero-dependency YSF, P25, NXDN, and FCS reflector host file updater for MultiStarConsole.

Downloads official reflector host lists from strict allowlisted HTTPS mirrors
(RefCheck.radio, DVRef, Pi-Star, WPSD, RadioID), writes both YSFHosts.json (required by
modern g4klx YSFGateway builds) and YSFHosts.txt (for cross-mode bridges/legacy tools),
plus P25Hosts.txt, NXDNHosts.txt, and FCSRooms.txt atomically.

Runnable programmatically (from backend/main.py) or directly via CLI:
    sudo /opt/multistarconsole/venv/bin/python /opt/multistarconsole/backend/hostfiles.py
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

USER_AGENT = "MultiStarConsole-HostUpdater/1.0 (+https://github.com/shawpbx/MultiStar-Console)"
MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024  # 20 MB safety cap
HTTP_TIMEOUT_SEC = 12

# Strict hardcoded allowlist of trusted upstream amateur radio host-file mirrors
YSF_JSON_URLS: tuple[str, ...] = (
    "https://hostfiles.refcheck.radio/YSFHosts.json",
    "https://dvref.com/api/v2/ysf/reflectors",
)
YSF_TXT_URLS: tuple[str, ...] = (
    "https://hostfiles.refcheck.radio/YSFHosts.txt",
    "https://www.pistar.uk/downloads/YSF_Hosts.txt",
    "https://hostfiles.w0chp.net/YSF_Hosts.txt",
)
FCS_TXT_URLS: tuple[str, ...] = (
    "https://hostfiles.refcheck.radio/FCSRooms.txt",
    "https://www.pistar.uk/downloads/FCS_Rooms.txt",
    "https://hostfiles.w0chp.net/FCS_Rooms.txt",
)
P25_TXT_URLS: tuple[str, ...] = (
    "https://hostfiles.refcheck.radio/P25Hosts.txt",
    "https://www.pistar.uk/downloads/P25_Hosts.txt",
    "https://hostfiles.w0chp.net/P25_Hosts.txt",
)
NXDN_TXT_URLS: tuple[str, ...] = (
    "https://hostfiles.refcheck.radio/NXDNHosts.txt",
    "https://www.pistar.uk/downloads/NXDN_Hosts.txt",
    "https://hostfiles.w0chp.net/NXDN_Hosts.txt",
)
NXDN_CSV_URLS: tuple[str, ...] = (
    "https://database.radioid.net/static/nxdn.csv",
    "https://www.pistar.uk/downloads/NXDN.csv",
    "https://hostfiles.w0chp.net/NXDN.csv",
)

HOST_FILE_NAMES = (
    ("ysfJson", "YSFHosts.json", "YSF (JSON · YSFGateway)"),
    ("ysfTxt", "YSFHosts.txt", "YSF (TXT · Bridges)"),
    ("p25", "P25Hosts.txt", "P25 Hosts"),
    ("nxdn", "NXDNHosts.txt", "NXDN Hosts"),
    ("fcs", "FCSRooms.txt", "FCS Rooms"),
)


def _download_first_valid(
    urls: tuple[str, ...],
    validator: Callable[[str], bool],
) -> tuple[Optional[str], Optional[str], list[str]]:
    """Try each allowlisted HTTPS URL until one succeeds and passes validation."""
    errors: list[str] = []
    for url in urls:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SEC) as resp:
                if getattr(resp, "status", 200) >= 400:
                    errors.append(f"{url}: HTTP {resp.status}")
                    continue
                raw = resp.read(MAX_DOWNLOAD_BYTES + 1)
                if len(raw) > MAX_DOWNLOAD_BYTES:
                    errors.append(f"{url}: response exceeded safety size limit")
                    continue
                text = raw.decode("utf-8", errors="replace").strip()
                if not text or not validator(text):
                    errors.append(f"{url}: unexpected or empty payload")
                    continue
                return (text, url, errors)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            errors.append(f"{url}: {exc}")
    return (None, None, errors)


def _atomic_write_text(dest: Path, content: str) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f".{dest.name}.tmp.{os.getpid()}")
    tmp.write_text(content, encoding="utf-8")
    try:
        os.chmod(tmp, 0o664)
    except OSError:
        pass
    os.replace(tmp, dest)


def _parse_ysf_txt_to_reflectors(txt: str) -> list[dict[str, Any]]:
    """Parse standard semicolon-delimited YSFHosts.txt into g4klx YSFHosts.json reflector objects."""
    reflectors: list[dict[str, Any]] = []
    for raw_line in txt.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(";")
        if len(parts) < 5:
            continue
        designator = parts[0].strip()
        name = parts[1].strip()
        description = parts[2].strip()
        host = parts[3].strip()
        port_raw = parts[4].strip()
        count_raw = parts[5].strip() if len(parts) > 5 else "0"
        if not designator or not host:
            continue
        try:
            port = int(port_raw)
        except ValueError:
            continue
        if port < 1 or port > 65535:
            continue
        try:
            user_count = int(count_raw)
        except ValueError:
            user_count = 0

        is_ipv6 = ":" in host and "." not in host
        country = "XX"
        use_xx_prefix = True
        short_name = name or designator
        prefix_match = re.match(r"^([A-Za-z]{2})-(.+)$", short_name)
        if prefix_match:
            prefix = prefix_match.group(1).upper()
            rest = prefix_match.group(2).strip()
            if rest:
                if prefix == "XX":
                    country = "XX"
                    use_xx_prefix = True
                    short_name = rest
                else:
                    country = prefix
                    use_xx_prefix = False
                    short_name = rest
        reflectors.append(
            {
                "designator": designator,
                "name": short_name,
                "description": description or name or designator,
                "country": country,
                "ipv4": None if is_ipv6 else host,
                "ipv6": host if is_ipv6 else None,
                "port": port,
                "use_xx_prefix": use_xx_prefix,
                "user_count": str(max(0, user_count)),
            }
        )
    return reflectors


def _normalize_ysf_json(raw_json_text: str) -> Optional[list[dict[str, Any]]]:
    """Normalize DVRef / RefCheck YSFHosts.json into the exact g4klx YSFReflectors.cpp JSON schema.

    YSFReflectors.cpp (nlohmann::json) strictly requires:
      - designator:    string
      - country:       string
      - name:          string
      - use_xx_prefix: bool
      - user_count:    string  (NOT integer!)
      - description:   string or null
      - port:          unsigned int (1..65535)
      - ipv4:          string or null (NOT empty string!)
      - ipv6:          string or null (NOT empty string!)
    """
    try:
        parsed = json.loads(raw_json_text)
    except json.JSONDecodeError:
        return None

    items: Any = None
    if isinstance(parsed, dict) and isinstance(parsed.get("reflectors"), list):
        items = parsed["reflectors"]
    elif isinstance(parsed, list):
        items = parsed
    if not isinstance(items, list):
        return None

    reflectors: list[dict[str, Any]] = []
    for entry in items:
        if not isinstance(entry, dict):
            continue
        designator = str(entry.get("designator") or entry.get("id") or "").strip()
        raw_name = str(entry.get("name") or designator).strip()
        raw_desc = entry.get("description")
        description: Optional[str] = None if raw_desc is None else str(raw_desc).strip()

        raw_ipv4 = entry.get("ipv4") or entry.get("ip") or entry.get("dns")
        ipv4_str = str(raw_ipv4).strip() if raw_ipv4 is not None else ""
        ipv4: Optional[str] = ipv4_str if ipv4_str else None

        raw_ipv6 = entry.get("ipv6")
        ipv6_str = str(raw_ipv6).strip() if raw_ipv6 is not None else ""
        ipv6: Optional[str] = ipv6_str if ipv6_str else None

        raw_country = entry.get("country")
        country = str(raw_country).strip().upper() if raw_country is not None else ""
        use_xx = bool(entry.get("use_xx_prefix", False))

        # Keep country/name aligned with YSFReflectors.cpp: fullName = useXX ? "XX-"+name : country+"-"+name
        name = raw_name
        if not country:
            prefix_match = re.match(r"^([A-Za-z]{2})-(.+)$", name)
            if prefix_match and prefix_match.group(2).strip():
                pfx = prefix_match.group(1).upper()
                name = prefix_match.group(2).strip()
                if pfx == "XX":
                    country = "XX"
                    use_xx = True
                else:
                    country = pfx
            else:
                country = "XX"
                use_xx = True
        elif use_xx and name.upper().startswith("XX-"):
            name = name[3:].strip() or name
        elif not use_xx and name.upper().startswith(f"{country}-"):
            name = name[len(country) + 1 :].strip() or name

        try:
            port = int(entry.get("port", 42000))
        except (TypeError, ValueError):
            continue
        if not designator or (ipv4 is None and ipv6 is None) or port < 1 or port > 65535:
            continue

        raw_count = entry.get("user_count", entry.get("count", "0"))
        if raw_count is None:
            user_count_str = "0"
        elif isinstance(raw_count, (int, float)):
            user_count_str = str(max(0, int(raw_count)))
        else:
            cleaned_cnt = str(raw_count).strip()
            user_count_str = cleaned_cnt if cleaned_cnt else "0"

        item_obj: dict[str, Any] = {
            "designator": designator,
            "name": name,
            "description": description,
            "country": country,
            "ipv4": ipv4,
            "ipv6": ipv6,
            "port": port,
            "use_xx_prefix": use_xx,
            "user_count": user_count_str,
        }
        dns = str(entry.get("dns") or "").strip()
        if dns:
            item_obj["dns"] = dns
        reflectors.append(item_obj)
    return reflectors if reflectors else None


def format_ysf_gateway_name(ref: dict[str, Any]) -> str:
    """Build the exact reflector name string that g4klx YSFGateway findByName() expects."""
    name = str(ref.get("name") or ref.get("designator") or "").strip()
    country = str(ref.get("country") or "").strip().upper()
    use_xx = bool(ref.get("use_xx_prefix", False))
    if use_xx:
        return name if name.upper().startswith("XX-") else f"XX-{name}"
    if country and not name.upper().startswith(f"{country}-"):
        return f"{country}-{name}"
    return name


def load_ysf_reflectors(config_dir: Path) -> list[dict[str, Any]]:
    """Load reflectors from YSFHosts.json (preferred) or fall back to YSFHosts.txt."""
    json_path = config_dir / "YSFHosts.json"
    if json_path.is_file() and json_path.stat().st_size > 2:
        try:
            refs = _normalize_ysf_json(json_path.read_text(encoding="utf-8", errors="ignore"))
            if refs:
                return refs
        except OSError:
            pass
    txt_path = config_dir / "YSFHosts.txt"
    if txt_path.is_file() and txt_path.stat().st_size > 2:
        try:
            return _parse_ysf_txt_to_reflectors(txt_path.read_text(encoding="utf-8", errors="ignore"))
        except OSError:
            pass
    return []


def resolve_ysf_target(config_dir: Path, raw_target: str) -> tuple[str, Optional[str], Optional[str]]:
    """Resolve a user-entered YSF reflector ID (e.g. '95100') or name into YSFGateway's Startup= format.

    Returns (resolved_startup_name, matched_designator, error_message).
    """
    cleaned = raw_target.strip()
    upper = cleaned.upper()
    # Built-in local / FCS targets pass straight through
    if upper in {"PARROT", "YSF2DMR", "YSF2NXDN", "YSF2P25"} or upper.startswith("FCS"):
        return (cleaned, None, None)

    refs = load_ysf_reflectors(config_dir)
    if cleaned.isdigit():
        if not refs:
            return (
                cleaned,
                None,
                f"YSFHosts.json is empty. Click 'Update Host Files' first so YSF reflector #{cleaned} can be resolved to its YSFGateway reflector name.",
            )
        stripped_id = cleaned.lstrip("0") or "0"
        for ref in refs:
            desig = str(ref.get("designator") or "").strip()
            if desig == cleaned or (desig.isdigit() and (desig.lstrip("0") or "0") == stripped_id):
                return (format_ysf_gateway_name(ref), desig, None)
        return (
            cleaned,
            None,
            f"YSF reflector #{cleaned} was not found in YSFHosts.json ({len(refs)} reflectors loaded). Click 'Update Host Files' or enter the Country-Name directly (e.g. US-AmericaLink).",
        )

    if refs:
        lower = cleaned.lower()
        for ref in refs:
            full_name = format_ysf_gateway_name(ref)
            if full_name.lower() == lower:
                return (full_name, str(ref.get("designator") or "") or None, None)
        for ref in refs:
            bare_name = str(ref.get("name") or "").strip()
            if bare_name.lower() == lower:
                return (format_ysf_gateway_name(ref), str(ref.get("designator") or "") or None, None)

    return (cleaned, None, None)


def _reflectors_to_ysf_txt(reflectors: list[dict[str, Any]]) -> str:
    lines = ["# YSFHosts.txt generated by MultiStarConsole"]
    for ref in reflectors:
        host = ref.get("ipv4") or ref.get("ipv6") or ""
        if not host:
            continue
        full_name = format_ysf_gateway_name(ref)
        lines.append(
            f"{ref['designator']};{full_name};{ref['description']};{host};{ref['port']};{ref.get('user_count', 0)}"
        )
    return "\n".join(lines) + "\n"


def _validate_tab_or_space_hosts(text: str) -> bool:
    """Validate P25Hosts.txt / NXDNHosts.txt (numeric TG followed by host and port)."""
    valid_rows = 0
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = re.split(r"\s+", line)
        if len(parts) >= 3 and parts[0].isdigit() and parts[2].isdigit():
            valid_rows += 1
            if valid_rows >= 5:
                return True
    return valid_rows >= 1


def _validate_fcs_rooms(text: str) -> bool:
    valid_rows = 0
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if ";" in line:
            valid_rows += 1
            if valid_rows >= 3:
                return True
    return valid_rows >= 1


def _count_entries_in_file(path: Path) -> int:
    if not path.is_file():
        return 0
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return 0
    if path.suffix.lower() == ".json":
        try:
            data = json.loads(text)
            if isinstance(data, dict) and isinstance(data.get("reflectors"), list):
                return len(data["reflectors"])
            if isinstance(data, list):
                return len(data)
        except json.JSONDecodeError:
            return 0
        return 0
    count = 0
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if line and not line.startswith("#"):
            count += 1
    return count


def get_hostfiles_status(config_dir: Path, mock_mode: bool = False) -> dict[str, Any]:
    """Inspect host file presence, entry counts, and modification timestamps."""
    files: list[dict[str, Any]] = []
    if mock_mode:
        now_iso = datetime.now(timezone.utc).isoformat()
        simulated_counts = {
            "ysfJson": (1284, 312_400),
            "ysfTxt": (1284, 118_900),
            "p25": (418, 16_420),
            "nxdn": (312, 12_180),
            "fcs": (89, 4_210),
        }
        for key, filename, label in HOST_FILE_NAMES:
            entries, size_bytes = simulated_counts[key]
            files.append(
                {
                    "key": key,
                    "filename": filename,
                    "label": label,
                    "path": str(config_dir / filename),
                    "exists": True,
                    "sizeBytes": size_bytes,
                    "entryCount": entries,
                    "updatedAt": now_iso,
                    "simulated": True,
                }
            )
        return {"configDir": str(config_dir), "files": files, "mockMode": True}

    for key, filename, label in HOST_FILE_NAMES:
        p = config_dir / filename
        exists = p.is_file()
        size_bytes = 0
        updated_at = None
        if exists:
            try:
                st = p.stat()
                size_bytes = st.st_size
                updated_at = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat()
            except OSError:
                exists = False
        files.append(
            {
                "key": key,
                "filename": filename,
                "label": label,
                "path": str(p),
                "exists": exists,
                "sizeBytes": size_bytes,
                "entryCount": _count_entries_in_file(p) if exists and size_bytes > 0 else 0,
                "updatedAt": updated_at,
                "simulated": False,
            }
        )
    return {"configDir": str(config_dir), "files": files, "mockMode": False}


def _ensure_ysf_gateway_hosts_path(config_dir: Path, target_hosts_path: Path) -> bool:
    """Update [YSF Network] Hosts= in YSFGateway.ini if it still points at an older .txt path."""
    ysf_ini = config_dir / "YSFGateway.ini"
    if not ysf_ini.is_file():
        return False
    try:
        lines = ysf_ini.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return False

    in_ysf_net = False
    changed = False
    out: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_ysf_net = stripped[1:-1].strip().lower() == "ysf network"
            out.append(line)
            continue
        if in_ysf_net and "=" in line and not stripped.startswith(("#", ";")):
            key, val = line.split("=", 1)
            if key.strip() == "Hosts":
                current = val.strip()
                desired = str(target_hosts_path)
                if current != desired:
                    out.append(f"Hosts={desired}")
                    changed = True
                    continue
        out.append(line)

    if changed:
        _atomic_write_text(ysf_ini, "\n".join(out) + "\n")
    return changed


def update_host_files(
    config_dir: Path,
    targets: Optional[list[str]] = None,
    restart_callback: Optional[Callable[[str], None]] = None,
    mock_mode: bool = False,
) -> dict[str, Any]:
    """Download fresh YSF, P25, and NXDN reflector host files into config_dir."""
    requested = [t.lower() for t in (targets or ["ysf", "p25", "nxdn"]) if t.lower() in {"ysf", "p25", "nxdn"}]
    if not requested:
        requested = ["ysf", "p25", "nxdn"]

    if mock_mode:
        status = get_hostfiles_status(config_dir, mock_mode=True)
        results: list[dict[str, Any]] = []
        if "ysf" in requested:
            results.append(
                {
                    "mode": "ysf",
                    "ok": True,
                    "entries": 1284,
                    "source": "https://hostfiles.refcheck.radio/YSFHosts.json (Simulated)",
                    "files": ["YSFHosts.json", "YSFHosts.txt", "FCSRooms.txt"],
                    "error": None,
                }
            )
        if "p25" in requested:
            results.append(
                {
                    "mode": "p25",
                    "ok": True,
                    "entries": 418,
                    "source": "https://hostfiles.refcheck.radio/P25Hosts.txt (Simulated)",
                    "files": ["P25Hosts.txt"],
                    "error": None,
                }
            )
        if "nxdn" in requested:
            results.append(
                {
                    "mode": "nxdn",
                    "ok": True,
                    "entries": 312,
                    "source": "https://hostfiles.refcheck.radio/NXDNHosts.txt (Simulated)",
                    "files": ["NXDNHosts.txt"],
                    "error": None,
                }
            )
        return {
            "ok": True,
            "simulated": True,
            "results": results,
            "status": status,
        }

    results = []

    if "ysf" in requested:
        reflectors: Optional[list[dict[str, Any]]] = None
        source_url: Optional[str] = None
        errors: list[str] = []

        # 1. Try native JSON host list first (modern g4klx YSFGateway format)
        json_text, json_src, json_errs = _download_first_valid(
            YSF_JSON_URLS,
            lambda t: _normalize_ysf_json(t) is not None,
        )
        errors.extend(json_errs)
        if json_text:
            reflectors = _normalize_ysf_json(json_text)
            source_url = json_src

        # 2. Fall back to semicolon-delimited YSFHosts.txt and convert cleanly to JSON
        txt_text: Optional[str] = None
        if not reflectors:
            txt_text, txt_src, txt_errs = _download_first_valid(
                YSF_TXT_URLS,
                lambda t: len(_parse_ysf_txt_to_reflectors(t)) >= 5,
            )
            errors.extend(txt_errs)
            if txt_text:
                reflectors = _parse_ysf_txt_to_reflectors(txt_text)
                source_url = txt_src

        written_files: list[str] = []
        if reflectors:
            ysf_json_path = config_dir / "YSFHosts.json"
            ysf_txt_path = config_dir / "YSFHosts.txt"
            _atomic_write_text(
                ysf_json_path,
                json.dumps({"reflectors": reflectors}, indent=2) + "\n",
            )
            written_files.append("YSFHosts.json")

            _atomic_write_text(
                ysf_txt_path,
                (txt_text.rstrip() + "\n") if txt_text else _reflectors_to_ysf_txt(reflectors),
            )
            written_files.append("YSFHosts.txt")

            # Also refresh FCSRooms.txt best-effort
            fcs_text, _, _ = _download_first_valid(FCS_TXT_URLS, _validate_fcs_rooms)
            if fcs_text:
                _atomic_write_text(config_dir / "FCSRooms.txt", fcs_text.rstrip() + "\n")
                written_files.append("FCSRooms.txt")

            _ensure_ysf_gateway_hosts_path(config_dir, ysf_json_path)
            if restart_callback:
                restart_callback("ysfgateway.service")

            results.append(
                {
                    "mode": "ysf",
                    "ok": True,
                    "entries": len(reflectors),
                    "source": source_url,
                    "files": written_files,
                    "error": None,
                }
            )
        else:
            results.append(
                {
                    "mode": "ysf",
                    "ok": False,
                    "entries": 0,
                    "source": None,
                    "files": [],
                    "error": "; ".join(errors[-2:]) if errors else "Unable to download YSF host list.",
                }
            )

    if "p25" in requested:
        p25_text, p25_src, p25_errs = _download_first_valid(P25_TXT_URLS, _validate_tab_or_space_hosts)
        if p25_text:
            dest = config_dir / "P25Hosts.txt"
            _atomic_write_text(dest, p25_text.rstrip() + "\n")
            if restart_callback:
                restart_callback("p25gateway.service")
            results.append(
                {
                    "mode": "p25",
                    "ok": True,
                    "entries": _count_entries_in_file(dest),
                    "source": p25_src,
                    "files": ["P25Hosts.txt"],
                    "error": None,
                }
            )
        else:
            results.append(
                {
                    "mode": "p25",
                    "ok": False,
                    "entries": 0,
                    "source": None,
                    "files": [],
                    "error": "; ".join(p25_errs[-2:]) if p25_errs else "Unable to download P25Hosts.txt.",
                }
            )

    if "nxdn" in requested:
        nxdn_text, nxdn_src, nxdn_errs = _download_first_valid(NXDN_TXT_URLS, _validate_tab_or_space_hosts)
        if nxdn_text:
            dest = config_dir / "NXDNHosts.txt"
            _atomic_write_text(dest, nxdn_text.rstrip() + "\n")
            written = ["NXDNHosts.txt"]

            # Best-effort NXDN user ID lookup CSV
            csv_text, _, _ = _download_first_valid(
                NXDN_CSV_URLS,
                lambda t: "," in t and len(t.splitlines()) >= 10,
            )
            if csv_text:
                _atomic_write_text(config_dir / "NXDN.csv", csv_text.rstrip() + "\n")
                written.append("NXDN.csv")

            if restart_callback:
                restart_callback("nxdngateway.service")
            results.append(
                {
                    "mode": "nxdn",
                    "ok": True,
                    "entries": _count_entries_in_file(dest),
                    "source": nxdn_src,
                    "files": written,
                    "error": None,
                }
            )
        else:
            results.append(
                {
                    "mode": "nxdn",
                    "ok": False,
                    "entries": 0,
                    "source": None,
                    "files": [],
                    "error": "; ".join(nxdn_errs[-2:]) if nxdn_errs else "Unable to download NXDNHosts.txt.",
                }
            )

    all_ok = all(item["ok"] for item in results)
    return {
        "ok": all_ok,
        "simulated": False,
        "results": results,
        "status": get_hostfiles_status(config_dir, mock_mode=False),
    }


def main() -> int:
    cfg_dir = Path(os.getenv("MMDVM_CONFIG_DIR", "/etc/mmdvmhost"))
    if len(sys.argv) > 1 and not sys.argv[1].startswith("-"):
        cfg_dir = Path(sys.argv[1])
    as_json = "--json" in sys.argv
    report = update_host_files(cfg_dir, targets=["ysf", "p25", "nxdn"], mock_mode=False)
    if as_json:
        print(json.dumps(report, indent=2))
        return 0 if report["ok"] else 1
    for item in report["results"]:
        if item["ok"]:
            print(f"[OK  ] {item['mode'].upper()}: {item['entries']} entries ({', '.join(item['files'])}) from {item['source']}")
        else:
            print(f"[FAIL] {item['mode'].upper()}: {item['error']}")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
