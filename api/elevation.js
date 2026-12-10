// Proxy de elevación real del terreno para la vista 3D del editor de mapas
// (ver mapa/js/view3d.js). El navegador ya podía llamar directo a
// Open-Elevation, pero eso ata el relieve a que ESE único servicio gratuito
// y sin SLA esté arriba en ese momento -se ha visto caer con 504 en pruebas
// reales-, y descarta de raíz cualquier fuente que no soporte CORS desde el
// navegador (Open Topo Data no manda cabeceras CORS, aunque responde rápido
// y de forma consistente). Pasando por nuestra propia función no hay CORS
// que sortear en ningún caso -es un fetch servidor a servidor-, así que se
// puede probar más de una fuente.
//
// Las dos fuentes se piden EN PARALELO (no una tras otra): las funciones
// serverless de Vercel tienen un límite de ejecución corto, así que probar
// una y luego la otra en serie podía superarlo sin necesidad -mejor
// quedarse con la primera que responda bien y no esperar a la más lenta.
async function queryOpenTopoData(locations, signal) {
    const locStr = locations.map(l => `${l.latitude},${l.longitude}`).join('|');
    const r = await fetch(`https://api.opentopodata.org/v1/srtm90m?locations=${encodeURIComponent(locStr)}`, { signal });
    if (!r.ok) throw new Error(`opentopodata status ${r.status}`);
    const data = await r.json();
    if (!Array.isArray(data.results) || data.results.length !== locations.length || !data.results.every(x => typeof x.elevation === 'number')) {
        throw new Error('opentopodata: resultado inválido');
    }
    return { results: data.results.map(x => ({ elevation: x.elevation })), source: 'opentopodata' };
}

async function queryOpenElevation(locations, signal) {
    const r = await fetch('https://api.open-elevation.com/api/v1/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locations }),
        signal
    });
    if (!r.ok) throw new Error(`open-elevation status ${r.status}`);
    const data = await r.json();
    if (!Array.isArray(data.results) || data.results.length !== locations.length || !data.results.every(x => typeof x.elevation === 'number')) {
        throw new Error('open-elevation: resultado inválido');
    }
    return { results: data.results, source: 'open-elevation' };
}

// --- IGN (España): Modelo Digital del Terreno de 5 m vía WCS ---
// Mucho más fino que SRTM (~90 m): capta taludes, terrazas y carreteras
// del recinto. Se pide UN recorte (formato ASCII Grid) que cubre todos los
// puntos y se interpola aquí cada punto. Fuera de España o si falla,
// se sigue con las fuentes globales de siempre.
const IGN_WCS_URL = 'https://servicios.idee.es/wcs-inspire/mdt';

function parseAsciiGrid(text) {
    const lines = text.split(/\r?\n/);
    const header = {};
    let i = 0;
    for (; i < lines.length; i++) {
        const m = lines[i].trim().match(/^([A-Za-z_]+)\s+(-?[\d.eE+-]+)$/);
        if (!m) break;
        header[m[1].toLowerCase()] = parseFloat(m[2]);
    }
    const ncols = header.ncols, nrows = header.nrows;
    const dx = header.cellsize || header.dx, dy = header.cellsize || header.dy;
    if (!ncols || !nrows || !dx || !dy) throw new Error('ign: cabecera ASCII inválida');
    // xll/yll pueden venir como esquina o como centro de celda.
    const x0 = header.xllcenter !== undefined ? header.xllcenter : header.xllcorner + dx / 2;
    const y0 = header.yllcenter !== undefined ? header.yllcenter : header.yllcorner + dy / 2;
    const values = lines.slice(i).join(' ').trim().split(/\s+/).map(Number);
    if (values.length < ncols * nrows) throw new Error('ign: faltan datos en la rejilla');
    const nodata = header.nodata_value;
    return { ncols, nrows, dx, dy, x0, y0, values, nodata };
}

// Bilineal sobre la rejilla (fila 0 = norte).
function sampleGrid(g, lon, lat) {
    const fx = (lon - g.x0) / g.dx;
    const fyFromBottom = (lat - g.y0) / g.dy;
    const fy = (g.nrows - 1) - fyFromBottom;
    const cx = Math.min(g.ncols - 1.001, Math.max(0, fx));
    const cy = Math.min(g.nrows - 1.001, Math.max(0, fy));
    const c0 = Math.floor(cx), r0 = Math.floor(cy);
    const tx = cx - c0, ty = cy - r0;
    const at = (r, c) => g.values[r * g.ncols + c];
    const v = [at(r0, c0), at(r0, c0 + 1), at(r0 + 1, c0), at(r0 + 1, c0 + 1)];
    if (v.some(x => !Number.isFinite(x) || x === g.nodata || x < -1000)) return null;
    return (v[0] * (1 - tx) + v[1] * tx) * (1 - ty) + (v[2] * (1 - tx) + v[3] * tx) * ty;
}

