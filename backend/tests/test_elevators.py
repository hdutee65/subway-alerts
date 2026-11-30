from pathlib import Path

from app.mta.elevators import join, parse_equipment

FIXTURES = Path(__file__).parent / "fixtures"


def load():
    equipment = parse_equipment((FIXTURES / "nyct_ene_equipments.json").read_bytes())
    return join((FIXTURES / "nyct_ene.json").read_bytes(), equipment)


def test_current_elevator_outages_are_placed_at_their_stations() -> None:
    lifts = load()
    [outage] = lifts.at("L08")
    assert outage.serving == "Street to Manhattan-bound platform"
    assert "Lorimer St" in outage.alternative
    assert outage.until is not None and outage.since is not None and outage.until > outage.since


def test_planned_outages_and_escalators_are_left_out() -> None:
    lifts = load()
    assert lifts.at("L03", "R20") == []


def test_a_complex_elevator_counts_for_each_of_its_stations_and_marks_them_step_free() -> None:
    lifts = load()
    assert {"L08", "L03", "R20"} <= lifts.accessible
    assert "631" not in lifts.accessible


def test_the_same_outage_is_listed_once_across_stations() -> None:
    lifts = load()
    assert len(lifts.at("L08", "L08")) == 1
