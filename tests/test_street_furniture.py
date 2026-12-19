"""Geometry for the street-furniture file. Pure functions: no network, no database."""

import math

import pytest

from ontime_sd.street_furniture import (
    crosswalk,
    dedupe,
    features_from_overpass,
    from_local,
    stop_lines,
    thin,
    to_local,
)

ORIGIN = (-117.16, 32.72)


def approx(x):
    return pytest.approx(x, abs=1e-6)


def metres_between(a, b):
    e, n = to_local(a, b)
    return math.hypot(e, n)


def test_local_round_trip():
    p = from_local(ORIGIN, 120.0, -45.0)
    e, n = to_local(ORIGIN, p)
    assert e == approx(120.0) and n == approx(-45.0)


def test_crosswalk_runs_across_the_road():
    # A road running due north: the bar must run east to west, as wide as the road.
    bar = crosswalk(ORIGIN, (0.0, 1.0), 6.0)
    (e0, n0), (e1, n1) = (to_local(ORIGIN, p) for p in bar)
    assert abs(n0) < 1e-6 and abs(n1) < 1e-6
    assert abs(e1 - e0) == approx(12.0)


def test_stop_line_sits_short_of_the_junction_on_the_right():
    # A road running north to the junction at index 1. Traffic heading north keeps
    # to the right, which is east, so the bar lies on the east side, south of the node.
    node = ORIGIN
    south = from_local(ORIGIN, 0.0, -40.0)
    north = from_local(ORIGIN, 0.0, 40.0)
    bars = stop_lines([south, node, north], 1, oneway=True)
    assert len(bars) == 1
    start, end = (to_local(node, p) for p in bars[0])
    assert start[1] < 0 and end[1] < 0  # before the junction
    assert start[0] == approx(0.0) and end[0] > 0  # centre line out to the right


def test_two_way_road_gets_a_stop_line_per_approach():
    south = from_local(ORIGIN, 0.0, -40.0)
    north = from_local(ORIGIN, 0.0, 40.0)
    assert len(stop_lines([south, ORIGIN, north], 1, oneway=False)) == 2


def test_no_stop_line_when_the_next_vertex_is_too_close():
    near = from_local(ORIGIN, 0.0, -3.0)
    assert stop_lines([near, ORIGIN], 1, oneway=True) == []


def test_thin_keeps_ends_and_drops_close_points():
    line = [from_local(ORIGIN, 0.0, n) for n in (0, 10, 20, 130, 140, 260)]
    kept = thin(line, 100)
    assert kept[0] == line[0] and kept[-1] == line[-1]
    assert len(kept) < len(line)


def test_overpass_response_becomes_features():
    node = ORIGIN
    south = from_local(ORIGIN, 0.0, -40.0)
    north = from_local(ORIGIN, 0.0, 40.0)
    data = {
        "elements": [
            {
                "type": "node",
                "id": 1,
                "lon": node[0],
                "lat": node[1],
                "tags": {"highway": "traffic_signals"},
            },
            {
                "type": "node",
                "id": 2,
                "lon": node[0],
                "lat": node[1],
                "tags": {"highway": "crossing"},
            },
            {"type": "node", "id": 3, "lon": -117.2, "lat": 32.7},
            {
                "type": "way",
                "id": 10,
                "nodes": [100, 1, 101],
                "tags": {"highway": "primary"},
                "geometry": [{"lon": p[0], "lat": p[1]} for p in (south, node, north)],
            },
            {
                "type": "way",
                "id": 11,
                "nodes": [102, 2, 103],
                "tags": {"highway": "residential"},
                "geometry": [{"lon": p[0], "lat": p[1]} for p in (south, node, north)],
            },
        ]
    }
    kinds = sorted(f["properties"]["kind"] for f in features_from_overpass(data))
    assert kinds == ["crosswalk", "signal", "stop_line", "stop_line", "tree"]


def test_dedupe_drops_repeats_across_overlapping_routes():
    f = {
        "type": "Feature",
        "properties": {"kind": "tree"},
        "geometry": {"type": "Point", "coordinates": [1, 2]},
    }
    assert len(dedupe([f, dict(f), f])) == 1
