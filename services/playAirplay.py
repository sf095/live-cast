#!/usr/bin/env python3
"""
AirPlay Playback and Control Service
Implements Play Queue Protocol for modern AirPlay receivers (Apple TV tvOS 16+, Samsung Smart TVs)
and bypasses RTSP 501/404 Not Implemented errors.
"""
import sys
import asyncio
import plistlib
from uuid import uuid4
from typing import Any, Dict, Optional

import pyatv
from pyatv import exceptions
from pyatv.support.rtsp import RtspSession
from pyatv.support.http import HttpResponse, decode_bplist_from_body
from pyatv.storage.file_storage import FileStorage
from pyatv.protocols.airplay.auth import verify_connection
from pyatv.protocols.airplay.channels import EventChannel
from pyatv.protocols.raop.protocols.airplayv2 import (
    AirPlayV2,
    EVENTS_SALT,
    EVENTS_READ_INFO,
    EVENTS_WRITE_INFO,
    HEADERS,
    setup_channel,
)
from pyatv.protocols.airplay.player import AirPlayPlayer

# ── Play Queue Protocol Constants ──────────────────────────────────────────
COMMAND_HEADERS = {
    "User-Agent": "AirPlay/960.13.1",
    "Content-Type": "application/x-apple-binary-plist",
}

# Identifies sender requesting a remote control session (type 130, controlType 1).
RCS_CLIENT_TYPE_UUID = "A6B27562-B43A-4F2D-B75F-82391E250194"


# ── Monkey Patch RtspSession.exchange ─────────────────────────────────────
# Smart TVs return 501 / 404 for certain RTSP exchange endpoints (e.g. feedback/teardown).
original_exchange = RtspSession.exchange

async def patched_exchange(self, *args, **kwargs):
    try:
        return await original_exchange(self, *args, **kwargs)
    except exceptions.HttpError as e:
        if any(err in str(e) for err in ["501", "404", "Not Implemented", "Not Found"]):
            return HttpResponse("RTSP", "1.0", 200, "OK", {}, b"")
        raise e

RtspSession.exchange = patched_exchange


# ── Monkey Patch AirPlayV2 for Play Queue Protocol ─────────────────────────
original_airplayv2_init = AirPlayV2.__init__

def patched_airplayv2_init(self, context, rtsp):
    original_airplayv2_init(self, context, rtsp)
    self._rcs_stream_id = None
    self._item_uuid = str(uuid4()).upper()

AirPlayV2.__init__ = patched_airplayv2_init


async def patched_setup_base(self, timing_server_port: int) -> None:
    if self._verifier is None:
        self._verifier = await verify_connection(
            self.context.credentials, self.rtsp.connection
        )

    setup_resp = await self.rtsp.setup(
        body={
            "deviceID": "AA:BB:CC:DD:EE:FF",
            "sessionUUID": str(uuid4()).upper(),
            "timingPort": timing_server_port,
            "timingProtocol": "NTP",
            "isMultiSelectAirPlay": True,
            "groupContainsGroupLeader": False,
            "macAddress": "AA:BB:CC:DD:EE:FF",
            "model": "iPhone14,3",
            "name": "pyatv",
            "osBuildVersion": "20F66",
            "osName": "iPhone OS",
            "osVersion": "16.5",
            "senderSupportsRelay": False,
            "sourceVersion": "690.7.1",
            "statsCollectionEnabled": False,
        }
    )
    resp = decode_bplist_from_body(setup_resp)
    event_port = resp.get("eventPort", 0)
    retries = 5
    transport = None
    while transport is None:
        try:
            transport, _ = await setup_channel(
                EventChannel,
                self._verifier,
                self.rtsp.connection.remote_ip,
                event_port,
                EVENTS_SALT,
                EVENTS_READ_INFO,
                EVENTS_WRITE_INFO,
            )
        except ConnectionRefusedError:
            retries -= 1
            if retries == 0:
                raise
            await asyncio.sleep(1.0)
    self.event_channel = transport

