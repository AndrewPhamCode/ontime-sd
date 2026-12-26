"""Crosswalks, stop lines, signals and trees along replayed routes, from OpenStreetMap.

Drive mode draws these on the road. They are decoration, not model inputs: this
module writes a static GeoJSON file that the web app loads, and nothing here
touches the database or the evaluation.

The map tiles the basemap comes from carry no crossing, stop line or tree data, so
this asks the Overpass API for them, once, along the shapes of the trips Drive can
replay. A fixed file means no live call to a shared public service from the
browser or the API, and the data is open (ODbL), credited in the map footer.

OSM stores a crossing or a stop sign as a point on a road, with no orientation. The
geometry here turns each point into something drawable by looking at the road it
sits on: a crossing becomes a bar across the road, a stop line becomes a bar
across the approaching lane a few metres short of the junction.
"""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path
from typing import Any

import httpx

OVERPASS_URL = "https://overpass-api.de/api/interpreter"
DEFAULT_API = "http://127.0.0.1:8000"
DEFAULT_OUT = Path("web/public/data/street-furniture.geojson")

# How far either side of a route to look, in metres.
BUFFER_M = 70
# Shape points are thinned to about this spacing before they go in the query.
THIN_M = 120
STOP_LINE_BACK_M = 9.0
STOP_LINE_LENGTH_M = 4.6
MIN_APPROACH_M = 12.0
CROSSWALK_DEPTH_M = 3.0

# Half the paved width of a road, by OSM highway class.
HALF_WIDTH_M = {
    "motorway": 9.0,
    "trunk": 9.0,
    "primary": 6.5,
    "secondary": 5.5,
    "tertiary": 4.5,
}
DEFAULT_HALF_WIDTH_M = 3.5

_LAT_M = 110_574.0

LonLat = tuple[float, float]


def _lon_m(lat: float) -> float:
    return 111_320.0 * math.cos(math.radians(lat))


def to_local(origin: LonLat, p: LonLat) -> tuple[float, float]:
    """East and north offset of p from origin, in metres."""
    return ((p[0] - origin[0]) * _lon_m(origin[1]), (p[1] - origin[1]) * _LAT_M)


def from_local(origin: LonLat, east: float, north: float) -> LonLat:
    return (origin[0] + east / _lon_m(origin[1]), origin[1] + north / _LAT_M)


def _unit(dx: float, dy: float) -> tuple[float, float] | None:
    length = math.hypot(dx, dy)
    return None if length < 1e-9 else (dx / length, dy / length)


def _walk_out(geometry: list[LonLat], index: int, step: int, min_m: float) -> LonLat | None:
    """The first vertex at least min_m from the node, walking one way along the way."""
    origin = geometry[index]
    i = index + step
    while 0 <= i < len(geometry):
        e, n = to_local(origin, geometry[i])
        if math.hypot(e, n) >= min_m:
            return geometry[i]
        i += step
    return None


def road_direction(geometry: list[LonLat], index: int) -> tuple[float, float] | None:
    """Unit (east, north) direction of the road through vertex `index`."""
    before = geometry[max(index - 1, 0)]
    after = geometry[min(index + 1, len(geometry) - 1)]
    e, n = to_local(before, after)
    return _unit(e, n)


def crosswalk(node: LonLat, along: tuple[float, float], half_width_m: float) -> list[LonLat]:
    """A bar across the road at the node. `along` is the road's direction."""
    perp = (-along[1], along[0])
    return [
        from_local(node, -perp[0] * half_width_m, -perp[1] * half_width_m),
        from_local(node, perp[0] * half_width_m, perp[1] * half_width_m),
    ]


def stop_lines(geometry: list[LonLat], index: int, oneway: bool) -> list[list[LonLat]]:
    """Stop lines for traffic approaching the vertex at `index`, one per approach.

    Traffic is on the right, so each bar runs from the road's centre line to the
    right edge of the approaching lane, set back from the junction. A one-way road
    is only approached from the vertex before it, in the way's own direction.
    """
    node = geometry[index]
    steps = [-1] if oneway else [-1, 1]
    bars = []
    for step in steps:
        origin = _walk_out(geometry, index, step, MIN_APPROACH_M)
        if origin is None:
            continue
        e, n = to_local(origin, node)
        d = _unit(e, n)
        if d is None:
            continue
        right = (d[1], -d[0])
        start = (-d[0] * STOP_LINE_BACK_M, -d[1] * STOP_LINE_BACK_M)
        end = (
            start[0] + right[0] * STOP_LINE_LENGTH_M,
            start[1] + right[1] * STOP_LINE_LENGTH_M,
        )
        bars.append([from_local(node, *start), from_local(node, *end)])
    return bars


def thin(points: list[LonLat], spacing_m: float) -> list[LonLat]:
    """Keep roughly one point per `spacing_m`, plus the last."""
    if not points:
        return []
    kept = [points[0]]
    for p in points[1:]:
        e, n = to_local(kept[-1], p)
        if math.hypot(e, n) >= spacing_m:
            kept.append(p)
    if kept[-1] != points[-1]:
        kept.append(points[-1])
    return kept


def build_query(polyline: list[LonLat]) -> str:
    around = f"around:{BUFFER_M}," + ",".join(f"{lat:.5f},{lon:.5f}" for lon, lat in polyline)
    return f"""
[out:json][timeout:120];
(
  node({around})[highway=crossing];
  node({around})[highway~"^(stop|traffic_signals)$"];
)->.n;
node({around})[natural=tree]->.t;
.n out body;
.t out skel;
way(bn.n)[highway][highway!~"^(footway|path|cycleway|pedestrian|steps|service|track)$"];
out geom;
"""


