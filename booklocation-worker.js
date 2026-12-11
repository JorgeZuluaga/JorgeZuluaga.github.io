/**
 * Cloudflare Worker: ubicaciones de libros (booklocation.json) + subida BookBuddy.
 *
 * Guarda un único documento JSON en KV (clave "booklocation.json"):
 * {
 *   "updatedAt": "...",
 *   "locations": { "LOC-salon-1": { "name": "Salón 1" } },
 *   "books": { "9789586554299": { "location": "LOC-salon-1", "secondaryLocation": "LOC-estante-1", "updatedAt": "..." } }
 * }
 * No toca info/library.json. Todos los endpoints requieren el token
 * (Authorization: Bearer <BOOKLOC_TOKEN>).
 *
 * Endpoints ubicaciones:
 *   GET  /booklocation.json
 *   POST /assign          { isbn, location, title?, author? }
 *   POST /unassign        { isbn }
 *   POST /location        { code, name, key? }
 *   POST /location-delete { code }
 *
 * Endpoints BookBuddy (CSV en KV; sin R2 — el HTML de BookBuddy es demasiado grande):
 *   GET  /bookbuddy/status
 *   GET  /bookbuddy/file/csv
 *   POST /bookbuddy/upload   multipart: kind=csv, file=<archivo>
 *   POST /bookbuddy/process  dispara GitHub Actions (secreto GITHUB_DISPATCH_TOKEN)
 */

const KEY = "booklocation.json";
const BOOKBUDDY_META_KEY = "bookbuddy-meta.json";
const BOOKBUDDY_CSV_KEY = "bookbuddy.csv";
/** Límite práctico de KV (~25 MiB teórico; dejamos margen). */
const BOOKBUDDY_CSV_MAX_BYTES = 20 * 1024 * 1024;

function cors(request, env) {
  const allowed = String(env.ALLOWED_ORIGINS || "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const origin = request.headers.get("origin") || "";
  const allow = allowed.includes("*") ? "*" : allowed.includes(origin) ? origin : allowed[0] || "";
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    vary: "origin",
  };
}

function json(request, env, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...cors(request, env),
    },
  });
}

async function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