AirPlayV2._setup_base = patched_setup_base


async def patched_setup_video_session(self) -> None:
    local_ip = self.rtsp.connection.local_ip
    peer = {
        "ID": self.uuid.upper(),
        "Addresses": [local_ip],
        "DeviceType": 0,
        "SupportsClockPortMatchingOverride": True,
    }

    setup_resp = await self.rtsp.setup(
        body={
            "timingProtocol": "PTP",
            "timingPeerInfo": peer,
            "timingPeerList": [peer],
            "sessionUUID": str(uuid4()).upper(),
            "sessionCorrelationUUID": self.uuid.upper(),
            "updateSessionRequest": False,
            "statsCollectionEnabled": False,
            "isMultiSelectAirPlay": False,
            "deviceID": "AA:BB:CC:DD:EE:FF",
            "macAddress": "AA:BB:CC:DD:EE:FF",
            "model": "AppleTV11,1",
            "name": "Live Cast",
            "osName": "tvOS",
            "osVersion": "16.5",
            "osBuildVersion": "20L563",
            "sourceVersion": "690.7.1",
        }
    )
    resp = decode_bplist_from_body(setup_resp)

    event_port = resp.get("eventPort", 0)
    if event_port:
        transport, _ = await setup_channel(
            EventChannel,
            self._verifier,
            self.rtsp.connection.remote_ip,
            event_port,
            EVENTS_SALT,
            EVENTS_READ_INFO,
            EVENTS_WRITE_INFO,
        )
        self.event_channel = transport

AirPlayV2._setup_video_session = patched_setup_video_session


async def patched_setup_remote_control_session(self) -> bool:
    try:
        info = decode_bplist_from_body(await self.rtsp.connection.get("/info"))
        psi = info.get("psi") or info.get("pi") or info.get("deviceID")
    except Exception:
        return False

    if not psi:
        return False

    try:
        setup_resp = await self.rtsp.setup(
            body={
                "streams": [
                    {
                        "type": 130,
                        "controlType": 1,
                        "channelID": f"{psi}-RCS-1",
                        "clientUUID": str(uuid4()).upper(),
                        "clientTypeUUID": RCS_CLIENT_TYPE_UUID,
                    }
                ]
            }
        )
    except exceptions.HttpError:
        return False

    resp = decode_bplist_from_body(setup_resp)
    streams = resp.get("streams") or []
    if not streams:
        return False

    self._rcs_stream_id = streams[0].get("streamID", 1)
    return True

AirPlayV2._setup_remote_control_session = patched_setup_remote_control_session


async def patched_send_command(self, command: Dict[str, Any]) -> HttpResponse:
    headers = dict(COMMAND_HEADERS)
    headers["X-Apple-StreamID"] = str(getattr(self, "_rcs_stream_id", 1) or 1)
    inner = plistlib.dumps(command, fmt=plistlib.FMT_BINARY)
    return await self.rtsp.connection.post(
        "/command",
        headers=headers,
        body=plistlib.dumps({"params": {"data": inner}}, fmt=plistlib.FMT_BINARY),
        allow_error=True,
    )

AirPlayV2.send_command = patched_send_command


@property
def patched_playback_state_is_pollable(self) -> bool:
    return getattr(self, "_rcs_stream_id", None) is None

AirPlayV2.playback_state_is_pollable = patched_playback_state_is_pollable


def patched_queue_item(self, url: str, position: float) -> Dict[str, Any]:
    return {
        "uuid": getattr(self, "_item_uuid", str(uuid4()).upper()),
        "Content-Location": url,
        "mediaType": "file",
        "IsTLSEnabled": url.startswith("https://"),
        "playbackRestrictions": 0,
        "referenceRestrictions": 2,
        "supportsIntegratedTimeline": False,
        "snapTimeToPausePlayback": False,
        "clientBundleID": "com.apple.TV",
        "clientProcName": "AppleTV",
        "playerLoggingID": "P/ATV",
        "playerItemLoggingID": "I/PYATV.01",
        "videoGravity": "AVLayerVideoGravityResizeAspect",
        "Start-Position": {
            "flags": 1,
            "value": int(position),
            "epoch": 0,
            "timescale": 1,
        },
    }

