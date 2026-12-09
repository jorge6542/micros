// Y La Micro? — intermediario de tiempos de llegada.
// /?p=PD390 → tiempos de llegada (página "¿Cuándo llega?" de RED). /?q=texto → buscador de lugares de RED.
const RED = "https://www.red.cl";
const UA = "Mozilla/5.0 (Y La Micro? app; +https://jorge6542.github.io/micros/)";
let token = null, tokenAt = 0;

async function getToken(code, fresh) {
  if (!fresh && token && Date.now() - tokenAt < 5 * 60 * 1000) return token;
  const r = await fetch(`${RED}/planifica-tu-viaje/cuando-llega/?codsimt=${code}`, { headers: { "User-Agent": UA } });
  const html = await r.text();
  const m = html.match(/jwt\s*=\s*'([^']+)'/);
  if (!m) throw new Error("sin token");
  token = atob(m[1]); tokenAt = Date.now();
  return token;
}

async function predict(code, fresh) {
  const t = await getToken(code, fresh);
  const url = `${RED}/predictorPlus/prediccion?t=${encodeURIComponent(t)}&codsimt=${code}&codser=`;
  return fetch(url, { headers: { "User-Agent": UA, "Referer": `${RED}/planifica-tu-viaje/cuando-llega/?codsimt=${code}` } });
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=10" }
});

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const params = new URL(request.url).searchParams;
    const q = (params.get("q") || "").trim().slice(0, 80);
    if (q) {
      try {
        const r = await fetch(`${RED}/geocoder/buscar?busqueda=${encodeURIComponent(q)}`, { headers: { "User-Agent": UA } });
        const d = await r.json();
        return json({
          lugares: (d.lugares || []).slice(0, 8).map(l => {
            const x = l.detalle || {};
            const calle = [x.calle, x.numero_casa].filter(Boolean).join(" ");
            return { nombre: x.nombre || calle, extra: [x.nombre && calle && calle !== x.nombre ? calle : "", x.distrito].filter(Boolean).join(", "),
                     metro: x.modo_transporte === "metro", lat: l.coord && l.coord.lat, lon: l.coord && l.coord.lon };
          })
        });
      } catch (e) { return json({ error: "red" }, 502); }
    }
    const code = (params.get("p") || "").toUpperCase();
    if (!/^[A-Z]{1,3}\d{1,5}$/.test(code)) return json({ error: "codigo" }, 400);
    try {
      let r = await predict(code, false);
      let text = await r.text();
      if (!r.ok || !text.trim().startsWith("{")) { r = await predict(code, true); text = await r.text(); }
      const d = JSON.parse(text);
      const items = (d.servicios && d.servicios.item) || [];
      return json({
        paradero: d.paradero || code,
        nombre: d.nomett || "",
        hora: d.horaprediccion || "",
        servicios: items.map(s => ({
          micro: s.servicio, destino: s.destino, color: s.color, estado: s.respuestaServicio,
          buses: [[s.horaprediccionbus1, s.distanciabus1], [s.horaprediccionbus2, s.distanciabus2]]
            .filter(b => b[0]).map(([t, m]) => ({ tiempo: t, metros: m ? Number(m) : null }))
        }))
      });
    } catch (e) {
      return json({ error: "red" }, 502);
    }
  }
};
