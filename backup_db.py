import argparse
import gzip
import json
import os
from datetime import datetime, date
from sqlalchemy import select
from alchemy_models import Base, engine


def serialize_value(val):
    if isinstance(val, (datetime, date)):
        return val.isoformat()
    return val


def create_backup(output_dir="backups", keep=14):
    os.makedirs(output_dir, exist_ok=True)
    timestamp = datetime.utcnow().strftime("%Y%m%d_%H%M%S")
    filename = f"transitpulse_backup_{timestamp}.json.gz"
    filepath = os.path.join(output_dir, filename)

    payload = {
        "created_at_utc": datetime.utcnow().isoformat() + "Z",
        "dialect": engine.dialect.name,
        "tables": {}
    }

    counts = {}
    with engine.connect() as conn:
        for table in Base.metadata.sorted_tables:
            rows = conn.execute(select(table)).mappings().all()
            records = []
            for row in rows:
                records.append({k: serialize_value(v) for k, v in dict(row).items()})
            payload["tables"][table.name] = records
            counts[table.name] = len(records)

    with gzip.open(filepath, "wt", encoding="utf-8") as gz:
        json.dump(payload, gz, ensure_ascii=False, indent=2)

    if keep > 0:
        existing = sorted(
            f for f in os.listdir(output_dir)
            if f.startswith("transitpulse_backup_") and f.endswith(".json.gz")
        )
        for old_file in existing[:-keep]:
            try:
                os.remove(os.path.join(output_dir, old_file))
            except OSError:
                pass

    return filepath, counts


def main():
    parser = argparse.ArgumentParser(description="Create a compressed TransitPulse database backup.")
    parser.add_argument("--out", default="backups", help="Output directory for backup archives.")
    parser.add_argument("--keep", type=int, default=14, help="Number of recent backups to retain.")
    args = parser.parse_args()

    filepath, counts = create_backup(output_dir=args.out, keep=args.keep)
    total = sum(counts.values())
    print(f"Backup created: {filepath} ({total} total rows)")
    for table_name, row_count in counts.items():
        print(f"  {table_name}: {row_count}")


if __name__ == "__main__":
    main()
