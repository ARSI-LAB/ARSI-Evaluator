"""Check the pinned SDK's file tool lock lifecycle before model execution."""
import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

async def probe(root):
    from openjiuwen.core.sys_operation.local._async_read_write_lock import HybridAsyncReadWriteLock

    lock = HybridAsyncReadWriteLock(Path(root) / "probe.db")
    async with lock.write(3):
        pass
    async with lock.read(3):
        pass
    await lock.close()


with TemporaryDirectory(prefix="evaluator-rwlock-") as root:
    # SDK imports may initialize logging before the probe opens the lock.
    os.chdir(root)
    asyncio.run(asyncio.wait_for(probe(root), timeout=10))
print("jiuwenswarm-rwlock-ok")