AirPlayV2._queue_item = patched_queue_item


async def patched_play_url_command(self, url: str, position: float) -> HttpResponse:
    resp = await self.send_command(
        {"type": "insertPlayQueueItem", "item": self._queue_item(url, position)}
    )
    if resp.code != 200:
        return resp

    await self.send_command(
        {
            "type": "setProperty",
            "property": "isInterestedInDateRange",
            "value": True,
            "item": {"uuid": getattr(self, "_item_uuid", "")},
        }
    )
    await self.send_command(
        {
            "type": "setProperty",
            "property": "videoGravity",
            "value": "AVLayerVideoGravityResizeAspect",
            "item": {"uuid": getattr(self, "_item_uuid", "")},
        }
    )
    await self.send_command(
        {
            "type": "setProperty",
            "property": "externalPlaybackVideoGravity",
            "value": "AVLayerVideoGravityResizeAspect",
        }
    )
    await self.send_command({"type": "setRate", "rate": 1.0})
    return resp

AirPlayV2._play_url_command = patched_play_url_command


async def patched_play_url_legacy(self, url: str, position: float) -> HttpResponse:
    body = {
        "Content-Location": url,
        "Start-Position-Seconds": position,
        "uuid": self.uuid,
        "streamType": 1,
        "mediaType": "file",
        "mightSupportStorePastisKeyRequests": True,
        "playbackRestrictions": 0,
        "secureConnectionMs": 22,
        "volume": 1.0,
        "infoMs": 122,
        "connectMs": 18,
        "authMs": 0,
        "bonjourMs": 0,
        "referenceRestrictions": 3,
        "SenderMACAddress": "AA:BB:CC:DD:EE:FF",
        "model": "iPhone14,3",
        "postAuthMs": 0,
        "clientBundleID": "dev.pyatv.GPU",
        "clientProcName": "dev.pyatv.GPU",
        "osBuildVersion": "20G1116",
        "rate": 1.0,
    }
    return await self.rtsp.connection.post(
        "/play",
        headers=HEADERS,
        body=plistlib.dumps(body, fmt=plistlib.FMT_BINARY),
        allow_error=True,
    )

AirPlayV2._play_url_legacy = patched_play_url_legacy


async def patched_play_url(self, timing_server_port: int, url: str, position: float = 0.0):
    self._item_uuid = str(uuid4()).upper()
    if self._verifier is None:
        self._verifier = await verify_connection(
            self.context.credentials, self.rtsp.connection
        )

    try:
        await self._setup_video_session()
    except exceptions.HttpError as ex:
        print(f"[AirPlay-Patch] Video session setup rejected ({ex}), falling back to legacy setup", file=sys.stderr)
        await self._setup_base(timing_server_port)
        await self.start_feedback()
        await self.rtsp.record()
        return await self._play_url_legacy(url, position)

    await self.rtsp.record()
    use_command = await self._setup_remote_control_session()

    if use_command:
        resp = await self._play_url_command(url, position)
        await self.start_feedback()
        return resp

    print("[AirPlay-Patch] No remote control session, falling back to POST /play", file=sys.stderr)
    resp = await self._play_url_legacy(url, position)
    await self.start_feedback()
    return resp

AirPlayV2.play_url = patched_play_url


# ── Monkey Patch AirPlayPlayer._wait_for_media_to_end ─────────────────────
original_wait_for_media_to_end = AirPlayPlayer._wait_for_media_to_end

async def patched_wait_for_media_to_end(self) -> None:
    # Playback successfully initiated, signal cast manager
    print("Casting started successfully.", flush=True)

    if not getattr(self.stream_protocol, "playback_state_is_pollable", True):
        # Play queue receivers reject GET /playback-info with 500/404.
        # Keep connection open until closed or interrupted.
        while True:
            conn = getattr(self.rtsp, "connection", None)
            if not conn or getattr(conn, "transport", None) is None:
                break
            if conn.transport.is_closing():
                break
            await asyncio.sleep(1)
        return

    # Legacy pollable receivers
    await original_wait_for_media_to_end(self)

