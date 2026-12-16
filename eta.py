import datetime
import math
from sqlalchemy import select
from db import get_session
from alchemy_models import RouteStop, Stop, Sighting


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


def get_branch_hub(route_stops):
    trunk = sorted(
        [rs for rs in route_stops if not getattr(rs, "branch_group", None)],
        key=lambda rs: rs.stop_order
    )
    if trunk:
        return trunk[-1]
    ordered = sorted(route_stops, key=lambda rs: rs.stop_order)
    return ordered[-1] if ordered else None


def get_branch_terminals(route_stops, primary_only=True):
    stops_pool = [
        rs for rs in route_stops
        if not primary_only or not getattr(rs, "is_waypoint", False)
    ] or list(route_stops)
    branches = {}
    for rs in stops_pool:
        bg = getattr(rs, "branch_group", None)
        if bg:
            prev = branches.get(bg)
            if prev is None or rs.stop_order > prev.stop_order:
                branches[bg] = rs
    if branches:
        return sorted(branches.values(), key=lambda rs: rs.stop_order)
    ordered = sorted(stops_pool, key=lambda rs: rs.stop_order)
    return [ordered[-1]] if ordered else []


def compute_hop_distances(route_stops):
    ordered = sorted(route_stops, key=lambda rs: rs.stop_order)
    hub_rs = get_branch_hub(ordered)
    distances = {}
    last_trunk = None
    last_in_branch = {}

    for idx, rs in enumerate(ordered):
        bg = getattr(rs, "branch_group", None)
        if idx == 0 and not bg:
            distances[rs.stop_order] = 0.0
            last_trunk = rs
            continue

        explicit_km = getattr(rs, "distance_km", None)
        if explicit_km is not None and explicit_km > 0:
            distances[rs.stop_order] = round(float(explicit_km), 2)
        else:
            prev_rs = last_in_branch.get(bg, hub_rs) if bg else last_trunk
            prev_stop = prev_rs.stop if prev_rs else None
            curr_stop = rs.stop
            if (
                prev_stop and curr_stop
                and prev_stop.latitude is not None and prev_stop.longitude is not None
                and curr_stop.latitude is not None and curr_stop.longitude is not None
            ):
                road_km = haversine_km(
                    prev_stop.latitude, prev_stop.longitude,
                    curr_stop.latitude, curr_stop.longitude
                ) * 1.18
                distances[rs.stop_order] = round(max(0.2, road_km), 2)
            else:
                avg_sec = rs.avg_travel_seconds or 0
                distances[rs.stop_order] = round((avg_sec / 3600.0) * 38.0, 2) if avg_sec > 0 else 0.0

        if bg:
            last_in_branch[bg] = rs
        else:
            last_trunk = rs

    return distances


def path_route_stops(route_stops, rs_a, rs_b):
    if rs_a is None or rs_b is None:
        return None
    if rs_a.id == rs_b.id:
        return []

    bg_a = getattr(rs_a, "branch_group", None)
    bg_b = getattr(rs_b, "branch_group", None)

    if bg_a == bg_b:
        min_o = min(rs_a.stop_order, rs_b.stop_order)
        max_o = max(rs_a.stop_order, rs_b.stop_order)
        return [
            rs for rs in sorted(route_stops, key=lambda r: r.stop_order)
            if getattr(rs, "branch_group", None) == bg_a and min_o < rs.stop_order <= max_o
        ]

    if bg_a and bg_b:
        return None

    hub_rs = get_branch_hub(route_stops)
    if hub_rs is None:
        return None

    trunk_rs = rs_a if not bg_a else rs_b
    branch_rs = rs_b if not bg_a else rs_a
    branch_name = getattr(branch_rs, "branch_group", None)

    min_t = min(trunk_rs.stop_order, hub_rs.stop_order)
    max_t = max(trunk_rs.stop_order, hub_rs.stop_order)

    trunk_hops = [
        rs for rs in sorted(route_stops, key=lambda r: r.stop_order)
        if not getattr(rs, "branch_group", None) and min_t < rs.stop_order <= max_t
    ]
    branch_hops = [
        rs for rs in sorted(route_stops, key=lambda r: r.stop_order)
        if getattr(rs, "branch_group", None) == branch_name and rs.stop_order <= branch_rs.stop_order
    ]
    return trunk_hops + branch_hops


def graph_span_sum(route_stops, mapping, rs_a, rs_b):
    hops = path_route_stops(route_stops, rs_a, rs_b)
    if hops is None:
        return None
    return sum(mapping.get(rs.stop_order, 0) for rs in hops)


def span_sum(mapping, order_a, order_b):
    min_o = min(order_a, order_b)
    max_o = max(order_a, order_b)
    return sum(val for order, val in mapping.items() if min_o < order <= max_o)