def features_from_overpass(data: dict[str, Any]) -> list[dict[str, Any]]:
    """Turn one Overpass response into GeoJSON features."""
    nodes: dict[int, dict[str, Any]] = {}
    ways: list[dict[str, Any]] = []
    for el in data.get("elements", []):
        if el["type"] == "node":
            nodes[el["id"]] = el
        elif el["type"] == "way" and el.get("geometry"):
            ways.append(el)

    def feature(kind: str, geometry: dict[str, Any]) -> dict[str, Any]:
        return {"type": "Feature", "geometry": geometry, "properties": {"kind": kind}}

    out: list[dict[str, Any]] = []
    for node in nodes.values():
        if "tags" not in node:
            out.append(
                feature("tree", {"type": "Point", "coordinates": [node["lon"], node["lat"]]})
            )

    handled: set[tuple[str, int]] = set()
    for way in ways:
        geometry = [(p["lon"], p["lat"]) for p in way["geometry"]]
        tags = way.get("tags", {})
        oneway = tags.get("oneway") in ("yes", "true", "1")
        half = HALF_WIDTH_M.get(tags.get("highway", ""), DEFAULT_HALF_WIDTH_M)
        for index, node_id in enumerate(way["nodes"]):
            node = nodes.get(node_id)
            if node is None or "tags" not in node:
                continue
            highway = node["tags"].get("highway")
            here = geometry[index]
            if highway == "crossing":
                key = ("crossing", node_id)
                along = road_direction(geometry, index)
                if key in handled or along is None:
                    continue
                handled.add(key)
                line = crosswalk(here, along, half)
                out.append(
                    feature(
                        "crosswalk", {"type": "LineString", "coordinates": [list(p) for p in line]}
                    )
                )
            elif highway in ("stop", "traffic_signals"):
                if highway == "traffic_signals":
                    out.append(feature("signal", {"type": "Point", "coordinates": list(here)}))
                for bar in stop_lines(geometry, index, oneway):
                    out.append(
                        feature(
                            "stop_line",
                            {"type": "LineString", "coordinates": [list(p) for p in bar]},
                        )
                    )
    return out


def dedupe(features: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[str] = set()
    unique = []
    for f in features:
        key = f["properties"]["kind"] + json.dumps(f["geometry"]["coordinates"])
        if key not in seen:
            seen.add(key)
            unique.append(f)
    return unique


def _post(client: httpx.Client, query: str, attempts: int = 4) -> dict[str, Any]:
    for attempt in range(attempts):
        try:
            response = client.post(OVERPASS_URL, data={"data": query})
        except httpx.TransportError:
            time.sleep(10 * (attempt + 1))
            continue
        if response.status_code in (429, 500, 502, 503, 504):
            time.sleep(10 * (attempt + 1))
            continue
        response.raise_for_status()
        return response.json()
    raise RuntimeError("Overpass kept rate-limiting or timing out")


def route_shapes(api: str) -> list[list[LonLat]]:
    """One shape per distinct route and headsign among the replayable trips."""
    with httpx.Client(base_url=api, timeout=60) as client:
        trips = client.get("/api/replay/trips").raise_for_status().json()
        seen: set[tuple[str, str]] = set()
        shapes = []
        for trip in trips:
            key = (str(trip["route_id"]), str(trip["headsign"]))
            if key in seen:
                continue
            seen.add(key)
            detail = (
                client.get(f"/api/replay/trips/{trip['start_date']}/{trip['trip_id']}")
                .raise_for_status()
                .json()
            )
            if len(detail["shape"]) >= 2:
                shapes.append([(p["lon"], p["lat"]) for p in detail["shape"]])
        return shapes


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--api", default=DEFAULT_API, help="a running ontime-api, for the routes")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument(
        "--only",
        type=int,
        nargs="+",
        metavar="N",
        help="fetch just these routes (1-based, as numbered in the log) and merge "
        "them into the existing file, to fill in routes that were skipped",
    )
    args = parser.parse_args()

    shapes = route_shapes(args.api)
    print(f"{len(shapes)} routes to cover")
    features: list[dict[str, Any]] = []
    numbered = list(enumerate(shapes, 1))
    if args.only:
        numbered = [(i, shape) for i, shape in numbered if i in args.only]
        if args.out.exists():
            features = json.loads(args.out.read_text())["features"]
    # A generic client name: Overpass asks automated callers to identify themselves.
    with httpx.Client(
        timeout=180, headers={"User-Agent": "ontime-sd-street-furniture/1.0"}
    ) as client:
        for i, shape in numbered:
            try:
                data = _post(client, build_query(thin(shape, THIN_M)))
            except RuntimeError as error:
                # Say so rather than quietly shipping a file with a hole in it.
                print(f"  route {i}/{len(shapes)}: SKIPPED ({error})")
                continue
            found = features_from_overpass(data)
            features.extend(found)
            print(f"  route {i}/{len(shapes)}: {len(found)} features")
            time.sleep(2)

    features = dedupe(features)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "attribution": "© OpenStreetMap contributors, ODbL",
                "features": features,
            },
            separators=(",", ":"),
        )
    )
    kinds: dict[str, int] = {}
    for f in features:
        kinds[f["properties"]["kind"]] = kinds.get(f["properties"]["kind"], 0) + 1
    print(f"wrote {args.out}: {kinds}")


if __name__ == "__main__":
    main()
