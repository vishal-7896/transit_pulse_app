from datetime import datetime, timedelta
import inspect
import os
import hmac
import secrets

from flask import redirect, url_for, request, flash, abort, session as flask_session
from flask_admin import Admin, AdminIndexView, expose
from flask_admin.form import SecureForm

try:
    import flask_admin.contrib.sqla._types as _fa_types
    if not hasattr(_fa_types, 'T_SESSION'):
        _fa_types.T_SESSION = object
except Exception:
    pass

from flask_admin.contrib.sqla import ModelView
from wtforms.fields import FloatField
from sqlalchemy import select, func
from sqlalchemy.orm import scoped_session, sessionmaker, joinedload
from werkzeug.security import check_password_hash, generate_password_hash
from dotenv import load_dotenv

from db import get_session
from eta import compute_hop_distances, route_corridor_totals, filter_live_arrival_predictions
from alchemy_models import (
    engine, Route, Stop, RouteStop, Operator,
    User, Sighting, Feedback, PosterScan, PredictionLog
)

load_dotenv()

IST_OFFSET = timedelta(hours=5, minutes=30)

ADMIN_USERNAME = os.getenv("ADMIN_USERNAME", "tp_admin_corridor")
ADMIN_PASSWORD_HASH = os.getenv("ADMIN_PASSWORD_HASH")
if not ADMIN_PASSWORD_HASH:
    admin_plain = os.getenv("ADMIN_PASSWORD")
    if admin_plain:
        ADMIN_PASSWORD_HASH = generate_password_hash(admin_plain)
    elif os.getenv("FLASK_ENV") != "production" and not os.getenv("RENDER"):
        ADMIN_PASSWORD_HASH = generate_password_hash("transitpulse_dev_local_only")
    else:
        ADMIN_PASSWORD_HASH = None


def credentials_ok(username, password):
    if not ADMIN_PASSWORD_HASH or not ADMIN_USERNAME:
        return False
    return (
        hmac.compare_digest(username or "", ADMIN_USERNAME)
        and check_password_hash(ADMIN_PASSWORD_HASH, password or "")
    )


def get_admin_csrf_token():
    token = flask_session.get("admin_csrf_token")
    if not token:
        token = secrets.token_urlsafe(32)
        flask_session["admin_csrf_token"] = token
    return token


def _fmt_km(value):
    if not value:
        return "0 km"
    formatted = f"{float(value):.2f}".rstrip("0").rstrip(".")
    return f"{formatted} km"


def _fmt_duration(total_seconds):
    total_minutes = max(0, int(round((total_seconds or 0) / 60)))
    hours = total_minutes // 60
    minutes = total_minutes % 60
    if hours > 0:
        return f"{hours} h {minutes} min"
    return f"{minutes} min"


def get_sidebar_counts():
    with get_session() as session:
        return {
            "routes": session.scalar(select(func.count(Route.id))) or 0,
            "stops": session.scalar(select(func.count(Stop.id))) or 0,
            "route_stops": session.scalar(select(func.count(RouteStop.id))) or 0,
            "operators": session.scalar(select(func.count(Operator.id))) or 0,
            "sightings": session.scalar(select(func.count(Sighting.id))) or 0,
            "feedback": session.scalar(select(func.count(Feedback.id))) or 0,
            "poster_scans": session.scalar(select(func.count(PosterScan.id))) or 0,
            "users": session.scalar(select(func.count(User.id))) or 0,
        }