def relation_along_direction(route_stops, sighting_rs, user_rs, direction):
    if sighting_rs is None or user_rs is None:
        return "unreachable"
    if sighting_rs.id == user_rs.id:
        return "same"

    s_bg = getattr(sighting_rs, "branch_group", None)
    u_bg = getattr(user_rs, "branch_group", None)

    if s_bg and u_bg and s_bg != u_bg:
        return "sibling_other"

    if s_bg == u_bg:
        if direction == 'return':
            return "approaching" if sighting_rs.stop_order > user_rs.stop_order else "beyond"
        return "approaching" if sighting_rs.stop_order < user_rs.stop_order else "beyond"

    hub_rs = get_branch_hub(route_stops)
    hub_order = hub_rs.stop_order if hub_rs else user_rs.stop_order

    if not s_bg and u_bg:
        if direction == 'forward' and sighting_rs.stop_order <= hub_order:
            return "approaching"
        return "beyond"

    if s_bg and not u_bg:
        if direction == 'return' and user_rs.stop_order <= hub_order:
            return "approaching"
        return "beyond"

    return "beyond"


def route_corridor_totals(route_stops, hop_distances):
    trunk = [rs for rs in route_stops if not getattr(rs, "branch_group", None)]
    branches = {}
    for rs in route_stops:
        bg = getattr(rs, "branch_group", None)
        if bg:
            branches.setdefault(bg, []).append(rs)

    total_km = sum(hop_distances.get(rs.stop_order, 0.0) for rs in trunk)
    total_sec = sum((rs.avg_travel_seconds or 0) for rs in trunk)
    if branches:
        branch_km = max(sum(hop_distances.get(rs.stop_order, 0.0) for rs in grp) for grp in branches.values())
        branch_sec = max(sum((rs.avg_travel_seconds or 0) for rs in grp) for grp in branches.values())
        total_km += branch_km
        total_sec += branch_sec
    return round(total_km, 2), int(total_sec)


def estimate_live_corridor_speed(sightings, hop_distances, travel_times, direction, curr_time, route_stops=None):
    rs_by_id = {rs.id: rs for rs in route_stops} if route_stops else {}
    fresh = []
    for row in sightings:
        s_order, s_name, s_seen_at, s_user_id, s_rs_id, s_op_id, s_is_wp = row[:7]
        s_gps_verified = row[8] if len(row) > 8 else None
        if s_gps_verified is False:
            continue
        dt = datetime.datetime.fromisoformat(s_seen_at) if isinstance(s_seen_at, str) else s_seen_at
        age_sec = (curr_time - dt).total_seconds()
        if 0 <= age_sec <= 2700:
            fresh.append((s_order, dt, s_user_id, s_op_id, s_rs_id))

    if len(fresh) < 2:
        return None

    best_sample = None
    for i, (down_order, down_dt, down_uid, down_op, down_rs_id) in enumerate(fresh):
        if (curr_time - down_dt).total_seconds() > 2100:
            continue
        down_rs = rs_by_id.get(down_rs_id)
        for j in range(i + 1, len(fresh)):
            up_order, up_dt, up_uid, up_op, up_rs_id = fresh[j]
            up_rs = rs_by_id.get(up_rs_id)

            if down_rs and up_rs and route_stops:
                if relation_along_direction(route_stops, up_rs, down_rs, direction) != "approaching":
                    continue
                seg_km = graph_span_sum(route_stops, hop_distances, up_rs, down_rs)
                seg_base_sec = graph_span_sum(route_stops, travel_times, up_rs, down_rs)
                if seg_km is None or seg_base_sec is None:
                    continue
            else:
                is_valid_dir = (up_order > down_order) if direction == 'return' else (up_order < down_order)
                if not is_valid_dir:
                    continue
                seg_km = span_sum(hop_distances, up_order, down_order)
                seg_base_sec = span_sum(travel_times, up_order, down_order)

            dt_sec = (down_dt - up_dt).total_seconds()
            if dt_sec < 60 or dt_sec > 2700:
                continue
            if down_op and up_op and down_op != up_op:
                continue
            if seg_km < 0.5 or seg_base_sec <= 0:
                continue

            speed_kmh = seg_km / (dt_sec / 3600.0)
            ratio = dt_sec / float(seg_base_sec)
            if not (6.0 <= speed_kmh <= 85.0 and 0.4 <= ratio <= 4.0):
                continue

            same_rider = bool(down_uid and up_uid and down_uid == up_uid)
            base_speed_kmh = max(15.0, min(65.0, seg_km / (seg_base_sec / 3600.0)))
            raw_pace = max(0.70, min(2.50, base_speed_kmh / speed_kmh))
            blended_pace = round(0.35 + 0.65 * raw_pace, 3)

            if speed_kmh < 20.0 or blended_pace >= 1.35:
                traffic_status = "heavy"
            elif speed_kmh < 32.0 or blended_pace >= 1.15:
                traffic_status = "moderate"
            else:
                traffic_status = "smooth"

            candidate = {
                "live_speed_kmh": round(speed_kmh, 1),
                "baseline_speed_kmh": round(base_speed_kmh, 1),
                "pace_factor": blended_pace,
                "traffic_status": traffic_status,
                "same_rider": same_rider,
                "recency_sec": (curr_time - down_dt).total_seconds()
            }
            if best_sample is None:
                best_sample = candidate
            elif candidate["same_rider"] and not best_sample["same_rider"] and candidate["recency_sec"] <= 1200:
                best_sample = candidate
            break
        if best_sample and best_sample["same_rider"]:
            break

    return best_sample


