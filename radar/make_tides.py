"""Fetch Marine Institute (Ireland) high and low tide predictions for every station
and write one small JSON file the app can read.

Source: Marine Institute ERDDAP, dataset IMI_TidePrediction_HighLow (CC BY 4.0).
Heights are metres relative to Ordnance Datum Malin (roughly mean sea level).
"""
import json, os, sys, time
from datetime import datetime, timezone
import requests

BASE = "https://erddap.marine.ie/erddap/tabledap/IMI_TidePrediction_HighLow.json"


def get(query):
    for attempt in range(4):
        try:
            r = requests.get(BASE + "?" + query, timeout=(20, 180), headers={"User-Agent": "Skycast tide job (github.com/trevorquinnphotography/Skycast)"})
            r.raise_for_status()
            t = r.json()["table"]
            cols = t["columnNames"]
            return [dict(zip(cols, row)) for row in t["rows"]]
        except Exception as e:
            print("  retry", attempt + 1, e)
            time.sleep(10 * (attempt + 1))
    return None


def main(out):
    rows = get("stationID,longitude,latitude,time,tide_time_category,Water_Level_ODMalin"
               "&time%3E=now-1day&time%3C=now%2B10days&orderBy(%22stationID,time%22)")
    if rows is None:
        print("Marine Institute ERDDAP did not answer; keeping the last published tides")
        open(os.environ.get("GITHUB_OUTPUT", os.devnull), "a").write("skip=1\n")
        return
    st = {}
    for r in rows:
        s = st.setdefault(r["stationID"], {"id": r["stationID"], "name": r["stationID"].replace("_", " "),
                                           "lat": round(r["latitude"], 4), "lon": round(r["longitude"], 4), "ev": []})
        t = int(datetime.strptime(r["time"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp())
        kind = "H" if str(r["tide_time_category"]).upper().startswith("H") else "L"
        h = r["Water_Level_ODMalin"]
        s["ev"].append([t, kind, None if h is None else round(h, 2)])
    data = {"v": 1, "generated": int(time.time()), "source": "Marine Institute, Ireland (CC BY 4.0)",
            "datum": "OD Malin", "stations": sorted(st.values(), key=lambda s: s["name"])}
    os.makedirs(out + "/tides", exist_ok=True)
    with open(out + "/tides/ie.json", "w") as f:
        json.dump(data, f, separators=(",", ":"))
    print(f"{len(data['stations'])} stations, {len(rows)} tides")
    if len(data["stations"]) < 10:
        raise SystemExit("too few stations, not publishing")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "out")
