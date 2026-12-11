// Y La Micro? — backend (Cloudflare Pages Functions)
// Cuentas con aprobación del administrador + tiempos de llegada, buscador y planificador (solo para cuentas aprobadas).
// Necesita: un KV enlazado como USERS y la variable ADMIN_EMAIL.
const RED = "https://www.red.cl";
const OTP = "https://dtpm.amigocloud.com/api/otp/plan";
const UA = "Mozilla/5.0 (Y La Micro? app)";
const SESSION_DAYS = 90;
// Cuentas y planes en pausa: con CUENTAS = false la app es abierta y Premium para todos (sin iniciar sesión).
// Para reactivarlas, poner true aquí y en index.html (versión guardada en la rama "con-cuentas" de GitHub).
const CUENTAS = false;
const enc = new TextEncoder();

const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra }
});
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const randomToken = (n = 32) => b64(crypto.getRandomValues(new Uint8Array(n))).replace(/[+/=]/g, c => ({ "+": "-", "/": "_", "=": "" }[c]));
const cleanEmail = e => String(e || "").trim().toLowerCase();
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 120;

async function hashPassword(password, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64), c => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return { salt: b64(salt), hash: b64(bits) };
}
function sameText(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }

async function getUser(env, email) { const v = await env.USERS.get("user:" + email); return v ? JSON.parse(v) : null; }
async function putUser(env, u) { await env.USERS.put("user:" + u.email, JSON.stringify(u)); }
const isAdmin = (env, email) => email === cleanEmail(env.ADMIN_EMAIL);

async function currentUser(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || token.length > 100) return null;
  const email = await env.USERS.get("sess:" + token);
  if (!email) return null;
  const u = await getUser(env, email);
  if (!u || u.status !== "ok") return null;
  // una sesión a la vez (salvo el administrador): si la cuenta se abrió en otro dispositivo, esta sesión queda cerrada
  if (!isAdmin(env, email) && u.session && u.session !== token) return { kicked: true };
  return { ...u, token };
}
const planOf = (env, u) => isAdmin(env, u.email) ? "premium" : (u.plan === "premium" ? "premium" : "basico");
const publicUser = (env, u) => ({ name: u.name, email: u.email, status: u.status, admin: isAdmin(env, u.email), plan: planOf(env, u), created: u.created });
async function newSession(env, u) {
  const token = randomToken();
  await env.USERS.put("sess:" + token, u.email, { expirationTtl: SESSION_DAYS * 86400 });
  if (!isAdmin(env, u.email)) {
    if (u.session) await env.USERS.delete("sess:" + u.session);
    u.session = token; await putUser(env, u);
  }
  return token;
}

