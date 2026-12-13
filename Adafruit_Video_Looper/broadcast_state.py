"""Per-channel scrub offsets persisted on the USB drive.

`<usb_root>/broadcast_state.json`:

    {
      "version": 1,
      "channelOffsets": {"5": 812.4}
    }

An offset is the number of seconds added to the shared broadcast clock for
that channel, set by scrubbing the channel in the web UI. Missing or
malformed files load as "no offsets" with a logged warning, never raised.
"""
import json
import logging
import math
import os

from .atomic_json import write_json_atomic

log = logging.getLogger('looper.broadcast_state')

BROADCAST_STATE_FILENAME = 'broadcast_state.json'
BROADCAST_STATE_VERSION = 1
MAX_FILE_SIZE = 64 * 1024
MAX_OFFSET_SEC = 7 * 24 * 3600  # Sanity cap; real offsets are < one loop


def clean_offset(raw) -> float:
    """Validate one offset value; raises ValueError when unusable."""
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError('offset must be a number')
    value = float(raw)
    if not math.isfinite(value) or value < 0 or value > MAX_OFFSET_SEC:
        raise ValueError('offset out of range')
    return value


def read_channel_offsets(usb_root: str) -> dict:
    """Return {channel_num: offset_sec}; {} when absent or unreadable."""
    path = os.path.join(usb_root, BROADCAST_STATE_FILENAME)
    if not os.path.isfile(path):
        return {}
    try:
        if os.path.getsize(path) > MAX_FILE_SIZE:
            log.warning('%s rejected: larger than %d bytes', path,
                        MAX_FILE_SIZE)
            return {}
        with open(path, 'r', encoding='utf-8') as f:
            data = json.load(f)
    except (OSError, ValueError) as e:
        log.warning('failed to read %s: %s', path, e)
        return {}
    if not isinstance(data, dict) or data.get('version') != BROADCAST_STATE_VERSION:
        log.warning('%s has unknown shape or version', path)
        return {}
    raw = data.get('channelOffsets')
    if not isinstance(raw, dict):
        log.warning('%s missing channelOffsets object', path)
        return {}
    offsets = {}
    for key, value in raw.items():
        try:
            ch = int(key)
            if not 1 <= ch <= 13:
                raise ValueError('channel out of range')
            offsets[ch] = clean_offset(value)
        except (TypeError, ValueError) as e:
            log.warning('%s: ignoring channel %r offset (%s)', path, key, e)
    return offsets


def write_channel_offsets(usb_root: str, offsets: dict) -> None:
    """Atomically persist offsets; raises ValueError/OSError on failure."""
    if not os.path.isdir(usb_root):
        raise FileNotFoundError(usb_root)
    serial = {}
    for ch in sorted(offsets):
        ch_num = int(ch)
        if not 1 <= ch_num <= 13:
            raise ValueError('channel {0} out of range 1..13'.format(ch_num))
        serial[str(ch_num)] = clean_offset(offsets[ch])
    write_json_atomic(usb_root, BROADCAST_STATE_FILENAME, {
        'version': BROADCAST_STATE_VERSION,
        'channelOffsets': serial,
    })