def build_corridor_overview_data(range_key="today", route_id=None, stop_id=None):
    if range_key not in ("today", "7d", "30d"):
        range_key = "today"

    now_utc = datetime.utcnow()
    now_ist = now_utc + IST_OFFSET
    today_ist = now_ist.date()

    if range_key == "today":
        start_ist = datetime.combine(today_ist, datetime.min.time())
        prev_start_ist = start_ist - timedelta(days=1)
        prev_end_ist = start_ist
        window_days = 1
        window_label = "today"
    elif range_key == "7d":
        start_ist = datetime.combine(today_ist - timedelta(days=6), datetime.min.time())
        prev_start_ist = start_ist - timedelta(days=7)
        prev_end_ist = start_ist
        window_days = 7
        window_label = "last 7 days"
    else:
        start_ist = datetime.combine(today_ist - timedelta(days=29), datetime.min.time())
        prev_start_ist = start_ist - timedelta(days=30)
        prev_end_ist = start_ist
        window_days = 30
        window_label = "last 30 days"

    start_utc = start_ist - IST_OFFSET
    prev_start_utc = prev_start_ist - IST_OFFSET
    prev_end_utc = prev_end_ist - IST_OFFSET
    seven_days_start_utc = datetime.combine(today_ist - timedelta(days=6), datetime.min.time()) - IST_OFFSET

    with get_session() as session:
        routes = session.scalars(select(Route).order_by(Route.id)).all()
        selected_route = None
        if route_id:
            selected_route = next((r for r in routes if r.id == route_id), None)
        if not selected_route and routes:
            selected_route = routes[0]

        route_stops = []
        hop_distances = {}
        if selected_route:
            route_stops = session.scalars(
                select(RouteStop)
                .options(joinedload(RouteStop.stop))
                .where(RouteStop.route_id == selected_route.id)
                .order_by(RouteStop.stop_order)
            ).all()
            hop_distances = compute_hop_distances(route_stops)

        rs_ids = [rs.id for rs in route_stops]
        total_km, total_seconds = route_corridor_totals(route_stops, hop_distances)

        sighting_stmt = (
            select(Sighting)
            .options(
                joinedload(Sighting.route_stop).joinedload(RouteStop.stop),
                joinedload(Sighting.operator),
            )
            .where(Sighting.seen_at >= prev_start_utc)
            .order_by(Sighting.seen_at.desc())
        )
        if rs_ids:
            sighting_stmt = sighting_stmt.where(Sighting.route_stop_id.in_(rs_ids))
        all_window_sightings = session.scalars(sighting_stmt).all()

        curr_sightings = [s for s in all_window_sightings if s.seen_at >= start_utc]
        prev_sightings = [s for s in all_window_sightings if prev_start_utc <= s.seen_at < prev_end_utc]

        stop_counts = {rs.id: 0 for rs in route_stops}
        for s in curr_sightings:
            if s.route_stop_id in stop_counts:
                stop_counts[s.route_stop_id] += 1

        max_stop_count = max(stop_counts.values(), default=0)

        filtered_rs = None
        if stop_id:
            filtered_rs = next((rs for rs in route_stops if rs.id == stop_id), None)

        chain_stops = []
        main_stops = []
        spur_stops = []
        first_branch_group = None
        for idx, rs in enumerate(route_stops):
            cnt = stop_counts.get(rs.id, 0)
            bar_px = 3 if cnt == 0 or max_stop_count == 0 else max(8, round((cnt / max_stop_count) * 64))
            bar_w_px = 4 if cnt == 0 or max_stop_count == 0 else max(10, round((cnt / max_stop_count) * 44))
            is_busiest = max_stop_count > 0 and cnt == max_stop_count
            is_selected = filtered_rs.id == rs.id if filtered_rs else is_busiest
            bg = getattr(rs, "branch_group", None)
            if bg and first_branch_group is None:
                first_branch_group = bg
            item = {
                "route_stop_id": rs.id,
                "name": rs.stop.name if rs.stop else f"Stop {rs.stop_order}",
                "km_label": _fmt_km(hop_distances.get(rs.stop_order, 0.0)),
                "count": cnt,
                "bar_px": bar_px,
                "bar_w_px": bar_w_px,
                "is_selected": is_selected,
                "is_waypoint": bool(getattr(rs, "is_waypoint", False)),
                "branch_group": bg,
                "is_terminus": idx == 0 or bool(bg) or idx == len(route_stops) - 1,
            }
            chain_stops.append(item)
            if not bg or bg == first_branch_group:
                main_stops.append(item)
            else:
                spur_stops.append(item)

        has_y_branch = bool(first_branch_group and spur_stops)
        branch_hub_col = max(1, sum(1 for s in main_stops if not s["branch_group"]))
        total_chain_cols = len(main_stops) + len(spur_stops) if has_y_branch else len(main_stops)

        scoped_curr = [
            s for s in curr_sightings
            if not filtered_rs or s.route_stop_id == filtered_rs.id
        ]
        scoped_prev = [
            s for s in prev_sightings
            if not filtered_rs or s.route_stop_id == filtered_rs.id
        ]

        sightings_total = len(scoped_curr)
        prev_total = len(scoped_prev)
        delta_label = None
        delta_neg = False
        if prev_total > 0:
            pct = round(((sightings_total - prev_total) / prev_total) * 100)
            delta_label = f"{pct:+d}%"
            delta_neg = pct < 0

        hour_buckets = {h: 0 for h in range(6, 23)}
        prev_hour_buckets = {h: 0 for h in range(6, 23)}
        for s in scoped_curr:
            h = (s.seen_at + IST_OFFSET).hour
            if 6 <= h <= 22:
                hour_buckets[h] += 1
        for s in scoped_prev:
            h = (s.seen_at + IST_OFFSET).hour
            if 6 <= h <= 22:
                prev_hour_buckets[h] += 1

        if window_days > 1:
            prev_hour_norm = {h: round(prev_hour_buckets[h] / window_days, 1) for h in range(6, 23)}
            curr_hour_display = {h: hour_buckets[h] for h in range(6, 23)}
        else:
            prev_hour_norm = prev_hour_buckets
            curr_hour_display = hour_buckets

        scale_max = max(
            max(curr_hour_display.values(), default=0),
            max(prev_hour_norm.values(), default=0),
            1,
        )
        hourly_bars = []
        for h in range(6, 23):
            cnt = curr_hour_display[h]
            prev_cnt = prev_hour_norm[h]
            bar_px = 0 if cnt == 0 else max(6, round((cnt / scale_max) * 128))
            tick_px = None
            if prev_cnt > 0:
                tick_px = max(3, min(126, round((prev_cnt / scale_max) * 128)))
            hourly_bars.append({
                "label": f"{h:02d}",
                "count": cnt,
                "bar_px": bar_px,
                "tick_px": tick_px,
                "is_rush": h in (7, 8, 16, 17),
                "is_partial": range_key == "today" and h == now_ist.hour,
            })

        recent_source = scoped_curr
        recent_from_archive = False
        if not recent_source:
            fallback_stmt = (
                select(Sighting)
                .options(
                    joinedload(Sighting.route_stop).joinedload(RouteStop.stop),
                    joinedload(Sighting.operator),
                )
                .order_by(Sighting.seen_at.desc())
                .limit(3)
            )
            if filtered_rs:
                fallback_stmt = fallback_stmt.where(Sighting.route_stop_id == filtered_rs.id)
            elif rs_ids:
                fallback_stmt = fallback_stmt.where(Sighting.route_stop_id.in_(rs_ids))
            recent_source = session.scalars(fallback_stmt).all()
            recent_from_archive = bool(recent_source)

        recent_sightings = []
        for s in recent_source[:3]:
            seen_ist = s.seen_at + IST_OFFSET
            stop_name = s.route_stop.stop.name if s.route_stop and s.route_stop.stop else "Unknown stop"
            op_name = (
                (s.operator.short_code or s.operator.name)
                if s.operator else "Commuter"
            )
            direction_label = "Return" if s.direction == "return" else "Forward"
            crowd = (s.crowd_level or "moderate").lower()
            if crowd == "empty":
                crowd_label = "Empty seats"
                crowd_tone = "ok"
                dot_tone = ""
            elif crowd == "packed":
                crowd_label = "Packed"
                crowd_tone = "r"
                dot_tone = "f"
            else:
                crowd_label = "Moderate"
                crowd_tone = "f"
                dot_tone = "m"

            boarded_note = "Confirmed trip boarding." if s.is_trip_confirmation else "Commuter stop sighting."
            dest_note = "Heading back toward Hapur." if s.direction == "return" else "Heading toward Delhi."
            if s.gps_verified is False:
                gps_note = "GPS unverified (reduced weight)."
            elif s.gps_verified is True:
                gps_note = "GPS verified."
            else:
                gps_note = None
            desc_parts = [dest_note, boarded_note]
            if gps_note:
                desc_parts.append(gps_note)

            recent_sightings.append({
                "time": seen_ist.strftime("%H:%M"),
                "date_label": seen_ist.strftime("%d %b") if recent_from_archive else "",
                "stop_name": stop_name,
                "operator": op_name,
                "direction": direction_label,
                "crowd_label": crowd_label,
                "crowd_tone": crowd_tone,
                "dot_tone": dot_tone,
                "boarded": bool(s.is_trip_confirmation),
                "description": " ".join(desc_parts),
            })

        pred_stmt = select(PredictionLog).where(PredictionLog.predicted_at >= start_utc)
        if filtered_rs:
            pred_stmt = pred_stmt.where(PredictionLog.route_stop_id == filtered_rs.id)
        elif rs_ids:
            pred_stmt = pred_stmt.where(PredictionLog.route_stop_id.in_(rs_ids))
        window_preds = session.scalars(pred_stmt).all()
        verified_preds = filter_live_arrival_predictions(
            session,
            [p for p in window_preds if p.error_minutes is not None]
        )
        pred_scope_label = window_label

        if not verified_preds and range_key == "today":
            all_pred_stmt = select(PredictionLog).where(PredictionLog.error_minutes.is_not(None))
            if filtered_rs:
                all_pred_stmt = all_pred_stmt.where(PredictionLog.route_stop_id == filtered_rs.id)
            elif rs_ids:
                all_pred_stmt = all_pred_stmt.where(PredictionLog.route_stop_id.in_(rs_ids))
            verified_preds = filter_live_arrival_predictions(session, session.scalars(all_pred_stmt).all())
            if verified_preds:
                pred_scope_label = "all verified logs"

        within_2m = 0
        drift_2_5m = 0
        over_5m = 0
        stop_error_counts = {}
        abs_errors = []
        for p in verified_preds:
            err = abs(float(p.error_minutes))
            abs_errors.append(err)
            if err <= 2.0:
                within_2m += 1
            elif err <= 5.0:
                drift_2_5m += 1
            else:
                over_5m += 1
                stop_error_counts[p.route_stop_id] = stop_error_counts.get(p.route_stop_id, 0) + 1

        pred_total = len(verified_preds)
        avg_eta_error = f"{round(sum(abs_errors) / pred_total, 1)} min" if pred_total > 0 else "—"
        if pred_total > 0:
            within_pct = round((within_2m / pred_total) * 100, 1)
            drift_pct = round((drift_2_5m / pred_total) * 100, 1)
            late_pct = max(0.0, round(100.0 - within_pct - drift_pct, 1))
        else:
            within_pct, drift_pct, late_pct = 0.0, 0.0, 0.0

        scans_stmt = select(PosterScan).where(PosterScan.scanned_at >= seven_days_start_utc)
        recent_scans = session.scalars(scans_stmt).all()
        scan_by_day = {today_ist - timedelta(days=i): 0 for i in range(7)}
        for sc in recent_scans:
            sc_day = (sc.scanned_at + IST_OFFSET).date()
            if sc_day in scan_by_day:
                scan_by_day[sc_day] += 1

        max_scans_day = max(scan_by_day.values(), default=0)
        poster_days = []
        for i in range(7):
            d = today_ist - timedelta(days=i)
            c = scan_by_day[d]
            day_label = f"{d.strftime('%a')} (today)" if i == 0 else d.strftime("%a")
            width_pct = 0 if c == 0 or max_scans_day == 0 else max(6, round((c / max_scans_day) * 100))
            poster_days.append({
                "label": day_label,
                "count": c,
                "width_pct": width_pct,
                "is_today": i == 0,
            })
        poster_scans_7d = sum(scan_by_day.values())

        attention_items = []
        rs_by_id = {rs.id: rs for rs in route_stops}
        if stop_error_counts:
            worst_rs_id = max(stop_error_counts, key=stop_error_counts.get)
            worst_cnt = stop_error_counts[worst_rs_id]
            worst_name = (
                rs_by_id[worst_rs_id].stop.name
                if worst_rs_id in rs_by_id and rs_by_id[worst_rs_id].stop
                else "corridor stop"
            )
            attention_items.append({
                "tone": "",
                "title": f"ETA off by >5 min at {worst_name}",
                "detail": f"{worst_cnt} predictions ({pred_scope_label}). Check avg travel baseline.",
                "cta": "Review",
                "href": url_for("routestop.index_view"),
            })

        latest_feedback = session.scalars(
            select(Feedback).order_by(Feedback.created_at.desc()).limit(1)
        ).first()
        if latest_feedback:
            fb_age_days = max(0, (today_ist - (latest_feedback.created_at + IST_OFFSET).date()).days)
            age_text = "today" if fb_age_days == 0 else f"from {fb_age_days}d ago"
            snippet = (latest_feedback.message or "").strip()
            if len(snippet) > 64:
                snippet = snippet[:61] + "..."
            attention_items.append({
                "tone": "",
                "title": f"Feedback ({latest_feedback.category}) {age_text}",
                "detail": f'"{snippet}"',
                "cta": "Open",
                "href": url_for("feedback.index_view"),
            })

        silent_stops = [
            rs for rs in route_stops[1:]
            if stop_counts.get(rs.id, 0) == 0 and not getattr(rs, "is_waypoint", False)
        ]
        if silent_stops:
            target_silent = silent_stops[-1]
            s_name = target_silent.stop.name if target_silent.stop else f"Stop #{target_silent.stop_order}"
            if len(silent_stops) == 1:
                silent_title = f"No sightings at {s_name} ({window_label})"
            else:
                silent_title = f"No sightings at {s_name} (+{len(silent_stops) - 1} more {window_label})"
            attention_items.append({
                "tone": "r",
                "title": silent_title,
                "detail": "ETA there is falling back to the route schedule.",
                "cta": "View",
                "href": url_for("routestop.index_view"),
            })

        return {
            "routes": routes,
            "selected_route": selected_route,
            "route_name": selected_route.name if selected_route else "TransitPulse Corridor",
            "stop_count": len(route_stops),
            "total_km_label": _fmt_km(total_km),
            "duration_label": _fmt_duration(total_seconds),
            "range_key": range_key,
            "window_label": window_label,
            "filtered_stop": filtered_rs,
            "chain_stops": chain_stops,
            "main_stops": main_stops,
            "spur_stops": spur_stops,
            "branch_hub_col": branch_hub_col,
            "total_chain_cols": total_chain_cols,
            "has_y_branch": has_y_branch,
            "sightings_total": sightings_total,
            "delta_label": delta_label,
            "delta_neg": delta_neg,
            "avg_eta_error": avg_eta_error,
            "poster_scans_7d": poster_scans_7d,
            "within_2m": within_2m,
            "drift_2_5m": drift_2_5m,
            "over_5m": over_5m,
            "within_pct": within_pct,
            "drift_pct": drift_pct,
            "late_pct": late_pct,
            "pred_total": pred_total,
            "pred_scope_label": pred_scope_label,
            "hourly_bars": hourly_bars,
            "recent_sightings": recent_sightings,
            "recent_from_archive": recent_from_archive,
            "poster_days": poster_days,
            "attention_items": attention_items[:3],
        }