def get_corridor_slots():
    slots = []
    for t in range(6 * 60, 10 * 60 + 1, 15):
        slots.append(t)
    for t in range(10 * 60 + 30, 12 * 60 + 1, 30):
        slots.append(t)
    for t in range(12 * 60 + 35, 14 * 60 + 1, 35):
        slots.append(t)
    for t in range(14 * 60 + 30, 18 * 60 + 1, 30):
        slots.append(t)
    for t in range(18 * 60 + 40, 20 * 60 + 1, 40):
        slots.append(t)
    return sorted(list(set(slots)))


def format_clock12h(total_minutes):
    total_minutes = total_minutes % (24 * 60)
    h = total_minutes // 60
    m = total_minutes % 60
    period = "AM" if h < 12 else "PM"
    h12 = h % 12 or 12
    return f"{h12}:{m:02d} {period}"


def get_departure_slots_info(now_ist):
    total_mins = now_ist.hour * 60 + now_ist.minute
    slots = get_corridor_slots()

    if total_mins > 20 * 60 or total_mins < 6 * 60:
        is_before_morning = total_mins < 6 * 60
        mins_to_morning = (6 * 60 - total_mins) if is_before_morning else (24 * 60 - total_mins + 6 * 60)
        return {
            "current_slot_time": "6:00 AM" if is_before_morning else "NO BUS",
            "current_slot_minutes": mins_to_morning if is_before_morning else 0,
            "upcoming_slots": [],
            "previous_slot_time": "8:00 PM",
            "is_closed": True,
            "message": f"First bus departs at 6:00 AM · in ~{mins_to_morning} min" if is_before_morning else "Last bus departs by 8:00 PM"
        }

    upcoming = [s for s in slots if s >= total_mins]
    if not upcoming:
        return {
            "current_slot_time": "NO BUS",
            "current_slot_minutes": 0,
            "upcoming_slots": [],
            "previous_slot_time": "8:00 PM",
            "is_closed": True,
            "message": "Last bus departs by 8:00 PM"
        }

    current_slot = upcoming[0]
    next_slots = upcoming[1:3]
    prev_slots = [s for s in slots if s < total_mins]
    prev_slot = prev_slots[-1] if prev_slots else None

    return {
        "current_slot_time": format_clock12h(current_slot),
        "current_slot_minutes": max(0, current_slot - total_mins),
        "upcoming_slots": [format_clock12h(s) for s in next_slots],
        "previous_slot_time": format_clock12h(prev_slot) if prev_slot is not None else None,
        "is_closed": False
    }


def match_departure_to_slot(seen_dt_ist):
    seen_mins = seen_dt_ist.hour * 60 + seen_dt_ist.minute
    slots = get_corridor_slots()
    closest = min(slots, key=lambda s: abs(s - seen_mins))
    diff = seen_mins - closest
    slot_str = format_clock12h(closest)
    seen_str = format_clock12h(seen_mins)

    if diff == 0:
        offset_text = "on time"
        short_offset = "on time"
    elif diff > 0:
        offset_text = f"+{diff}m late"
        short_offset = f"+{diff}m"
    else:
        offset_text = f"{abs(diff)}m early"
        short_offset = f"{diff}m"

    return {
        "scheduled_slot": slot_str,
        "actual_time": seen_str,
        "offset_minutes": diff,
        "offset_text": offset_text,
        "short_offset": short_offset,
        "summary": f"{slot_str} bus departed at {seen_str} ({short_offset})"
    }


def get_headway_schedule(is_origin=False, now_ist=None):
    if now_ist is None:
        now_ist = datetime.datetime.utcnow() + datetime.timedelta(hours=5, minutes=30)
    hour = now_ist.hour + now_ist.minute / 60.0

    if 6.0 <= hour < 10.0:
        headway = 15 if is_origin else 22
        tier = "Morning peak"
        desc = "Frequent departures every ~15 min" if is_origin else "Corridor headway ~22 min"
    elif 10.0 <= hour < 12.0:
        headway = 30
        tier = "Midday"
        desc = "Regular departures every ~30 min"
    elif 12.0 <= hour < 14.0:
        headway = 35 if is_origin else 40
        tier = "Afternoon slump"
        desc = "Departures every 35-40 min" if is_origin else "Corridor headway 35-40 min"
    elif 14.0 <= hour < 18.0:
        headway = 25 if is_origin else 30
        tier = "Evening corridor"
        desc = "Regular departures every ~30 min"
    elif 18.0 <= hour <= 20.0:
        headway = 35 if is_origin else 40
        tier = "Late evening"
        desc = "Final departures until 8:00 PM (last bus leaves 8:00 PM)"
    else:
        headway = 0
        tier = "Service Closed"
        desc = "Service ended for today (regular service runs 6:00 AM - 8:00 PM)"

    return {
        "headway_minutes": headway,
        "headway_seconds": headway * 60,
        "tier": tier,
        "description": desc,
        "is_night": hour > 20.0 or hour < 6.0
    }


