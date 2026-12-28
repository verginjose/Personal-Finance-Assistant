"""Run the unchanged K3s journey with the systemd credential in this process."""
import os
from pathlib import Path
import runpy

seed = (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'cluster-test-seed').read_bytes()
if not seed:
    raise SystemExit('Missing synthetic account seed')
os.environ['SEED'] = seed.decode()
runpy.run_path(str(Path(__file__).with_name('check.py')), run_name='__main__')
