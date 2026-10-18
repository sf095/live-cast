#!/usr/bin/env python3
"""
AirPlay Interactive Pairing Service
Handles pairing initiation, PIN presentation on TV, and PIN verification.
"""
import sys
import json
import asyncio
import pyatv
from pyatv.const import Protocol
from pyatv.storage.file_storage import FileStorage

async def find_device(loop, storage, ip, device_id=None, timeout=3):
    # 1. Try unicast scan first with short timeout
    try:
        atvs = await pyatv.scan(loop, hosts=[ip], timeout=1, storage=storage)
        if atvs:
            return atvs[0]
    except Exception:
        pass

    # 2. Try by identifier directly if device_id is provided
    if device_id:
        try:
            atvs = await pyatv.scan(loop, identifier=device_id, timeout=2, storage=storage)
            if atvs:
                return atvs[0]
        except Exception:
            pass

    # 3. Multicast scan fallback
    try:
        all_atvs = await pyatv.scan(loop, timeout=timeout, storage=storage)
        for d in all_atvs:
            if str(d.address) == ip:
                return d
            if device_id and any(device_id.lower() == str(i).lower() for i in d.all_identifiers):
                return d
    except Exception:
        pass

    return None

async def main():
    if len(sys.argv) < 2:
        print(json.dumps({"status": "error", "error": "IP address required"}), flush=True)
        sys.exit(1)

    ip = sys.argv[1]
    device_id = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None

    loop = asyncio.get_running_loop()
    storage = FileStorage.default_storage(loop)
    await storage.load()

    target = await find_device(loop, storage, ip, device_id)
    if not target:
        print(json.dumps({"status": "error", "error": f"Could not find AirPlay device at {ip}"}), flush=True)
        sys.exit(1)

    pairing = None
    try:
        pairing = await pyatv.pair(target, Protocol.AirPlay, loop, storage=storage)
        await pairing.begin()

        # Notify parent process that pairing has started and PIN is displayed
        print(json.dumps({
            "status": "pin_displayed",
            "name": target.name,
            "ip": str(target.address),
            "device_provides_pin": pairing.device_provides_pin
        }), flush=True)

        # Wait for PIN or cancel command from stdin with a 60s timeout
        line = await asyncio.wait_for(
            loop.run_in_executor(None, sys.stdin.readline),
            timeout=60.0
        )

        if not line:
            print(json.dumps({"status": "error", "error": "No input received"}), flush=True)
            sys.exit(1)

        line = line.strip()
        if line == "CANCEL":
            print(json.dumps({"status": "cancelled"}), flush=True)
            sys.exit(0)

        pin_code = line
        if pin_code.startswith("PIN:"):
            pin_code = pin_code[4:].strip()

        pairing.pin(pin_code)
        await pairing.finish()

        if pairing.has_paired:
            await storage.save()
            print(json.dumps({
                "status": "success",
                "message": f"Successfully paired with {target.name}!"
            }), flush=True)
            sys.exit(0)
        else:
            print(json.dumps({"status": "error", "error": "Pairing failed"}), flush=True)
            sys.exit(1)

    except asyncio.TimeoutError:
        print(json.dumps({"status": "error", "error": "Pairing timed out (60 seconds)"}), flush=True)
        sys.exit(1)
    except pyatv.exceptions.PairingError as e:
        print(json.dumps({"status": "error", "error": f"Pairing error: {e}"}), flush=True)
        sys.exit(1)
    except Exception as e:
        print(json.dumps({"status": "error", "error": f"Unexpected error: {e}"}), flush=True)
        sys.exit(1)
    finally:
        if pairing:
            try:
                await pairing.close()
            except Exception:
                pass

if __name__ == "__main__":
    asyncio.run(main())
