"""PyInstaller entry point of the desktop edition (see VolumeGallery.spec and backend/app/desktop.py)."""
import sys

from app.desktop import entry

if __name__ == "__main__":
    sys.exit(entry())