def resolve_stop_roles(route_stops, target_rs, direction):
    primary_stops = [rs for rs in route_stops if not getattr(rs, "is_waypoint", False)] or route_stops
    trunk_primary = [rs for rs in primary_stops if not getattr(rs, "branch_group", None)] or primary_stops
    first_rs = trunk_primary[0]
    branch_terminals = get_branch_terminals(route_stops, primary_only=True)
    terminal_ids = {rs.id for rs in branch_terminals}

    stop_name = target_rs.stop.name if target_rs and target_rs.stop else ""
    stop_name_lower = stop_name.lower()
    is_waypoint = bool(getattr(target_rs, "is_waypoint", False))

    if is_waypoint:
        is_origin = False
        is_terminus = False
    elif direction == 'return':
        is_origin = (
            target_rs.id in terminal_ids
            or bool(getattr(target_rs, "branch_group", None))
            or ('delhi' in stop_name_lower or 'anand vihar' in stop_name_lower or 'kaushambi' in stop_name_lower)
        )
        is_terminus = (target_rs.id == first_rs.id) or ('hapur' in stop_name_lower)
    else:
        is_origin = (target_rs.id == first_rs.id) or ('hapur' in stop_name_lower)
        is_terminus = (
            target_rs.id in terminal_ids
            or bool(getattr(target_rs, "branch_group", None))
            or ('delhi' in stop_name_lower or 'anand vihar' in stop_name_lower or 'kaushambi' in stop_name_lower)
        )

    return is_origin, is_terminus, first_rs, branch_terminals


def compute_origin_travel_minutes(route_stops, target_rs, direction):
    is_origin, _, first_rs, branch_terminals = resolve_stop_roles(route_stops, target_rs, direction)
    if is_origin:
        return 0
    travel_times = {rs.stop_order: (rs.avg_travel_seconds or 0) for rs in route_stops}
    if direction == 'return':
        candidates = [
            c for c in [
                graph_span_sum(route_stops, travel_times, term_rs, target_rs)
                for term_rs in branch_terminals
            ]
            if c is not None
        ]
        cum_sec = max(candidates) if candidates else 0
    else:
        cum_sec = graph_span_sum(route_stops, travel_times, first_rs, target_rs) or 0
    return max(0, round(cum_sec / 60.0))


def check_sighting_service_window(ist_now, is_origin=False, cum_travel_min=0):
    total_mins = ist_now.hour * 60 + ist_now.minute
    if total_mins < 345 or total_mins >= 1350:
        return False, "Service has ended for today (sightings reopen at 6:00 AM IST)."
    if is_origin and total_mins > 1230:
        return False, "Departures have closed for today (service runs 6:00 AM - 8:00 PM IST)."
    offset_mins = max(0, int(cum_travel_min or 0))
    if total_mins > (1230 + offset_mins):
        last_bus_str = format_clock12h(1200 + offset_mins)
        return False, f"Service has ended at this stop for today (last bus ~{last_bus_str} IST; reopens 6:00 AM)."
    return True, None


def filter_live_arrival_predictions(session, preds):
    if not preds:
        return []
    rs_ids = {p.route_stop_id for p in preds if getattr(p, "route_stop_id", None)}
    if not rs_ids:
        return []
    rs_rows = session.scalars(select(RouteStop).where(RouteStop.id.in_(rs_ids))).all()
    rs_by_id = {rs.id: rs for rs in rs_rows}
    route_ids = {rs.route_id for rs in rs_rows}
    stops_by_route = {}
    if route_ids:
        all_rs = session.scalars(
            select(RouteStop)
            .where(RouteStop.route_id.in_(route_ids))
            .order_by(RouteStop.stop_order)
        ).all()
        for rs in all_rs:
            stops_by_route.setdefault(rs.route_id, []).append(rs)

    live_preds = []
    for p in preds:
        if getattr(p, "status", None) != "live":
            continue
        rs = rs_by_id.get(p.route_stop_id)
        if rs is None:
            continue
        r_stops = stops_by_route.get(rs.route_id) or [rs]
        direction = getattr(p, "direction", "forward") or "forward"
        is_origin, _, _, _ = resolve_stop_roles(r_stops, rs, direction)
        if not is_origin:
            live_preds.append(p)
    return live_preds