async function authorized(request, env) {
  const expected = String(env.BOOKLOC_TOKEN || "");
  if (!expected) return false;
  const m = (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  return m ? timingSafeEqual(m[1].trim(), expected) : false;
}

async function load(env) {
  const raw = await env.BOOK_LOCATIONS.get(KEY);
  if (!raw) return { updatedAt: null, locations: {}, books: {} };
  const data = JSON.parse(raw);
  data.locations ||= {};
  data.books ||= {};
  return data;
}

async function save(env, data) {
  data.updatedAt = new Date().toISOString();
  await env.BOOK_LOCATIONS.put(KEY, JSON.stringify(data, null, 2));
  return data;
}

async function loadBookbuddyMeta(env) {
  const raw = await env.BOOK_LOCATIONS.get(BOOKBUDDY_META_KEY);
  if (!raw) return { csv: null, lastProcess: null };
  try {
    const meta = JSON.parse(raw);
    return { csv: meta.csv || null, lastProcess: meta.lastProcess || null };
  } catch {
    return { csv: null, lastProcess: null };
  }
}

async function saveBookbuddyMeta(env, meta) {
  await env.BOOK_LOCATIONS.put(BOOKBUDDY_META_KEY, JSON.stringify(meta, null, 2));
  return meta;
}

const isIsbn = (s) => /^\d{9}[\dX]$|^\d{13}$/.test(s);
const isKey = (s) => /^[A-Za-z0-9]{1,12}$/.test(s);
const isLocCode = (s) => /^LOC-[A-Za-z0-9_-]{1,60}$/.test(s);
const isLoanLocation = (data, code) => {
  const name = String(data.locations[code]?.name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return code === "LOC-prestamos" || name.includes("me los prestaron");
};

async function handleBookbuddyUpload(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json(request, env, { ok: false, error: "invalid_form" }, 400);
  }

  const kind = String(form.get("kind") || "csv").trim().toLowerCase();
  const file = form.get("file");
  if (kind === "html") {
    return json(
      request,
      env,
      {
        ok: false,
        error: "html_not_supported",
        detail: "El HTML de BookBuddy no se sube por web (sin R2). Usa make library-bookbuddy-covers en local.",
      },
      400,
    );
  }
  if (kind !== "csv" || !file || typeof file === "string") {
    return json(request, env, { ok: false, error: "invalid_params" }, 400);
  }

  const size = Number(file.size || 0);
  if (size > BOOKBUDDY_CSV_MAX_BYTES) {
    return json(request, env, { ok: false, error: "file_too_large" }, 413);
  }

  const originalName = String(file.name || "").slice(0, 200);
  const text = await file.text();
  await env.BOOK_LOCATIONS.put(BOOKBUDDY_CSV_KEY, text);

  const meta = await loadBookbuddyMeta(env);
  meta.csv = {
    key: BOOKBUDDY_CSV_KEY,
    originalName,
    size: size || text.length,
    contentType: "text/csv; charset=utf-8",
    uploadedAt: new Date().toISOString(),
  };
  await saveBookbuddyMeta(env, meta);

  return json(request, env, { ok: true, kind: "csv", meta: meta.csv });
}

async function handleBookbuddyCsvGet(request, env) {
  const text = await env.BOOK_LOCATIONS.get(BOOKBUDDY_CSV_KEY);
  if (text == null) {
    return json(request, env, { ok: false, error: "not_found" }, 404);
  }
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="${BOOKBUDDY_CSV_KEY}"`,
      ...cors(request, env),
    },
  });
}

async function handleBookbuddyProcess(request, env) {
  const token = String(env.GITHUB_DISPATCH_TOKEN || "").trim();
  const repo = String(env.GITHUB_REPO || "JorgeZuluaga/JorgeZuluaga.github.io").trim();
  if (!token) {
    return json(request, env, { ok: false, error: "github_dispatch_not_configured" }, 503);
  }

  const meta = await loadBookbuddyMeta(env);
  if (!meta.csv) {
    return json(request, env, { ok: false, error: "missing_csv" }, 400);
  }

  const res = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "booklocation-worker",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify({
      event_type: "bookbuddy-import",
      client_payload: {
        hasCsv: true,
        csvOriginalName: meta.csv?.originalName || "",
      },
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    return json(
      request,
      env,
      { ok: false, error: "github_dispatch_failed", status: res.status, detail: text.slice(0, 300) },
      502,
    );
  }

  meta.lastProcess = {
    at: new Date().toISOString(),
    hasCsv: true,
  };
  await saveBookbuddyMeta(env, meta);
  return json(request, env, { ok: true, meta });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(request, env) });
    }
    if (!(await authorized(request, env))) {
      return json(request, env, { ok: false, error: "unauthorized" }, 401);
    }

    const { pathname } = new URL(request.url);

    if (request.method === "GET" && pathname === "/booklocation.json") {
      return json(request, env, await load(env));
    }
    if (request.method === "GET" && pathname === "/bookbuddy/status") {
      return json(request, env, { ok: true, meta: await loadBookbuddyMeta(env), storage: "kv" });
    }
    if (request.method === "GET" && pathname === "/bookbuddy/file/csv") {
      return handleBookbuddyCsvGet(request, env);
    }
    if (request.method === "POST" && pathname === "/bookbuddy/upload") {
      return handleBookbuddyUpload(request, env);
    }
    if (request.method === "POST" && pathname === "/bookbuddy/process") {
      return handleBookbuddyProcess(request, env);
    }
    if (request.method !== "POST") {
      return json(request, env, { ok: false, error: "not_found" }, 404);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json(request, env, { ok: false, error: "invalid_json" }, 400);
    }

    const data = await load(env);
    const isbn = String(body.isbn || "").replace(/[\s-]/g, "").toUpperCase();
    const code = String(body.code || body.location || "").trim();

    if (pathname === "/assign") {
      if (!isIsbn(isbn) || !isLocCode(code)) {
        return json(request, env, { ok: false, error: "invalid_params" }, 400);
      }
      if (!data.locations[code]) {
        return json(request, env, { ok: false, error: "unknown_location" }, 404);
      }
      const prev = data.books[isbn] || {};
      const entry = { location: code, updatedAt: new Date().toISOString() };
      if (isLoanLocation(data, code)) {
        const secondaryLocation = String(body.secondaryLocation ?? (prev.location === code ? prev.secondaryLocation : "") ?? "").trim();
        if (secondaryLocation && (!isLocCode(secondaryLocation) || !data.locations[secondaryLocation])) {
          return json(request, env, { ok: false, error: "unknown_secondary_location" }, 400);
        }
        if (secondaryLocation) entry.secondaryLocation = secondaryLocation;
      }
      const title = String(body.title ?? prev.title ?? "").trim().slice(0, 200);
      const author = String(body.author ?? prev.author ?? "").trim().slice(0, 200);
      if (title) entry.title = title;
      if (author) entry.author = author;
      data.books[isbn] = entry;
    } else if (pathname === "/unassign") {
      if (!isIsbn(isbn)) return json(request, env, { ok: false, error: "invalid_params" }, 400);
      delete data.books[isbn];
    } else if (pathname === "/location") {
      const name = String(body.name || "").trim().slice(0, 120);
      if (!isLocCode(code) || !name) {
        return json(request, env, { ok: false, error: "invalid_params" }, 400);
      }
      const prevKey = data.locations[code]?.key || "";
      const key = body.key === undefined ? prevKey : String(body.key || "").trim().toUpperCase();
      if (key && !isKey(key)) {
        return json(request, env, { ok: false, error: "invalid_key" }, 400);
      }
      const clash = Object.entries(data.locations).some(([c, l]) => c !== code && key && String(l.key || "").toUpperCase() === key);
      if (clash) return json(request, env, { ok: false, error: "La clave " + key + " ya está en uso" }, 409);
      data.locations[code] = key ? { name, key } : { name };
    } else if (pathname === "/location-delete") {
      if (!isLocCode(code)) return json(request, env, { ok: false, error: "invalid_params" }, 400);
      delete data.locations[code];
      for (const [k, v] of Object.entries(data.books)) {
        if (v.location === code) delete data.books[k];
        else if (v.secondaryLocation === code) delete v.secondaryLocation;
      }
    } else {
      return json(request, env, { ok: false, error: "not_found" }, 404);
    }

    return json(request, env, { ok: true, data: await save(env, data) });
  },
};