class SecureModelView(ModelView):
    form_base_class = SecureForm

    def is_accessible(self):
        return flask_session.get("is_admin", False)

    def inaccessible_callback(self, name, **kwargs):
        return redirect(url_for("admin.login_view", next=request.url))

    def render(self, template, **kwargs):
        kwargs.setdefault("sidebar_counts", get_sidebar_counts())
        kwargs.setdefault("admin_username", ADMIN_USERNAME)
        return super().render(template, **kwargs)


class SecureAdminIndexView(AdminIndexView):
    @expose("/")
    def index(self):
        if not flask_session.get("is_admin", False):
            return redirect(url_for(".login_view"))
        range_key = request.args.get("range", "today")
        route_id = request.args.get("route_id", type=int)
        stop_id = request.args.get("stop_id", type=int)
        overview_data = build_corridor_overview_data(
            range_key=range_key,
            route_id=route_id,
            stop_id=stop_id,
        )
        return self.render(
            "admin/index.html",
            sidebar_counts=get_sidebar_counts(),
            admin_username=ADMIN_USERNAME,
            **overview_data,
        )

    @expose("/poster")
    def poster_view(self):
        if not flask_session.get("is_admin", False):
            return redirect(url_for(".login_view"))
        return redirect("/poster.html?admin=1")

    @expose("/login", methods=["GET", "POST"])
    def login_view(self):
        error_html = ""
        if request.method == "POST":
            expected_csrf = flask_session.get("admin_csrf_token", "")
            submitted_csrf = request.form.get("csrf_token", "")
            if not expected_csrf or not hmac.compare_digest(submitted_csrf, expected_csrf):
                abort(403)

            username = request.form.get("username", "")
            password = request.form.get("password", "")

            if credentials_ok(username, password):
                flask_session["is_admin"] = True
                flask_session["admin_csrf_token"] = secrets.token_urlsafe(32)
                next_url = request.args.get("next") or ""
                if not next_url.startswith("/") or next_url.startswith("//"):
                    next_url = url_for(".index")
                return redirect(next_url)
            else:
                flash("Invalid credentials", "error")
                error_html = '<div class="err">Invalid username or password.</div>'

        csrf_token = get_admin_csrf_token()
        return f"""
        <!doctype html>
        <html lang="en">
        <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <title>Admin Login — TransitPulse Corridor Admin</title>
            <link rel="stylesheet" href="/static/admin/corridor-admin.css">
            <style>
                body {{
                    min-height: 100vh;
                    display: grid;
                    place-items: center;
                    padding: 24px;
                    background: var(--bg);
                }}
                .login-box {{
                    width: 100%;
                    max-width: 380px;
                    background: var(--side);
                    border: 1px solid var(--line);
                    border-radius: 12px;
                    padding: 32px;
                }}
                .login-brand {{
                    display: flex;
                    align-items: center;
                    gap: 12px;
                    padding-bottom: 22px;
                    margin-bottom: 22px;
                    border-bottom: 1px solid var(--line);
                }}
                .login-title {{
                    font: 800 28px/1 var(--head);
                    letter-spacing: .03em;
                    text-transform: uppercase;
                    margin: 0 0 6px;
                    color: var(--text);
                }}
                .login-sub {{
                    margin: 0 0 18px;
                    font-size: 13px;
                    color: var(--muted);
                }}
                .err {{
                    margin-bottom: 14px;
                    padding: 9px 12px;
                    border-radius: 6px;
                    border: 1px solid var(--red);
                    background: rgba(224, 112, 95, 0.12);
                    color: var(--red);
                    font-size: 13px;
                    font-weight: 600;
                }}
                label {{
                    display: block;
                    font-size: 12px;
                    font-weight: 700;
                    letter-spacing: .08em;
                    text-transform: uppercase;
                    color: var(--muted);
                    margin-bottom: 6px;
                }}
                input[type="text"],
                input[type="password"] {{
                    width: 100%;
                    padding: 10px 12px;
                    margin-bottom: 14px;
                    border: 1px solid var(--line);
                    border-radius: 7px;
                    background: var(--bg);
                    color: var(--text);
                    font: 400 14px 'Public Sans', sans-serif;
                }}
                input:focus {{
                    outline: none;
                    border-color: var(--acc);
                }}
                .login-btn {{
                    width: 100%;
                    margin-top: 6px;
                    padding: 11px 18px;
                    border: 0;
                    border-radius: 8px;
                    background: var(--text);
                    color: #16202b;
                    font: 700 15px 'Public Sans', sans-serif;
                    cursor: pointer;
                }}
                .login-btn:hover {{
                    background: #f3ecd8;
                }}
            </style>
        </head>
        <body>
            <div class="login-box">
                <div class="login-brand">
                    <div class="logo">
                        <svg viewBox="0 0 24 24"><path d="M2 12h5l2-5 4 10 2-5h7"/></svg>
                    </div>
                    <div>
                        <b style="display:block;font:600 20px/1.1 'Public Sans',sans-serif;color:var(--text);">TransitPulse</b>
                        <small style="color:var(--muted);font-size:13px;">Corridor Admin</small>
                    </div>
                </div>
                <h1 class="login-title">Sign in</h1>
                <p class="login-sub">Authorized depot &amp; corridor administrators only.</p>
                {error_html}
                <form method="POST">
                    <input type="hidden" name="csrf_token" value="{csrf_token}">
                    <label for="username">Username</label>
                    <input id="username" type="text" name="username" autocomplete="username" required autofocus>
                    <label for="password">Password</label>
                    <input id="password" type="password" name="password" autocomplete="current-password" required>
                    <button type="submit" class="login-btn">Sign in to Console</button>
                </form>
            </div>
        </body>
        </html>
        """

    @expose("/logout")
    def logout_view(self):
        flask_session.pop("is_admin", None)
        flask_session.pop("admin_csrf_token", None)
        return redirect(url_for(".login_view"))


