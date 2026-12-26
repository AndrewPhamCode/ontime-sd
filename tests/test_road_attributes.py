"""Reading speed limits and lanes from OSM ways. No network, no database."""

import pytest

from ontime_sd.road_attributes import parse_mph, road_from_way


def way(**tags):
    return {
        "id": 1,
        "tags": {"highway": "primary", **tags},
        "geometry": [{"lon": -117.1, "lat": 32.7}, {"lon": -117.2, "lat": 32.8}],
    }


@pytest.mark.parametrize(
    ("raw", "expected"),
    [("35 mph", 35), ("35mph", 35), ("50", None), ("signals", None), (None, None), ("", None)],
)
def test_only_an_explicit_mph_value_is_a_limit(raw, expected):
    assert parse_mph(raw) == expected


def test_a_road_without_a_tag_has_no_limit():
    road = road_from_way(way(lanes="4"))
    assert "mph" not in road and "mphBack" not in road
    assert road["lanes"] == 4


def test_each_direction_can_have_its_own_limit():
    road = road_from_way(way(**{"maxspeed": "40 mph", "maxspeed:backward": "35 mph"}))
    assert (road["mph"], road["mphBack"]) == (40, 35)


def test_a_reversed_oneway_is_stored_in_the_direction_of_travel():
    road = road_from_way(way(oneway="-1", maxspeed="25 mph"))
    assert road["oneway"] is True
    assert road["line"][0] == [-117.2, 32.8]
    assert "mphBack" not in road


def test_a_motorway_is_oneway_by_default():
    assert road_from_way(way(highway="motorway"))["oneway"] is True


def test_driveways_and_tunnels_are_left_out():
    assert road_from_way(way(highway="service", service="driveway")) is None
    assert road_from_way(way(tunnel="yes")) is None


def test_a_bridge_has_a_level_and_an_ordinary_road_does_not():
    assert road_from_way(way(bridge="yes", layer="2"))["level"] == 2
    assert road_from_way(way(bridge="viaduct"))["level"] == 1
    assert "level" not in road_from_way(way(layer="1"))
    assert "level" not in road_from_way(way(bridge="no"))


def test_names_and_signs_are_kept():
    road = road_from_way(
        way(highway="motorway_link", ref="I 15", **{"destination": "Escondido;Poway"})
    )
    assert (road["ref"], road["destination"]) == ("I 15", "Escondido;Poway")
