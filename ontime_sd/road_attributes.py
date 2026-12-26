"""Speed limits, lane counts and centrelines along replayed routes, from OpenStreetMap.

Drive mode shows the posted limit beside the bus's speed and lays its lanes out from
the real lane count. Like the street furniture, this is display only: it writes a
static file for the web app and touches neither the database nor the evaluation.

A road with no `maxspeed` tag is written without a limit. California has default
limits by road type, but applying them here would show a guess as if it were a sign.
"""

from __future__ import annotations

import argparse
import json
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx

from ontime_sd.street_furniture import (
    BUFFER_M,
    DEFAULT_API,
    THIN_M,
    LonLat,
    _post,
    route_shapes,
    thin,
)

DEFAULT_OUT = Path("web/public/data/roads.json")
# Overpass gives an anonymous client two slots. More only earns 429s.
OVERPASS_SLOTS = 2
# One failed route throws the whole file away, so wait out a busy server.
ATTEMPTS = 9

DRIVABLE = (
    "motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|"
    "motorway_link|trunk_link|primary_link|secondary_link|tertiary_link|service|busway"
)
# Service roads are kept only where a bus might run, such as a transit centre.
SKIP_SERVICE = {"driveway", "parking_aisle", "drive-through", "emergency_access"}

_MPH = re.compile(r"^(\d{1,2}) ?mph$")


def parse_mph(value: str | None) -> int | None:
    """A posted limit in mph, or None if the tag does not plainly state one.

    OSM reads a bare number as km/h. On a San Diego road that is almost surely a
    mapper who forgot the unit, but which was meant is a guess, so it is dropped.
    """
    match = _MPH.match((value or "").strip())
    return int(match.group(1)) if match else None


def parse_count(value: str | None) -> int | None:
    return int(value) if value and value.isdigit() and 0 < int(value) <= 12 else None


def parse_level(value: str | None) -> int:
    """OSM's `layer`: which road passes over which. An order, not a height."""
    return int(value) if value and re.fullmatch(r"-?\d", value) else 0


def build_query(polyline: list[LonLat]) -> str:
    around = f"around:{BUFFER_M}," + ",".join(f"{lat:.5f},{lon:.5f}" for lon, lat in polyline)
    return f'[out:json][timeout:120];way({around})[highway~"^({DRIVABLE})$"];out geom;'


def road_from_way(way: dict[str, Any]) -> dict[str, Any] | None:
    """One OSM way as a compact record. Absent keys mean OSM does not say."""
    tags = way.get("tags", {})
    if tags.get("service") in SKIP_SERVICE or tags.get("tunnel") == "yes":
        return None
    geometry = [[round(p["lon"], 6), round(p["lat"], 6)] for p in way.get("geometry", [])]
    if len(geometry) < 2:
        return None
    oneway = tags.get("oneway")
    # "-1" means one way against the direction the way was drawn in.
    if oneway == "-1":
        geometry.reverse()
    is_oneway = (
        oneway in ("yes", "true", "1", "-1")
        or (tags.get("highway") == "motorway" and oneway != "no")
        or tags.get("junction") == "roundabout"
    )
    both = parse_mph(tags.get("maxspeed"))
    bridge = tags.get("bridge") not in (None, "no")
    record: dict[str, Any] = {
        "id": way["id"],
        "class": tags["highway"],
        "oneway": is_oneway,
        "mph": parse_mph(tags.get("maxspeed:forward")) or both,
        "mphBack": None if is_oneway else parse_mph(tags.get("maxspeed:backward")) or both,
        "lanes": parse_count(tags.get("lanes")),
        "lanesForward": parse_count(tags.get("lanes:forward")),
        "lanesBack": parse_count(tags.get("lanes:backward")),
        # A bridge with no level is still over something, so it is at least level 1.
        "level": max(1, parse_level(tags.get("layer"))) if bridge else None,
        "name": tags.get("name"),
        "ref": tags.get("ref"),
        "destination": tags.get("destination") or tags.get("destination:street"),
        "destinationRef": tags.get("destination:ref"),
        "line": geometry,
    }
    return {k: v for k, v in record.items() if v is not None}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--api", default=DEFAULT_API, help="a running ontime-api, for the routes")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()

    shapes = route_shapes(args.api)
    print(f"{len(shapes)} routes to cover", flush=True)
    roads: dict[int, dict[str, Any]] = {}
    failed = []
    with (
        httpx.Client(timeout=180, headers={"User-Agent": "ontime-sd-roads/1.0"}) as client,
        ThreadPoolExecutor(OVERPASS_SLOTS) as pool,
    ):
        jobs = [pool.submit(_post, client, build_query(thin(s, THIN_M)), ATTEMPTS) for s in shapes]
        for i, job in enumerate(jobs, 1):
            try:
                ways = job.result()["elements"]
            except (RuntimeError, httpx.HTTPError) as error:
                failed.append(i)
                print(f"  route {i}/{len(shapes)}: FAILED ({error})", flush=True)
                continue
            for way in ways:
                road = road_from_way(way)
                if road:
                    roads[road["id"]] = road
            print(f"  route {i}/{len(shapes)}: {len(ways)} ways", flush=True)

    # A partial file would look like roads with no limit, so write all or nothing.
    if failed:
        raise SystemExit(f"nothing written: routes {failed} failed, run it again")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(
            {
                "attribution": "© OpenStreetMap contributors, ODbL",
                "roads": [roads[k] for k in sorted(roads)],
            },
            separators=(",", ":"),
        )
    )
    limits = sum("mph" in r for r in roads.values())
    print(f"wrote {args.out}: {len(roads)} roads, {limits} with a posted limit")


if __name__ == "__main__":
    main()
