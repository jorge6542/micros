"""Arma paraderos.json desde el GTFS oficial del DTPM: {codigo: [nombre, [micros], lat, lon]}."""
import csv, io, json, re, sys, urllib.request, zipfile

PAGINA = "https://www.dtpm.cl/index.php/gtfs-vigente"
UA = {"User-Agent": "ylamicro-gtfs/1.0"}

def bajar(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=180) as r:
        return r.read()

def url_zip():
    html = bajar(PAGINA).decode("utf-8", "ignore")
    links = re.findall(r'href="([^"]+\.zip)"', html, re.I)
    if not links:
        sys.exit("No encontré el link al .zip del GTFS en " + PAGINA)
    u = links[0]
    return u if u.startswith("http") else "https://www.dtpm.cl" + ("" if u.startswith("/") else "/") + u

def leer(z, nombre):
    return csv.DictReader(io.TextIOWrapper(z.open(nombre), encoding="utf-8-sig"))

url = sys.argv[1] if len(sys.argv) > 1 else url_zip()
print("GTFS:", url)
z = zipfile.ZipFile(io.BytesIO(bajar(url)))

rutas = {r["route_id"]: (r.get("route_short_name") or r["route_id"]).strip().upper()
         for r in leer(z, "routes.txt") if r.get("route_type", "3").strip() == "3"}
viaje = {t["trip_id"]: rutas[t["route_id"]] for t in leer(z, "trips.txt") if t["route_id"] in rutas}

paradas = {}
for s in leer(z, "stops.txt"):
    cod = (s.get("stop_code") or s["stop_id"]).strip().upper()
    nombre = re.sub(r"^[A-Z]{1,3}\d{1,5}\s*-\s*", "", s.get("stop_name", "").strip())
    try: pos = (round(float(s["stop_lat"]), 5), round(float(s["stop_lon"]), 5))
    except (KeyError, ValueError): pos = (None, None)
    paradas[s["stop_id"]] = (cod, nombre, pos)

micros = {}
for st in leer(z, "stop_times.txt"):
    r = viaje.get(st["trip_id"])
    if r and st["stop_id"] in paradas:
        micros.setdefault(st["stop_id"], set()).add(r)

def orden(r):
    m = re.match(r"([A-Z]*)(\d+)(.*)", r)
    return (m.group(1), int(m.group(2)), m.group(3)) if m else (r, 0, "")

salida = {}
for sid, rs in micros.items():
    cod, nombre, (lat, lon) = paradas[sid]
    if re.fullmatch(r"[A-Z]{1,3}\d{1,5}", cod):
        prev = salida.get(cod, [nombre, [], lat, lon])
        salida[cod] = [prev[0] or nombre, sorted(set(prev[1]) | rs, key=orden), prev[2] or lat, prev[3] or lon]

with open("paraderos.json", "w", encoding="utf-8") as f:
    json.dump(dict(sorted(salida.items())), f, ensure_ascii=False, separators=(",", ":"))
print(len(salida), "paraderos")
