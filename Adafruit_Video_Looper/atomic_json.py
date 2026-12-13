"""Atomic JSON file writes for state kept on the USB drive."""
import json
import os
import tempfile


def write_json_atomic(dir_path: str, filename: str, payload) -> str:
    """Write `payload` as JSON to <dir_path>/<filename> atomically.

    Writes to a temp file in the same directory, fsyncs, then renames over
    the target so a power cut leaves either the old or the new file, never
    a partial one. Returns the final path; raises OSError on failure.
    """
    final_path = os.path.join(dir_path, filename)
    fd, tmp_path = tempfile.mkstemp(prefix='.' + filename + '-',
                                    suffix='.tmp', dir=dir_path)
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(payload, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, final_path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
    return final_path