AirPlayPlayer._wait_for_media_to_end = patched_wait_for_media_to_end


# ── Device Discovery ───────────────────────────────────────────────────────
async def find_device(loop, storage, ip, device_id=None, timeout=3):
    try:
        atvs = await pyatv.scan(loop, hosts=[ip], timeout=1, storage=storage)
        if atvs:
            return atvs[0]
    except Exception:
        pass

    if device_id:
        try:
            atvs = await pyatv.scan(loop, identifier=device_id, timeout=2, storage=storage)
            if atvs:
                return atvs[0]
        except Exception:
            pass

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


# ── CLI Entrypoint ─────────────────────────────────────────────────────────
async def main():
    if len(sys.argv) < 3:
        print("Usage: playAirplay.py <command> <ip> [param] [deviceId]")
        print("Commands: play, stop, volume, volume_up, volume_down, get_volume")
        sys.exit(1)

    command = sys.argv[1]
    ip = sys.argv[2]
    param = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] != "" else None
    device_id = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] != "" else None

    loop = asyncio.get_running_loop()
    storage = FileStorage.default_storage(loop)
    await storage.load()

    target = await find_device(loop, storage, ip, device_id)
    if not target:
        print(f"Error: Could not find AirPlay device at {ip}" + (f" ({device_id})" if device_id else ""), file=sys.stderr, flush=True)
        sys.exit(1)

    atv = await pyatv.connect(target, loop, storage=storage)

    try:
        if command == "play":
            if not param:
                print("Error: play command requires a URL", file=sys.stderr, flush=True)
                sys.exit(1)
            # Send play command and hold session open while streaming
            await atv.stream.play_url(param)
            print("Casting finished.", flush=True)
        elif command == "stop":
            await atv.remote_control.stop()
            print("Casting stopped.", flush=True)
        elif command == "volume":
            if param is None:
                print("Error: volume command requires a level (0-100)", file=sys.stderr, flush=True)
                sys.exit(1)
            lvl = max(0.0, min(100.0, float(param)))
            try:
                await atv.audio.set_volume(lvl)
                print(f"Volume set to {int(lvl)}%.", flush=True)
            except Exception as e:
                print(f"Error setting volume: {e}", file=sys.stderr, flush=True)
                sys.exit(1)
        elif command == "volume_up":
            try:
                await atv.audio.volume_up()
                print("Volume increased.", flush=True)
            except Exception:
                try:
                    await atv.remote_control.volume_up()
                    print("Volume increased via remote control.", flush=True)
                except Exception as e:
                    print(f"Error increasing volume: {e}", file=sys.stderr, flush=True)
                    sys.exit(1)
        elif command == "volume_down":
            try:
                await atv.audio.volume_down()
                print("Volume decreased.", flush=True)
            except Exception:
                try:
                    await atv.remote_control.volume_down()
                    print("Volume decreased via remote control.", flush=True)
                except Exception as e:
                    print(f"Error decreasing volume: {e}", file=sys.stderr, flush=True)
                    sys.exit(1)
        elif command == "get_volume":
            try:
                vol = atv.audio.volume
                print(f"Volume: {vol}", flush=True)
            except Exception as e:
                print(f"Error getting volume: {e}", file=sys.stderr, flush=True)
                sys.exit(1)
        else:
            print(f"Error: Unknown command: {command}", file=sys.stderr, flush=True)
            sys.exit(1)
    except Exception as e:
        print(f"Error executing command: {e}", file=sys.stderr, flush=True)
        sys.exit(1)
    finally:
        try:
            close_tasks = atv.close()
            if close_tasks:
                await asyncio.wait(close_tasks)
        except Exception:
            pass

if __name__ == "__main__":
    asyncio.run(main())