async function queryIGN(locations, signal) {
    const lats = locations.map(l => l.latitude), lons = locations.map(l => l.longitude);
    let minLat = Math.min(...lats), maxLat = Math.max(...lats);
    let minLon = Math.min(...lons), maxLon = Math.max(...lons);
    // Solo España peninsular, Baleares y Canarias (aprox.)
    const inSpain = (minLat > 35.8 && maxLat < 43.9 && minLon > -9.5 && maxLon < 4.4)
        || (minLat > 27.5 && maxLat < 29.5 && minLon > -18.3 && maxLon < -13.3);
    if (!inSpain) throw new Error('ign: fuera de España');
    const midLat = (minLat + maxLat) / 2;
    const spanM = Math.max((maxLat - minLat) * 111320, (maxLon - minLon) * 111320 * Math.cos(midLat * Math.PI / 180));
    // Recintos muy grandes: MDT de 25 m para no pedir un recorte enorme.
    const coverage = spanM > 2500 ? 'Elevacion4258_25' : 'Elevacion4258_5';
    const pad = 0.0003; // ~30 m de margen
    minLat -= pad; maxLat += pad; minLon -= pad; maxLon += pad;
    // El servicio exige width/height (sin ellos devuelve una excepción XML
    // con estado 200): una celda por cada paso de malla, con tope.
    const res = coverage.endsWith('_5') ? 5 : 25;
    const cosLat = Math.cos(midLat * Math.PI / 180);
    const width = Math.max(10, Math.min(500, Math.ceil((maxLon - minLon) * 111320 * cosLat / res)));
    const height = Math.max(10, Math.min(500, Math.ceil((maxLat - minLat) * 111320 / res)));
    const url = `${IGN_WCS_URL}?service=WCS&version=1.0.0&request=GetCoverage&coverage=${coverage}`
        + `&crs=EPSG:4326&bbox=${minLon},${minLat},${maxLon},${maxLat}&width=${width}&height=${height}&format=application/asc`;
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error(`ign status ${r.status}`);
    const text = await r.text();
    const grid = parseAsciiGrid(text);
    const results = locations.map(l => {
        const e = sampleGrid(grid, l.longitude, l.latitude);
        if (e === null) throw new Error('ign: punto sin dato');
        return { elevation: e };
    });
    return { results, source: `ign-${coverage}` };
}

// Las fuentes globales (SRTM) admiten pocos puntos por petición (Open Topo
// Data: 100). Si el cliente pide una rejilla NxN mayor, se consulta una
// rejilla 9x9 y se interpola al tamaño pedido -ese dato es de ~90 m, no
// pierde nada real-.
async function queryCoarseOnGrid(locations, queryFn) {
    const n = locations.length;
    const size = Math.round(Math.sqrt(n));
    if (n <= 100 || size * size !== n) return queryFn(locations);
    const sub = 9;
    const idx = k => Math.round(k * (size - 1) / (sub - 1));
    const subLocs = [];
    for (let j = 0; j < sub; j++) for (let i = 0; i < sub; i++) subLocs.push(locations[idx(j) * size + idx(i)]);
    const r = await queryFn(subLocs);
    const sv = r.results.map(x => x.elevation);
    const results = [];
    for (let j = 0; j < size; j++) {
        for (let i = 0; i < size; i++) {
            const u = i * (sub - 1) / (size - 1), v = j * (sub - 1) / (size - 1);
            const i0 = Math.min(sub - 2, Math.floor(u)), j0 = Math.min(sub - 2, Math.floor(v));
            const fu = u - i0, fv = v - j0;
            const h = (sv[j0 * sub + i0] * (1 - fu) + sv[j0 * sub + i0 + 1] * fu) * (1 - fv)
                + (sv[(j0 + 1) * sub + i0] * (1 - fu) + sv[(j0 + 1) * sub + i0 + 1] * fu) * fv;
            results.push({ elevation: h });
        }
    }
    return { results, source: r.source };
}

// Devuelve el primer resultado válido entre varias fuentes que corren en
// paralelo, sin esperar a que todas terminen -null si ninguna responde bien
// dentro del margen de tiempo.
function raceFirstSuccess(factories, overallTimeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        let remaining = factories.length;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => finish(null), overallTimeoutMs);
        factories.forEach(async (factory) => {
            try {
                const result = await factory();
                finish(result);
            } catch (err) {
                remaining--;
                if (remaining === 0) finish(null);
            }
        });
    });
}

module.exports = async (req, res) => {
    if (req.method !== 'POST') {
        res.status(405).json({ message: 'Method not allowed' });
        return;
    }

    const { locations } = req.body || {};
    if (!Array.isArray(locations) || !locations.length) {
        res.status(400).json({ message: 'locations (array de {latitude, longitude}) requerido.' });
        return;
    }

    // 1º IGN (5 m, solo España). Si no responde o no aplica, las globales.
    let result = null;
    const ignController = new AbortController();
    const ignTimeout = setTimeout(() => ignController.abort(), 6000);
    try {
        result = await queryIGN(locations, ignController.signal);
    } catch (err) {
        console.warn('[elevation] IGN no disponible:', err.message);
    }
    clearTimeout(ignTimeout);
    if (result) {
        res.status(200).json(result);
        return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 7000);

    result = await raceFirstSuccess([
        () => queryCoarseOnGrid(locations, l => queryOpenTopoData(l, controller.signal)),
        () => queryCoarseOnGrid(locations, l => queryOpenElevation(l, controller.signal))
    ], 7000);

    clearTimeout(timeoutId);
    controller.abort(); // corta la fuente que perdió la carrera, si sigue en marcha

    if (!result) {
        res.status(502).json({ message: 'No se pudo obtener elevación real de ningún proveedor.' });
        return;
    }
    res.status(200).json(result);
};