class OperatorAdmin(SecureModelView):
    column_list = ["id", "name", "short_code", "type"]
    column_searchable_list = ["name", "short_code"]
    column_filters = ["type"]
    form_choices = {
        "type": [("government", "Government"), ("private", "Private")]
    }


class RouteAdmin(SecureModelView):
    column_list = ["id", "name", "start_terminus", "stop_terminus", "frequency_minutes"]
    column_searchable_list = ["name", "start_terminus", "stop_terminus"]


class SightingAdmin(SecureModelView):
    column_list = ["id", "route_stop", "user", "operator", "direction", "crowd_level", "gps_verified", "gps_status", "gps_distance_km", "is_trip_confirmation", "seen_at"]
    column_filters = ["direction", "crowd_level", "gps_verified", "gps_status", "is_trip_confirmation", "seen_at"]
    column_default_sort = ("seen_at", True)
    form_choices = {
        "direction": [("forward", "Forward"), ("return", "Return")],
        "crowd_level": [("empty", "Empty seats"), ("moderate", "Standing only"), ("packed", "Fully packed")]
    }
    can_create = False


class RouteStopAdmin(SecureModelView):
    column_list = ["id", "route", "stop", "stop_order", "branch_group", "avg_travel_seconds", "distance_km", "is_waypoint"]
    form_columns = ["route", "stop", "stop_order", "branch_group", "avg_travel_seconds", "distance_km", "is_waypoint"]
    form_overrides = {"distance_km": FloatField}
    form_args = {"distance_km": {"label": "Distance (km)", "default": 0.0}}
    column_filters = ["route", "branch_group", "is_waypoint"]
    column_default_sort = ("stop_order", False)


