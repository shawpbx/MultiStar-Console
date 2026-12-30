"""
Authentic parser for standard MMDVMHost daily log files (MMDVM-YYYY-MM-DD.log).

Supports DMR (Slot 1 / Slot 2), System Fusion (YSF), D-Star, P25, and NXDN
RF and Network header / end-of-transmission log lines.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, asdict
from typing import Optional

# Timestamp prefix: e.g. "M: 2026-12-09 22:14:18.420 "
LOG_PREFIX_RE = re.compile(
    r"^(?P<level>[A-Z]):\s+(?P<timestamp>\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+(?P<message>.+)$"
)

# Completed transmission patterns (End of voice / transmission)
END_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "DMR",
        re.compile(
            r"^(?P<mode>DMR Slot [12]),\s+received\s+(?P<source>RF|network)\s+(?:end of voice transmission|voice transmission lost|watchdog has expired)"
            r"(?:\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>[^,]+))?"
            r"(?:,\s*(?P<duration>[\d.]+)\s+seconds)?"
            r"(?:,\s*(?P<loss>[\d.]+)%\s+packet loss)?"
            r"(?:,\s*BER:\s*(?P<ber>[\d.]+)%)?",
            re.IGNORECASE,
        ),
    ),
    (
        "YSF",
        re.compile(
            r"^YSF,\s+received\s+(?P<source>RF|network)\s+(?:end of transmission|data lost|watchdog has expired)"
            r"(?:\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>[^,]+))?"
            r"(?:\s*,\s*(?P<duration>[\d.]+)\s+seconds)?"
            r"(?:,\s*(?P<loss>[\d.]+)%\s+packet loss)?"
            r"(?:,\s*BER:\s*(?P<ber>[\d.]+)%)?",
            re.IGNORECASE,
        ),
    ),
    (
        "D-Star",
        re.compile(
            r"^D-Star,\s+received\s+(?P<source>RF|network)\s+(?:end of transmission|transmission lost)"
            r"(?:\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>.+?))?"
            r"\s*,\s*(?P<duration>[\d.]+)\s+seconds"
            r"(?:,\s*(?P<loss>[\d.]+)%\s+packet loss)?"
            r"(?:,\s*BER:\s*(?P<ber>[\d.]+)%)?",
            re.IGNORECASE,
        ),
    ),
    (
        "P25",
        re.compile(
            r"^P25,\s+received\s+(?P<source>RF|network)\s+(?:end of transmission|transmission lost)"
            r"(?:\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>[^,]+))?"
            r"(?:,\s*(?P<duration>[\d.]+)\s+seconds)?"
            r"(?:,\s*(?P<loss>[\d.]+)%\s+packet loss)?"
            r"(?:,\s*BER:\s*(?P<ber>[\d.]+)%)?",
            re.IGNORECASE,
        ),
    ),
    (
        "NXDN",
        re.compile(
            r"^NXDN,\s+received\s+(?P<source>RF|network)\s+(?:end of voice transmission|transmission lost)"
            r"(?:\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>[^,]+))?"
            r"(?:,\s*(?P<duration>[\d.]+)\s+seconds)?"
            r"(?:,\s*(?P<loss>[\d.]+)%\s+packet loss)?"
            r"(?:,\s*BER:\s*(?P<ber>[\d.]+)%)?",
            re.IGNORECASE,
        ),
    ),
]

# Active / Start-of-transmission patterns
START_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "DMR",
        re.compile(
            r"^(?P<mode>DMR Slot [12]),\s+received\s+(?P<source>RF|network)\s+voice header\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>.+)$",
            re.IGNORECASE,
        ),
    ),
    (
        "YSF",
        re.compile(
            r"^YSF,\s+received\s+(?P<source>RF|network)\s+(?:data|header|voice header)\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>.+?)(?:\s+at\s+.+)?$",
            re.IGNORECASE,
        ),
    ),
    (
        "D-Star",
        re.compile(
            r"^D-Star,\s+received\s+(?P<source>RF|network)\s+header\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>.+?)(?:\s+via\s+(?P<via>\S+))?$",
            re.IGNORECASE,
        ),
    ),
    (
        "P25",
        re.compile(
            r"^P25,\s+received\s+(?P<source>RF|network)\s+(?:transmission|voice header)\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>.+)$",
            re.IGNORECASE,
        ),
    ),
    (
        "NXDN",
        re.compile(
            r"^NXDN,\s+received\s+(?P<source>RF|network)\s+voice header\s+from\s+(?P<callsign>.+?)\s+to\s+(?P<target>.+)$",
            re.IGNORECASE,
        ),
    ),
]


@dataclass
class HeardEntry:
    id: str
    timestamp: str
    mode: str
    modeGroup: str
    source: str
    callsign: str
    dmrId: Optional[str]
    target: str
    duration: Optional[float]
    ber: Optional[float]
    packetLoss: Optional[float]
    status: str  # "completed" | "transmitting"
    rawLine: str

    def to_dict(self) -> dict:
        return asdict(self)


def _normalize_callsign(raw: str) -> tuple[str, Optional[str]]:
    cleaned = re.sub(r"\s+", " ", raw.strip())
    # Handle "CALLSIGN (3101234)" or purely numeric DMR IDs
    paren_match = re.match(r"^([A-Z0-9/-]+)\s*\((\d{6,8})\)$", cleaned, re.IGNORECASE)
    if paren_match:
        return paren_match.group(1).upper(), paren_match.group(2)
    if cleaned.isdigit():
        return cleaned, cleaned
    return cleaned.upper(), None


def parse_mmdvm_line(line: str) -> Optional[HeardEntry]:
    """Parse a single MMDVM log line into a HeardEntry if it represents a voice start or end."""
    stripped = line.strip()
    if not stripped:
        return None

    prefix = LOG_PREFIX_RE.match(stripped)
    if not prefix:
        return None

    timestamp = prefix.group("timestamp").split(".")[0]
    message = prefix.group("message").strip()
    entry_id = hashlib.sha1(stripped.encode("utf-8", errors="ignore")).hexdigest()[:12]

    for mode_group, pattern in END_PATTERNS:
        m = pattern.match(message)
        if m:
            groups = m.groupdict()
            mode_label = groups.get("mode") or mode_group
            callsign_raw = groups.get("callsign") or "UNKNOWN"
            callsign, dmr_id = _normalize_callsign(callsign_raw)
            target = re.sub(r"\s+", " ", (groups.get("target") or "ALL").strip())
            duration = float(groups["duration"]) if groups.get("duration") else None
            ber = float(groups["ber"]) if groups.get("ber") else None
            loss = float(groups["loss"]) if groups.get("loss") else (0.0 if groups.get("source", "").lower() == "network" else None)

            return HeardEntry(
                id=entry_id,
                timestamp=timestamp,
                mode=mode_label,
                modeGroup=mode_group,
                source="RF" if groups.get("source", "").lower() == "rf" else "Net",
                callsign=callsign,
                dmrId=dmr_id,
                target=target,
                duration=duration,
                ber=ber,
                packetLoss=loss,
                status="completed",
                rawLine=stripped,
            )

    for mode_group, pattern in START_PATTERNS:
        m = pattern.match(message)
        if m:
            groups = m.groupdict()
            mode_label = groups.get("mode") or mode_group
            callsign_raw = groups.get("callsign") or "UNKNOWN"
            callsign, dmr_id = _normalize_callsign(callsign_raw)
            target = re.sub(r"\s+", " ", (groups.get("target") or "ALL").strip())
            if groups.get("via"):
                target = f"{target} ({groups['via']})"

            return HeardEntry(
                id=entry_id,
                timestamp=timestamp,
                mode=mode_label,
                modeGroup=mode_group,
                source="RF" if groups.get("source", "").lower() == "rf" else "Net",
                callsign=callsign,
                dmrId=dmr_id,
                target=target,
                duration=None,
                ber=None,
                packetLoss=None,
                status="transmitting",
                rawLine=stripped,
            )

    return None
