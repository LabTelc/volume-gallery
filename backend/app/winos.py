"""Windows has no os.pread, and opens files in text mode unless O_BINARY is given.

The readers use `os.pread(fd, n, offset)` from several threads on one descriptor. Where it is missing (Windows) it is
supplied here: seek + read under a lock per descriptor, which gives the same result for the same arguments.
Imported by app/config.py, so it is in place before anything reads a file. Nothing changes on Linux / macOS.
"""
import os
import threading

BINARY = getattr(os, "O_BINARY", 0)  # 0 where there is no such flag

if not hasattr(os, "pread"):
    _locks: dict = {}
    _guard = threading.Lock()

    def _pread(fd: int, length: int, offset: int) -> bytes:
        with _guard:
            lock = _locks.setdefault(fd, threading.Lock())
        with lock:
            os.lseek(fd, offset, os.SEEK_SET)
            chunks = []
            while length > 0:
                piece = os.read(fd, length)
                if not piece:
                    break
                chunks.append(piece)
                length -= len(piece)
            return b"".join(chunks)

    os.pread = _pread  # type: ignore[attr-defined]