def consolidate_approaching_buses(route_stops, travel_times, pace_factor, approaching_buses, direction):
    ordered = sorted(
        approaching_buses,
        key=lambda b: (
            1 if b.get("gps_verified") is False else 0,
            b["seen_ago_seconds"]
        )
    )
    kept = []
    for candidate in ordered:
        c_rs = candidate.get("rs")
        c_unverified = candidate.get("gps_verified") is False
        superseded = False
        for newer in kept:
            n_rs = newer.get("rs")
            n_unverified = newer.get("gps_verified") is False
            if not c_unverified and n_unverified:
                continue
            if candidate["seen_ago_seconds"] <= newer["seen_ago_seconds"]:
                continue
            if c_rs is None or n_rs is None:
                continue
            if relation_along_direction(route_stops, c_rs, n_rs, direction) != "approaching":
                continue
            delta_t = candidate["seen_ago_seconds"] - newer["seen_ago_seconds"]
            seg_sec = graph_span_sum(route_stops, travel_times, c_rs, n_rs) or 0
            adjusted_seg = seg_sec * pace_factor
            matches_travel = adjusted_seg > 0 and (0.40 * adjusted_seg <= delta_t <= 1.85 * adjusted_seg)
            converges_eta = abs(candidate["eta_seconds"] - newer["eta_seconds"]) <= 360
            if matches_travel or converges_eta:
                superseded = True
                break
        if not superseded:
            kept.append(candidate)
    return kept


