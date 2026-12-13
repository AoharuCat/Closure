"""Self-created test helper: no ready frame, child launch, imports or user state."""
from pathlib import Path
import time

Path('helper-entered').write_text('ready to be terminated', encoding='utf-8')
while True:
    time.sleep(1)