class StopAdmin(SecureModelView):
    column_list = ["id", "name", "landmark", "latitude", "longitude", "routes_display"]
    column_searchable_list = ["name", "landmark"]
    form_overrides = {"latitude": FloatField, "longitude": FloatField}

    column_formatters = {
        "routes_display": lambda v, c, m, p: ", ".join(
            rs.route.name for rs in m.route_stops
        ) if m.route_stops else "—"
    }
    column_labels = {
        "routes_display": "Routes"
    }


class FeedbackAdmin(SecureModelView):
    column_default_sort = ("created_at", True)


class PosterScanAdmin(SecureModelView):
    column_default_sort = ("scanned_at", True)


def init_admin(app, limiter=None):
    index_view = SecureAdminIndexView()
    if limiter:
        index_view.login_view = limiter.limit("5 per minute; 20 per hour")(index_view.login_view)
    admin_kwargs = {"name": "TransitPulse Admin", "index_view": index_view}
    if "template_mode" in inspect.signature(Admin.__init__).parameters:
        admin_kwargs["template_mode"] = "bootstrap4"
    admin = Admin(app, **admin_kwargs)
    @app.teardown_appcontext
    def shutdown_session(exception=None):
        db_session.remove()

    db_session = scoped_session(sessionmaker(bind=engine))

    admin.add_view(OperatorAdmin(Operator, db_session, name="Operators"))
    admin.add_view(RouteAdmin(Route, db_session, name="Routes"))
    admin.add_view(StopAdmin(Stop, db_session, name="Stops"))
    admin.add_view(RouteStopAdmin(RouteStop, db_session, name="Route Stops"))
    admin.add_view(SecureModelView(User, db_session, name="Users"))
    admin.add_view(SightingAdmin(Sighting, db_session, name="Sightings"))
    admin.add_view(FeedbackAdmin(Feedback, db_session, name="Feedback"))
    admin.add_view(PosterScanAdmin(PosterScan, db_session, name="Poster Scans"))

    return admin