def calculate_eta(route_stop_id, direction='forward'):
    with get_session() as session:
        this_stop = session.get(RouteStop, route_stop_id)

        if this_stop is None:
            return {"status": "error", "message": "stop not found"}, 404

        route_id = this_stop.route_id
        user_stop_order = this_stop.stop_order

        route_stops = session.scalars(
            select(RouteStop)
            .where(RouteStop.route_id == route_id)
            .order_by(RouteStop.stop_order)
        ).all()

        if not route_stops:
            return {"status": "error", "message": "no route stops found"}, 404

        rs_by_id = {rs.id: rs for rs in route_stops}
        is_origin, is_terminus, first_rs, branch_terminals = resolve_stop_roles(route_stops, this_stop, direction)
        terminal_ids = {rs.id for rs in branch_terminals}

        now_ist = datetime.datetime.utcnow() + datetime.timedelta(hours=5, minutes=30)
        sched = get_headway_schedule(is_origin=is_origin, now_ist=now_ist)
        headway_min = sched["headway_minutes"]
        headway_sec = sched["headway_seconds"]
        slots_info = get_departure_slots_info(now_ist)

        travel_times = {rs.stop_order: (rs.avg_travel_seconds or 0) for rs in route_stops}
        hop_distances = compute_hop_distances(route_stops)

        stmt = (
            select(
                RouteStop.stop_order,
                Stop.name,
                Sighting.seen_at,
                Sighting.user_id,
                RouteStop.id,
                Sighting.operator_id,
                RouteStop.is_waypoint,
                Sighting.service_type,
                Sighting.gps_verified
            )
            .join(RouteStop, Sighting.route_stop_id == RouteStop.id)
            .join(Stop, RouteStop.stop_id == Stop.id)
            .where(
                RouteStop.route_id == route_id,
                Sighting.direction == direction
            )
            .order_by(Sighting.seen_at.desc())
        )
        sightings = session.execute(stmt).all()

        curr_time = datetime.datetime.utcnow()
        live_speed = estimate_live_corridor_speed(
            sightings, hop_distances, travel_times, direction, curr_time, route_stops=route_stops
        )
        pace_factor = live_speed["pace_factor"] if live_speed else 1.0

        approaching_buses = []
        passed_sightings = []
        origin_sightings = []
        fresh_sightings_count = 0
        freshest_seen_at = None
        seen_users = set()

        for sighting_stop_order, s_stop_name, seen_at, user_id, s_rs_id, s_op_id, s_is_wp, s_service_type, s_gps_verified in sightings:
            sighting_rs = rs_by_id.get(s_rs_id)
            if isinstance(seen_at, str):
                seen_at_formatted = datetime.datetime.fromisoformat(seen_at)
            else:
                seen_at_formatted = seen_at

            age = curr_time - seen_at_formatted
            max_age_sec = 900 if s_gps_verified is False else 2700
            if age.total_seconds() < 0 or age.total_seconds() > max_age_sec:
                continue

            if user_id and user_id in seen_users:
                continue
            if user_id:
                seen_users.add(user_id)

            rel = relation_along_direction(route_stops, sighting_rs, this_stop, direction)
            if rel in ("unreachable", "sibling_other"):
                continue

            if freshest_seen_at is None:
                freshest_seen_at = seen_at_formatted

            fresh_sightings_count += 1
            elapsed = age.total_seconds()

            if is_origin:
                if s_rs_id == route_stop_id:
                    origin_sightings.append((elapsed, s_stop_name, seen_at_formatted, s_gps_verified))
                elif rel == "beyond":
                    passed_sightings.append((elapsed, seen_at_formatted))
                continue

            if rel == "beyond":
                extra_span = graph_span_sum(route_stops, travel_times, this_stop, sighting_rs)
                if extra_span is not None:
                    extra_travel = round(extra_span * pace_factor)
                    passed_stop_elapsed = elapsed + extra_travel
                    if passed_stop_elapsed <= 900:
                        passed_sightings.append((passed_stop_elapsed, seen_at_formatted))
                continue

            if rel == "same":
                if elapsed <= 180:
                    approaching_buses.append({
                        "eta_seconds": 0,
                        "eta_minutes": 0,
                        "arriving_now": True,
                        "spotted_at": s_stop_name,
                        "spotted_is_waypoint": bool(s_is_wp),
                        "gps_verified": s_gps_verified,
                        "distance_km": 0.1,
                        "seen_ago_seconds": int(elapsed),
                        "seen_ago_minutes": max(0, round(elapsed / 60)),
                        "rs": sighting_rs
                    })
                elif elapsed <= 900:
                    passed_sightings.append((elapsed, seen_at_formatted))
                continue

            base_remaining_seconds = graph_span_sum(route_stops, travel_times, sighting_rs, this_stop)
            total_span_km = graph_span_sum(route_stops, hop_distances, sighting_rs, this_stop)
            if base_remaining_seconds is None or total_span_km is None:
                continue

            adjusted_remaining = round(base_remaining_seconds * pace_factor)
            eta_seconds = adjusted_remaining - elapsed

            if eta_seconds > 0:
                if total_span_km > 0 and adjusted_remaining > 0:
                    frac = max(0.0, min(1.0, eta_seconds / float(adjusted_remaining)))
                    dist_away_km = round(max(0.1, total_span_km * frac), 1)
                else:
                    dist_away_km = None

                approaching_buses.append({
                    "eta_seconds": int(eta_seconds),
                    "eta_minutes": max(1, round(eta_seconds / 60)),
                    "spotted_at": s_stop_name,
                    "spotted_is_waypoint": bool(s_is_wp),
                    "gps_verified": s_gps_verified,
                    "distance_km": dist_away_km,
                    "seen_ago_seconds": int(elapsed),
                    "seen_ago_minutes": max(0, round(elapsed / 60)),
                    "rs": sighting_rs
                })
            elif eta_seconds >= -180:
                approaching_buses.append({
                    "eta_seconds": 0,
                    "eta_minutes": 0,
                    "arriving_now": True,
                    "spotted_at": s_stop_name,
                    "spotted_is_waypoint": bool(s_is_wp),
                    "gps_verified": s_gps_verified,
                    "distance_km": 0.1,
                    "seen_ago_seconds": int(elapsed),
                    "seen_ago_minutes": max(0, round(elapsed / 60)),
                    "rs": sighting_rs
                })
            else:
                passed_stop_elapsed = elapsed - adjusted_remaining
                if passed_stop_elapsed <= 900:
                    passed_sightings.append((passed_stop_elapsed, seen_at_formatted))

        upcoming_str = ("Upcoming: " + " · ".join(slots_info["upcoming_slots"])) if (slots_info and slots_info.get("upcoming_slots")) else ""
        origin_name_label = "Hapur" if direction == 'forward' else "Delhi"
        latest_evening_dep_time = None
        latest_evening_dep_offset = None
        for row in sightings:
            s_order, s_name, s_seen_at, _, s_rs_id = row[0], row[1], row[2], row[3], row[4]
            row_rs = rs_by_id.get(s_rs_id)
            row_is_origin = (s_rs_id == first_rs.id) if direction == 'forward' else (s_rs_id in terminal_ids or bool(getattr(row_rs, "branch_group", None)))
            if row_is_origin:
                dt = datetime.datetime.fromisoformat(s_seen_at) if isinstance(s_seen_at, str) else s_seen_at
                ist = dt + datetime.timedelta(hours=5, minutes=30)
                if ist.date() == now_ist.date() and ist.hour >= 17:
                    dep_m = match_departure_to_slot(ist)
                    latest_evening_dep_time = dep_m['actual_time']
                    latest_evening_dep_offset = dep_m['short_offset']
                    break

        if is_origin:
            night_dep_msg = f"Last bus departed at {latest_evening_dep_time} ({latest_evening_dep_offset})" if latest_evening_dep_time else "Last bus from depot departs by 8:00 PM"
        elif is_terminus:
            night_dep_msg = "Last bus arrived · Service ended for today" if latest_evening_dep_time else "Last bus terminates here by ~9:30 PM"
        else:
            night_dep_msg = f"Last bus passed · Departed {origin_name_label} at {latest_evening_dep_time}" if latest_evening_dep_time else f"Last bus from {origin_name_label} departs by 8:00 PM"

        if is_origin:
            if origin_sightings:
                verified_origin = [o for o in origin_sightings if o[3] is not False]
                chosen_origin = verified_origin[0] if verified_origin else origin_sightings[0]
                latest_origin_elapsed, origin_name, origin_seen_dt, _ = chosen_origin
                origin_seen_ist = origin_seen_dt + datetime.timedelta(hours=5, minutes=30)
                dep_match = match_departure_to_slot(origin_seen_ist)
                remaining = headway_sec - latest_origin_elapsed
                elapsed_min = max(0, round(latest_origin_elapsed / 60))

                if slots_info.get("is_closed"):
                    return {
                        "status": "closed",
                        "eta seconds": 0,
                        "eta minutes": 0,
                        "clock_time": "NO BUS",
                        "upcoming_text": "",
                        "spotted at": origin_name,
                        "is_departure": True,
                        "is_closed": True,
                        "reports_count": fresh_sightings_count,
                        "seen_ago_minutes": elapsed_min,
                        "seen_ago_seconds": int(latest_origin_elapsed),
                        "headway_minutes": 0,
                        "tier": sched["tier"],
                        "departure_match": dep_match,
                        "message": f"Last bus departed at {dep_match['actual_time']} ({dep_match['short_offset']})"
                    }

                if remaining > 60:
                    rem_sec = int(remaining)
                    rem_min = max(1, round(remaining / 60))
                    msg = f"{dep_match['summary']} · Next in ~{rem_min} min"
                else:
                    rem_sec = 60
                    rem_min = 1
                    msg = f"{dep_match['summary']} · Next bus due to depart now"

                return {
                    "status": "live",
                    "eta seconds": rem_sec,
                    "eta minutes": rem_min,
                    "clock_time": slots_info["current_slot_time"],
                    "upcoming_text": upcoming_str,
                    "spotted at": origin_name,
                    "is_departure": True,
                    "reports_count": fresh_sightings_count,
                    "seen_ago_minutes": elapsed_min,
                    "seen_ago_seconds": int(latest_origin_elapsed),
                    "headway_minutes": headway_min,
                    "tier": sched["tier"],
                    "departure_match": dep_match,
                    "message": msg
                }

            cur_mins = slots_info["current_slot_minutes"]
            if slots_info.get("is_closed"):
                return {
                    "status": "closed",
                    "eta minutes": 0,
                    "clock_time": "NO BUS",
                    "upcoming_text": "",
                    "headway_minutes": 0,
                    "is_departure": True,
                    "is_closed": True,
                    "reports_count": 0,
                    "tier": sched["tier"],
                    "message": night_dep_msg
                }

            dep_msg = f"Scheduled slot · Departs in ~{cur_mins} min" if cur_mins > 0 else "Scheduled slot · Departing now"

            return {
                "status": "scheduled",
                "eta minutes": max(0, cur_mins),
                "clock_time": slots_info["current_slot_time"],
                "upcoming_text": upcoming_str,
                "headway_minutes": headway_min,
                "is_departure": True,
                "reports_count": 0,
                "tier": sched["tier"],
                "message": dep_msg
            }

        if approaching_buses:
            approaching_buses = consolidate_approaching_buses(
                route_stops, travel_times, pace_factor, approaching_buses, direction
            )
            approaching_buses.sort(
                key=lambda b: (
                    1 if b.get("gps_verified") is False else 0,
                    0 if b.get("arriving_now") else 1,
                    b["eta_seconds"]
                )
            )
            earliest = approaching_buses[0]
            is_arriving = bool(earliest.get("arriving_now") or earliest["eta_seconds"] <= 0)

            dist_val = 0.1 if is_arriving else earliest["distance_km"]
            sec_val = 0 if is_arriving else earliest["eta_seconds"]
            min_val = 0 if is_arriving else earliest["eta_minutes"]

            spotted_label = f"Spotted at {earliest['spotted_at']}"
            ago_text = f"{earliest['seen_ago_minutes']}m ago" if earliest['seen_ago_minutes'] > 0 else "just now"
            if is_arriving:
                msg = f"Arriving now · {spotted_label} ({ago_text})"
            else:
                msg = None

            response = {
                "status": "live",
                "eta seconds": sec_val,
                "eta minutes": min_val,
                "is_arriving": is_arriving,
                "spotted at": earliest["spotted_at"],
                "spotted_is_waypoint": earliest["spotted_is_waypoint"],
                "gps_unverified": earliest.get("gps_verified") is False,
                "distance_km": dist_val,
                "live_speed_kmh": live_speed["live_speed_kmh"] if live_speed else None,
                "traffic_status": live_speed["traffic_status"] if live_speed else None,
                "reports_count": fresh_sightings_count,
                "seen_ago_minutes": earliest["seen_ago_minutes"],
                "seen_ago_seconds": earliest["seen_ago_seconds"],
                "headway_minutes": headway_min,
                "tier": sched["tier"]
            }
            if msg:
                response["message"] = msg

            if len(approaching_buses) > 1:
                subsequent = approaching_buses[1]
                response["subsequent bus"] = {
                    "eta minutes": subsequent["eta_minutes"],
                    "spotted at": subsequent["spotted_at"],
                    "distance_km": subsequent["distance_km"]
                }

            return response

        if passed_sightings:
            min_elapsed, _ = min(passed_sightings, key=lambda x: x[0])
            passed_mins = max(0, round(min_elapsed / 60))

            if sched["is_night"]:
                return {
                    "status": "closed",
                    "clock_time": "NO BUS",
                    "eta minutes": 0,
                    "headway_minutes": 0,
                    "is_closed": True,
                    "reports_count": fresh_sightings_count,
                    "seen_ago_minutes": passed_mins,
                    "seen_ago_seconds": int(min_elapsed),
                    "tier": sched["tier"],
                    "message": f"Last bus passed {passed_mins}m ago" if passed_mins <= 30 else night_dep_msg
                }

            if passed_mins <= 15:
                if headway_min > passed_mins:
                    next_mins = max(1, headway_min - passed_mins)
                else:
                    next_mins = headway_min

                if is_terminus:
                    if passed_mins <= 2:
                        msg = f"Bus just arrived · Next bus expected in ~{next_mins} min"
                    else:
                        msg = f"Bus arrived ~{passed_mins}m ago · Next bus expected in ~{next_mins} min"
                else:
                    if passed_mins <= 2:
                        msg = f"Bus just passed · Next bus expected in ~{next_mins} min"
                    else:
                        msg = f"Bus passed ~{passed_mins}m ago · Next bus expected in ~{next_mins} min"

                return {
                    "status": "passed",
                    "eta minutes": next_mins,
                    "next bus approx mins": next_mins,
                    "headway_minutes": headway_min,
                    "reports_count": fresh_sightings_count,
                    "seen_ago_minutes": passed_mins,
                    "seen_ago_seconds": int(min_elapsed),
                    "tier": sched["tier"],
                    "message": msg
                }

        if direction == 'return':
            origin_candidates = [
                c for c in [
                    graph_span_sum(route_stops, travel_times, term_rs, this_stop)
                    for term_rs in branch_terminals
                ]
                if c is not None
            ]
            cum_travel_sec = min(origin_candidates) if origin_candidates else 0
        else:
            cum_travel_sec = graph_span_sum(route_stops, travel_times, first_rs, this_stop) or 0

        cum_travel_min = max(0, round(cum_travel_sec / 60.0))
        slots = get_corridor_slots()
        total_mins = now_ist.hour * 60 + now_ist.minute

        if total_mins < 5 * 60:
            first_arr_str = format_clock12h(slots[0] + cum_travel_min)
            return {
                "status": "closed",
                "clock_time": "NO BUS",
                "eta minutes": 0,
                "headway_minutes": 0,
                "is_closed": True,
                "reports_count": 0,
                "tier": "Service Closed",
                "message": f"First bus departs {origin_name_label} at 6:00 AM · Expected at ~{first_arr_str}"
            }

        scheduled_arrivals = [(s, s + cum_travel_min) for s in slots]
        upcoming_arrivals = [(orig_s, arr) for orig_s, arr in scheduled_arrivals if arr >= total_mins]

        if upcoming_arrivals:
            orig_s, next_arr = upcoming_arrivals[0]
            rem_mins = max(0, next_arr - total_mins)
            clock_str = format_clock12h(next_arr)
            orig_str = format_clock12h(orig_s)

            if rem_mins == 0:
                msg = f"Scheduled slot ({orig_str} from {origin_name_label}) · Due now"
            elif rem_mins == 1:
                msg = f"Scheduled slot ({orig_str} from {origin_name_label}) · Expected in ~1 min"
            else:
                msg = f"Scheduled slot ({orig_str} from {origin_name_label}) · Expected at ~{clock_str}"

            if is_terminus:
                msg += " · Bus terminates here"

            upcoming_text = ""
            if len(upcoming_arrivals) > 1:
                next_few = [format_clock12h(arr) for _, arr in upcoming_arrivals[1:3]]
                if next_few:
                    upcoming_text = "Upcoming: " + " · ".join(next_few)

            return {
                "status": "scheduled",
                "eta minutes": rem_mins,
                "clock_time": clock_str,
                "upcoming_text": upcoming_text,
                "headway_minutes": headway_min,
                "reports_count": 0,
                "tier": sched["tier"],
                "message": msg
            }

        return {
            "status": "closed",
            "clock_time": "NO BUS",
            "eta minutes": 0,
            "headway_minutes": 0,
            "is_closed": True,
            "reports_count": 0,
            "tier": sched["tier"],
            "message": night_dep_msg
        }
