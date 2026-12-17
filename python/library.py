"""Copy a local library into a fresh directory. Never overwrite the source."""
import argparse
from pathlib import Path
import shutil
import sqlite3
import tempfile


def snapshot(source, destination):
    source = source.resolve()
    destination = destination.resolve()
    if destination.exists() or destination.is_relative_to(source / 'songs'):
        raise ValueError("Choose a new directory outside the song collection.")
    db = source / 'karaoke.db'
    if not db.exists():
        db = source / 'backend' / 'karaoke.db'
    if not db.is_file() or not (source / 'songs').is_dir():
        raise ValueError("A library needs karaoke.db and a songs folder.")
    destination.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        out = Path(tmp) / 'copy'
        out.mkdir()
        src = sqlite3.connect(db.as_uri()+'?mode=ro', uri=True)
        dst = sqlite3.connect(out/'karaoke.db')
        try:
            if src.execute("SELECT count(*) FROM songs WHERE preprocessing_status IN ('uploading','pending','processing','discarding')").fetchone()[0]:
                raise ValueError("Wait for imports to finish before copying the library.")
            src.backup(dst)
            if dst.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                raise ValueError('Database integrity check failed.')
        finally:
            src.close()
            dst.close()
        for folder in ['songs','sessions']:
            if (source/folder).is_dir():
                shutil.copytree(source/folder, out/folder, ignore=shutil.ignore_patterns('*.tmp', '.DS_Store'))
                # A backup may come from a read-only mount. Its owner needs
                # to be able to create new imports in the restored copy.
                for directory, _, _ in (out/folder).walk():
                    directory.chmod(directory.stat().st_mode | 0o700)
        if destination.exists():
            raise FileExistsError(destination)
        out.rename(destination)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=('backup','restore','import'))
    parser.add_argument('source', type=Path)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    snapshot(args.source, args.destination)
    print(f'Verified library copy at {args.destination}')
