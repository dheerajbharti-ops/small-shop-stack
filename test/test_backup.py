import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import backup  # noqa: E402


@unittest.skipIf(shutil.which("gpg") is None, "gpg not installed")
class BackupTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.dump = [sys.executable, "-c", "print('-- fake dump\\ncreate table t();')"]

    def tearDown(self):
        shutil.rmtree(self.dir)

    def test_backup_encrypts_and_chains(self):
        a = backup.backup(self.dir, self.dump, dict(os.environ), "test-passphrase", keep=30)
        b = backup.backup(self.dir, self.dump, dict(os.environ), "test-passphrase", keep=30)
        self.assertIsNone(a["prev"])
        self.assertIsNotNone(b["prev"])
        self.assertEqual(backup.verify(self.dir), [])
        raw = (self.dir / a["file"]).read_bytes()
        self.assertNotIn(b"create table", raw)  # encrypted, not plain text
        out = subprocess.run(["gpg", "--batch", "--quiet", "--pinentry-mode", "loopback",
                              "--passphrase", "test-passphrase", "--decrypt", str(self.dir / a["file"])],
                             capture_output=True, check=True)
        import gzip
        self.assertIn(b"create table", gzip.decompress(out.stdout))

    def test_verify_catches_edits_and_tampering(self):
        backup.backup(self.dir, self.dump, dict(os.environ), "p", keep=30)
        second = backup.backup(self.dir, self.dump, dict(os.environ), "p", keep=30)
        log = self.dir / backup.LEDGER
        lines = log.read_text().splitlines()
        first = json.loads(lines[0])
        first["bytes"] += 1
        log.write_text(json.dumps(first, sort_keys=True) + "\n" + lines[1] + "\n")
        self.assertTrue(any("does not follow" in p for p in backup.verify(self.dir)))
        log.write_text("\n".join(lines) + "\n")
        with open(self.dir / second["file"], "ab") as f:
            f.write(b"x")
        self.assertTrue(any("has changed" in p for p in backup.verify(self.dir)))

    def test_prune_keeps_newest(self):
        for _ in range(3):
            backup.backup(self.dir, self.dump, dict(os.environ), "p", keep=2)
        self.assertEqual(len(list(self.dir.glob("shop-*.gpg"))), 2)
        self.assertEqual(backup.verify(self.dir, keep=2), [])

    def test_verify_catches_a_deleted_backup(self):
        backup.backup(self.dir, self.dump, dict(os.environ), "p", keep=30)
        second = backup.backup(self.dir, self.dump, dict(os.environ), "p", keep=30)
        (self.dir / second["file"]).unlink()
        self.assertTrue(any("is missing" in p for p in backup.verify(self.dir)))

    def test_password_never_on_command_line(self):
        env = backup.libpq_env("postgresql://u:s%40cret@db.example.com:6543/postgres")
        self.assertEqual(env["PGPASSWORD"], "s@cret")
        self.assertEqual(env["PGPORT"], "6543")


if __name__ == "__main__":
    unittest.main()
