# 🚌 TransitPulse

> **Crowdsourced Real-Time Transit Sighting & Predictive ETA Engine**  
> A lightweight, zero-hardware transit intelligence platform designed for suburban and regional bus corridors.

[![Python](https://img.shields.io/badge/Python-3.11%2B-blue.svg)](https://www.python.org/)
[![Flask](https://img.shields.io/badge/Flask-3.x-lightgrey.svg)](https://flask.palletsprojects.com/)
[![SQLAlchemy](https://img.shields.io/badge/SQLAlchemy-2.0%20ORM-red.svg)](https://www.sqlalchemy.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Neon%20Serverless-00e699.svg)](https://neon.tech/)
[![PWA](https://img.shields.io/badge/Frontend-Progressive%20Web%20App-purple.svg)]()

---

## 📌 Overview

Public bus transit across suburban corridors (e.g., Hapur–Ghaziabad–Delhi) frequently suffers from an absence of live telemetry. Conventional fleet tracking requires expensive Automatic Vehicle Location (AVL) GPS hardware, which is economically unfeasible for small municipal and private bus fleets.

**TransitPulse** solves this challenge through a participatory computing model:
- Commuters at bus stops or inside vehicles submit verified transit observations (*"I see the bus"*).
- Each observation captures the transit waypoint, operator tag (UPSRTC, DTC EV, Private), service type, direction, and crowd density level (*Empty, Moderate, Packed*).
- An algorithmic predictive ETA engine dynamically computes remaining journey duration across sequential corridor segments, displaying a real-time ticking countdown to waiting passengers.

---

## 🛠️ Tech Stack & Architecture

- **Backend Framework:** Python Flask (RESTful routing, CORS handling, `Flask-Limiter` rate limiting, strict Content-Security-Policy headers, Sentry integration).
- **ORM & Data Layer:** SQLAlchemy 2.0 (DeclarativeBase, strictly typed `Mapped[T]` columns, bidirectional relationships).
- **Production Database:** Serverless PostgreSQL on [Neon](https://neon.tech) (AWS Singapore region) with local SQLite fallback and compressed JSON backups (`backup_db.py`).
- **Authentication:** Firebase Web & Admin SDK (Cryptographic Phone OTP verification with JWT Bearer tokens).
- **Corridor Admin:** Custom dark-slate/warm-cream Flask-Admin interface with CSRF-protected session auth, rate-limited `/admin/login`, live Overview telemetry (`Corridor chain`, IST hourly activity, `PredictionLog` ETA accuracy, 7-day QR poster scans, `Needs attention` alerts), and full CRUD views.
- **Frontend / Client:** Semantic HTML5, modern CSS3 dark shell (`#0e141b` + `#e6dfcc`), vanilla ES6+ JavaScript (Zero-framework, low overhead).
- **Progressive Web App (PWA):** Web Manifest (`manifest.webmanifest`) and Service Worker (`sw.js`) for standalone home-screen installation and offline static asset caching.

---

## 📁 Repository Structure

```text
├── frontend/                     # Client application (PWA)
│   ├── index.html                # Landing hero page
│   ├── routes.html               # Route discovery & starred explorer
│   ├── stops.html                # Sequential waypoints & live ETA board
│   ├── register.html             # Phone OTP verification portal
│   ├── starred.html              # Pinned commuter favorites
│   ├── poster.html               # Printable bus stop QR poster (?admin=1 print + back link)
│   ├── profile.html / profile.js # Commuter pass: stats, punch-card progress, badge stamps, sightings
│   ├── badge-art.js              # SVG rubber-stamp art for every badge (profile + unlock popup)
│   ├── style.css                 # Design system: slate + thermal-paper + stamp-ink accent
│   ├── fonts/                    # Self-hosted Barlow Condensed + Public Sans (OFL licensed)
│   ├── icons/                    # App icon set: any + maskable PNGs, SVG, apple-touch, favicon
│   ├── api.js                    # Async API client
│   ├── sw.js                     # PWA Service Worker (Cache management)
│   ├── manifest.webmanifest      # PWA App Manifest
│   └── favicon.svg               # Vector brand icon (same bus mark as icons/icon.svg)
├── static/
│   └── admin/
│       └── corridor-admin.css    # Corridor Admin stylesheet + Bootstrap 4 CRUD overrides
├── templates/
│   └── admin/
│       ├── master.html           # Admin sidebar shell & SVG sprite navigation
│       └── index.html            # Live Corridor Admin Overview dashboard
├── admin_views.py                # Protected Flask-Admin views, overview metrics, & CSRF login
├── alchemy_models.py             # SQLAlchemy 2.0 database models
├── app.py                        # Application entry point & RESTful API routes
├── auth_middleware.py            # Firebase token verification & anti-spam filter
├── backup_db.py                  # Compressed JSON database backup script
├── badges.py                     # Badge definitions + stats engine (derived from sightings)
├── db.py                         # SQLAlchemy session factory
├── eta.py                        # Segment-by-segment predictive ETA engine
├── Procfile                      # Gunicorn process specification for Render
├── requirements.txt              # Production dependency specifications
└── README.md                     # Project documentation
```