// --- tiempos de llegada (página "¿Cuándo llega?" de RED) ---
let redToken = null, redTokenAt = 0;
async function getRedToken(code, fresh) {
  if (!fresh && redToken && Date.now() - redTokenAt < 5 * 60 * 1000) return redToken;
  const html = await (await fetch(`${RED}/planifica-tu-viaje/cuando-llega/?codsimt=${code}`, { headers: { "User-Agent": UA } })).text();
  const m = html.match(/jwt\s*=\s*'([^']+)'/);
  if (!m) throw new Error("sin token");
  redToken = atob(m[1]); redTokenAt = Date.now();
  return redToken;
}
async function predict(code, fresh) {
  const t = await getRedToken(code, fresh);
  return fetch(`${RED}/predictorPlus/prediccion?t=${encodeURIComponent(t)}&codsimt=${code}&codser=`,
    { headers: { "User-Agent": UA, Referer: `${RED}/planifica-tu-viaje/cuando-llega/?codsimt=${code}` } });
}
async function llegada(code) {
  let r = await predict(code, false), text = await r.text();
  if (!r.ok || !text.trim().startsWith("{")) { r = await predict(code, true); text = await r.text(); }
  const d = JSON.parse(text), items = (d.servicios && d.servicios.item) || [];
  return {
    paradero: d.paradero || code, nombre: d.nomett || "", hora: d.horaprediccion || "",
    servicios: items.map(s => ({
      micro: s.servicio, destino: s.destino, color: s.color, estado: s.respuestaServicio,
      buses: [[s.horaprediccionbus1, s.distanciabus1], [s.horaprediccionbus2, s.distanciabus2]]
        .filter(b => b[0]).map(([t, m]) => ({ tiempo: t, metros: m ? Number(m) : null }))
    }))
  };
}
async function buscar(q) {
  const d = await (await fetch(`${RED}/geocoder/buscar?busqueda=${encodeURIComponent(q)}`, { headers: { "User-Agent": UA } })).json();
  return {
    lugares: (d.lugares || []).slice(0, 8).map(l => {
      const x = l.detalle || {}, calle = [x.calle, x.numero_casa].filter(Boolean).join(" ");
      return { nombre: x.nombre || calle, extra: [x.nombre && calle && calle !== x.nombre ? calle : "", x.distrito].filter(Boolean).join(", "),
               metro: x.modo_transporte === "metro", lat: l.coord && l.coord.lat, lon: l.coord && l.coord.lon };
    })
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  const method = request.method;
  if (!env.USERS) return json({ error: "config", mensaje: "Falta configurar el almacenamiento de cuentas." }, 500);
  const body = method === "POST" ? await request.json().catch(() => ({})) : {};

  try {
    // ---------- cuentas ----------
    if (path === "registro" && method === "POST") {
      const name = String(body.name || "").trim().slice(0, 40), email = cleanEmail(body.email), pass = String(body.password || "");
      if (!name) return json({ error: "nombre", mensaje: "Escribe tu nombre." }, 400);
      if (!validEmail(email)) return json({ error: "correo", mensaje: "Ese correo no es válido." }, 400);
      if (pass.length < 6) return json({ error: "clave", mensaje: "La contraseña debe tener al menos 6 caracteres." }, 400);
      if (await getUser(env, email)) return json({ error: "existe", mensaje: "Ya hay una cuenta con ese correo. Inicia sesión." }, 409);
      const { salt, hash } = await hashPassword(pass);
      const u = { name, email, salt, hash, status: isAdmin(env, email) ? "ok" : "pendiente", created: Date.now() };
      await putUser(env, u);
      if (u.status !== "ok") return json({ estado: "pendiente" });
      const token = await newSession(env, u);
      return json({ estado: "ok", token, user: publicUser(env, u) });
    }
    if (path === "entrar" && method === "POST") {
      const email = cleanEmail(body.email), pass = String(body.password || "");
      const u = await getUser(env, email);
      const check = await hashPassword(pass, u ? u.salt : undefined);
      if (!u || !sameText(check.hash, u.hash)) return json({ error: "datos", mensaje: "Correo o contraseña incorrectos." }, 401);
      if (u.status === "pendiente") return json({ estado: "pendiente" }, 403);
      if (u.status !== "ok") return json({ estado: "bloqueado", mensaje: "Tu cuenta no tiene acceso a la app." }, 403);
      const token = await newSession(env, u);
      return json({ estado: "ok", token, user: publicUser(env, u) });
    }

    const me = CUENTAS ? await currentUser(request, env) : { name: "Invitado", email: "", plan: "premium", status: "ok", token: "" };
    if (!CUENTAS && (path.startsWith("admin/") || path === "salir")) return json({ error: "pausa", mensaje: "Las cuentas están en pausa." }, 404);
    if (me && me.kicked) return json({ error: "otro", mensaje: "Tu cuenta se abrió en otro dispositivo." }, 401);
    if (!me) return json({ error: "sesion", mensaje: "Inicia sesión para usar la app." }, 401);

    if (path === "yo") return json({ user: publicUser(env, me) });
    if (path === "salir" && method === "POST") { await env.USERS.delete("sess:" + me.token); return json({ ok: true }); }

    // ---------- administración ----------
    if (path.startsWith("admin/")) {
      if (!isAdmin(env, me.email)) return json({ error: "permiso" }, 403);
      if (path === "admin/usuarios") {
        const out = []; let cursor;
        do { const page = await env.USERS.list({ prefix: "user:", cursor }); cursor = page.list_complete ? null : page.cursor;
          for (const k of page.keys) { const u = await getUser(env, k.name.slice(5)); if (u) out.push(publicUser(env, u)); } } while (cursor);
        out.sort((a, b) => (b.created || 0) - (a.created || 0));
        return json({ usuarios: out });
      }
      if (path === "admin/plan" && method === "POST") {
        const email = cleanEmail(body.email), plan = body.plan === "premium" ? "premium" : "basico";
        const u = await getUser(env, email);
        if (!u) return json({ error: "noexiste" }, 404);
        u.plan = plan; await putUser(env, u);
        return json({ ok: true });
      }
      if (path === "admin/estado" && method === "POST") {
        const email = cleanEmail(body.email), estado = body.estado;
        if (isAdmin(env, email)) return json({ error: "admin", mensaje: "No puedes cambiar tu propia cuenta." }, 400);
        const u = await getUser(env, email);
        if (!u) return json({ error: "noexiste" }, 404);
        if (estado === "borrar") { await env.USERS.delete("user:" + email); return json({ ok: true }); }
        if (!["ok", "pendiente", "bloqueado"].includes(estado)) return json({ error: "estado" }, 400);
        u.status = estado; await putUser(env, u);
        return json({ ok: true });
      }
      return json({ error: "ruta" }, 404);
    }

    // ---------- datos de la app (solo cuentas aprobadas) ----------
    if (path === "llegada") {
      const code = (url.searchParams.get("p") || "").toUpperCase();
      if (!/^[A-Z]{1,3}\d{1,5}$/.test(code)) return json({ error: "codigo" }, 400);
      return json(await llegada(code));
    }
    if (path === "buscar") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
      if (!q) return json({ lugares: [] });
      return json(await buscar(q));
    }
    if (path === "viaje") {
      if (planOf(env, me) !== "premium") return json({ error: "premium", mensaje: "Esta función es Premium." }, 403);
      const r = await fetch(OTP + url.search, { headers: { "User-Agent": UA } });
      return new Response(await r.text(), { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    }
    return json({ error: "ruta" }, 404);
  } catch (e) {
    return json({ error: "red", mensaje: "No pude conectarme. Inténtalo de nuevo." }, 502);
  }
}
