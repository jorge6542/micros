"""Arma desde el GTFS oficial del DTPM:
- paraderos.json: {codigo: [nombre, [micros], lat, lon]}
- rutas/<MICRO>.json: recorrido de cada micro por sentido, con distancias, para dibujar la ruta y ubicar las micros en el mapa."""
import csv, io, json, math, os, re, sys, urllib.request, zipfile
from collections import Counter, defaultdict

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
viaje = {}
forma_trips = defaultdict(Counter)        # (micro, sentido) -> Counter(shape_id)
rep_trip, headsign = {}, {}
for t in leer(z, "trips.txt"):
    if t["route_id"] not in rutas: continue
    r = rutas[t["route_id"]]; viaje[t["trip_id"]] = r
    key = (r, t.get("direction_id", "0") or "0", t.get("shape_id", ""))
    forma_trips[key[:2]][key[2]] += 1
    rep_trip.setdefault(key, t["trip_id"]); headsign.setdefault(key, (t.get("trip_headsign") or "").strip())
# por micro y sentido, la forma (shape) más usada y un viaje que la usa
elegido = {}
for (r, d), cnt in forma_trips.items():
    sh = cnt.most_common(1)[0][0]
    elegido[rep_trip[(r, d, sh)]] = (r, d, sh, headsign[(r, d, sh)])

paradas = {}
for s in leer(z, "stops.txt"):
    cod = (s.get("stop_code") or s["stop_id"]).strip().upper()
    nombre = re.sub(r"^[A-Z]{1,3}\d{1,5}\s*-\s*", "", s.get("stop_name", "").strip())
    try: pos = (round(float(s["stop_lat"]), 5), round(float(s["stop_lon"]), 5))
    except (KeyError, ValueError): pos = (None, None)
    paradas[s["stop_id"]] = (cod, nombre, pos)

micros = {}
paradas_rep = defaultdict(list)          # trip representativo -> [(secuencia, stop_id)]
for st in leer(z, "stop_times.txt"):
    r = viaje.get(st["trip_id"])
    if r and st["stop_id"] in paradas:
        micros.setdefault(st["stop_id"], set()).add(r)
        if st["trip_id"] in elegido:
            paradas_rep[st["trip_id"]].append((int(st["stop_sequence"]), st["stop_id"]))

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

# ---------- recorridos ----------
def dist(a, b):
    k = math.pi / 180; x = (b[1] - a[1]) * k * math.cos((a[0] + b[0]) / 2 * k); y = (b[0] - a[0]) * k
    return math.hypot(x, y) * 6371000

formas_necesarias = {sh for (_, _, sh, _) in elegido.values()}
puntos = defaultdict(list)
for row in leer(z, "shapes.txt"):
    if row["shape_id"] in formas_necesarias:
        puntos[row["shape_id"]].append((int(row["shape_pt_sequence"]), float(row["shape_pt_lat"]), float(row["shape_pt_lon"])))

def simplificar(pts, tol=6.0):
    """Douglas-Peucker sobre [(lat,lon,dist)]; tolerancia en metros."""
    if len(pts) < 3: return pts
    keep = [False] * len(pts); keep[0] = keep[-1] = True; stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop(); a, b = pts[i], pts[j]; best, idx = 0, -1
        for m in range(i + 1, j):
            p = pts[m]; ab = dist(a, b)
            if ab == 0: d = dist(a, p)
            else:
                # distancia de p al segmento ab en un plano local
                k = math.pi / 180; cx = math.cos(a[0] * k)
                ax, ay, bx, by, px, py = 0, 0, (b[1]-a[1])*cx, b[0]-a[0], (p[1]-a[1])*cx, p[0]-a[0]
                t = max(0, min(1, ((px-ax)*(bx-ax)+(py-ay)*(by-ay)) / ((bx-ax)**2+(by-ay)**2)))
                d = math.hypot(px-(ax+t*(bx-ax)), py-(ay+t*(by-ay))) * k * 6371000
            if d > best: best, idx = d, m
        if best > tol: keep[idx] = True; stack += [(i, idx), (idx, j)]
    return [p for p, k in zip(pts, keep) if k]

por_micro = defaultdict(list)
for trip, (r, d, sh, hs) in elegido.items():
    pts = sorted(puntos.get(sh, []))
    if len(pts) < 2: continue
    linea, acum = [], 0.0
    for i, (_, la, lo) in enumerate(pts):
        if i: acum += dist(linea[-1][:2], (la, lo))
        linea.append((la, lo, acum))
    # ubicar cada parada sobre la línea (vértice más cercano, avanzando en orden)
    seq = sorted(paradas_rep.get(trip, [])); ultimo = 0; paradas_ruta = []
    for _, sid in seq:
        cod, _, (sla, slo) = paradas[sid]
        if sla is None or not re.fullmatch(r"[A-Z]{1,3}\d{1,5}", cod): continue
        mejor, mi = 1e12, ultimo
        for i in range(ultimo, len(linea)):
            dd = dist((sla, slo), linea[i][:2])
            if dd < mejor: mejor, mi = dd, i
            if i - ultimo > 400 and mejor < 60: break
        ultimo = mi; paradas_ruta.append([cod, round(linea[mi][2])])
    simple = simplificar(linea)
    por_micro[r].append({"s": d, "h": hs, "p": [[round(a, 5), round(b, 5), round(c)] for a, b, c in simple], "st": paradas_ruta})

os.makedirs("rutas", exist_ok=True)
for f in os.listdir("rutas"):
    if f.endswith(".json"): os.remove(os.path.join("rutas", f))
for r, sentidos in por_micro.items():
    nombre = re.sub(r"[^A-Z0-9]", "_", r)
    with open(os.path.join("rutas", nombre + ".json"), "w", encoding="utf-8") as f:
        json.dump({"r": r, "d": sorted(sentidos, key=lambda x: x["s"])}, f, ensure_ascii=False, separators=(",", ":"))
print(len(por_micro), "recorridos")
